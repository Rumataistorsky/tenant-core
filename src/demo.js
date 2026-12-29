// Plays one busy evening through the real HTTP app on a scratch database.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createDb } from './db/pool.js';
import { adminUrlFromEnv, createScratchDatabase } from './db/setup.js';
import { buildApp, hashToken } from './http/app.js';
import { fakeProvider } from './payments/fake-provider.js';

const ROOT = 'clubs.test';
const scratch = await createScratchDatabase(adminUrlFromEnv());
const owner = new pg.Client({ connectionString: scratch.ownerUrl });
owner.on('error', () => {});
await owner.connect();
const db = createDb(scratch.appUrl);
const provider = fakeProvider();
const app = buildApp({ db, provider, rootDomain: ROOT });

async function newClub(slug) {
  const { rows: [{ id }] } = await owner.query('INSERT INTO clubs (slug, name) VALUES ($1, $1) RETURNING id', [slug]);
  const [token, key] = [randomUUID(), randomUUID()];
  await owner.query('INSERT INTO club_secrets (club_id, webhook_key) VALUES ($1, $2)', [id, key]);
  await owner.query('INSERT INTO api_tokens (club_id, token_hash, label) VALUES ($1, $2, $3)', [id, hashToken(token), 'demo']);
  return {
    id,
    async call(method, url, payload, host = `${slug}.${ROOT}`) {
      const response = await app.inject({ method, url, payload, headers: { host, authorization: `Bearer ${token}` } });
      return { status: response.statusCode, body: response.json() };
    },
    async pay({ orderId, dueCents }) {
      const request = provider.webhook({ clubId: id, key, orderId, amountCents: dueCents });
      request.headers.host = ROOT;
      return (await app.inject(request)).json().result;
    },
  };
}

const line = (label, value) => console.log(`  ${label.padEnd(58, '.')} ${value}`);

try {
  await db.assertIsolation();
  const [north, south] = [await newClub('north'), await newClub('south')];

  console.log('\nTwo clubs, one database\n');
  const startsAt = new Date(Date.now() + 5 * 3600_000).toISOString();
  const game = (await north.call('POST', '/games', { title: 'Friday game', startsAt, capacity: 5, priceCents: 1500 })).body.id;
  const other = (await south.call('POST', '/games', { title: 'South game', startsAt, capacity: 5, priceCents: 1500 })).body.id;
  line("North asks for South's game by its id", (await north.call('GET', `/games/${other}`)).status);
  line("North's token at South's address", (await north.call('GET', '/games', undefined, `south.${ROOT}`)).status);
  const unfiltered = await db.withClub(north.id, (q) => q.query('SELECT * FROM games /* no club_id filter, on purpose */'));
  line('Games seen by a query that forgot its filter', `${unfiltered.rowCount} of 2`);

  console.log('\n20 players pay for 5 spots at the same moment\n');
  const entries = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const player = (await north.call('POST', '/players', { name: `Player ${i + 1}` })).body.id;
    const registration = (await north.call('POST', `/games/${game}/registrations`, { playerId: player })).body.id;
    return { player, registration, order: (await north.call('POST', `/registrations/${registration}/checkout`)).body };
  }));
  const results = await Promise.all(entries.map((entry) => north.pay(entry.order)));
  const count = (name) => results.filter((result) => result === name).length;
  line('Got a spot', count('spot'));
  line('Went to the waitlist, money kept as credit', count('credit'));

  console.log('\nOne of the five cancels, 5 hours before the game\n');
  const credit = async (entry) => `$${((await north.call('GET', `/players/${entry.player}/credit`)).body.balanceCents / 100).toFixed(2)}`;
  const leaving = entries[results.indexOf('spot')];
  await north.call('POST', `/registrations/${leaving.registration}/cancel`);
  line('Their credit right away', await credit(leaving));
  const { players } = (await north.call('GET', `/games/${game}`)).body;
  const next = entries.find((entry) => entry.registration === players.find((p) => p.status === 'unpaid').registration_id);
  line('The first on the waitlist pays with their credit', (await north.call('POST', `/registrations/${next.registration}/checkout`)).body.status);
  line('Credit of the one who cancelled, now the spot is taken', await credit(leaving));
  const paid = (await north.call('GET', `/games/${game}`)).body.players.filter((p) => p.status === 'paid').length;
  line('Players with a spot', `${paid} of 5`);
  console.log();
} finally {
  await app.close();
  await db.close();
  await owner.end();
  await scratch.drop();
}
