import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createDb } from '../src/db/pool.js';
import { ROOT, setup } from './helpers.js';

const env = await setup();
const [a, b] = [await env.club('alpha', 'alpha.example'), await env.club('beta')];
const TABLES = ['club_secrets', 'api_tokens', 'players', 'games', 'registrations', 'orders', 'payment_events', 'payments', 'credit_ledger'];

async function fill(club) {
  const [game, player] = [await club.game(), await club.player(`${club.slug} player`)];
  const entry = await club.joinAndCheckout(game, player);
  await club.webhook(entry);
  await club.giveCredit(player, 700);
  const open = await club.joinAndCheckout(game);
  return { game, player, registration: open.registrationId, order: open.orderId };
}
const [ofA, ofB] = [await fill(a), await fill(b)];

const snapshot = async (clubId) => Object.fromEntries(await Promise.all(TABLES.map(async (t) =>
  [t, (await env.owner.query(`SELECT * FROM ${t} WHERE club_id = $1 ORDER BY 1, 2`, [clubId])).rows])));

// Every route has to be in this table. A new route without an entry fails the test below.
const ATTACKS = {
  'GET /games': { as: 'list' },
  'POST /games': { as: 'create', body: { title: 'x', startsAt: '2027-05-01T10:00:00Z', capacity: 2, priceCents: 0 } },
  'POST /players': { as: 'create', body: { name: 'x' } },
  'GET /games/:id': { id: ofB.game },
  'POST /games/:id/registrations': { id: ofB.game, body: { playerId: ofA.player } },
  'GET /players/:id/credit': { id: ofB.player },
  'POST /registrations/:id/checkout': { id: ofB.registration },
  'POST /registrations/:id/cancel': { id: ofB.registration },
  'GET /health': { as: 'public' },
  'POST /webhooks/payments/:id': { as: 'webhook' },
};

test('every route of the app is covered by the attack table', () => {
  const real = env.routes.filter((r) => !r.isGeneratedHeadRoute && r.method !== 'HEAD').map((r) => `${r.method} ${r.url}`);
  assert.deepEqual(real.sort(), Object.keys(ATTACKS).sort());
});

async function attackEverything() {
  const before = await snapshot(b.id);
  for (const [route, { as, id, body }] of Object.entries(ATTACKS)) {
    const [method, url] = route.split(' ');
    if (as === 'public' || as === 'webhook') continue;
    const mine = await a.call(method, url.replace(':id', id), body);
    if (!as) {
      const nobody = await a.call(method, url.replace(':id', randomUUID()), body);
      assert.deepEqual(mine, nobody, `${route}: another club's id must look like an id that does not exist`);
      assert.equal(mine.status, 404, route);
    }
    if (as === 'list') assert.ok(!JSON.stringify(mine.body).includes(ofB.game), route);
    assert.equal((await a.call(method, url.replace(':id', id), body, { host: b.host })).status, 401, `${route}: token of A at the address of B`);
  }
  // Own game, another club's player.
  assert.equal((await a.call('POST', `/games/${ofA.game}/registrations`, { playerId: ofB.player })).status, 404);
  assert.deepEqual(await snapshot(b.id), before);
}

test('club A cannot see or change anything of club B', attackEverything);

test('layer 2 alone: the same holds with row-level security switched off', async () => {
  const each = (sql) => env.owner.query(TABLES.map((t) => `ALTER TABLE ${t} ${sql}`).join(';'));
  await each('DISABLE ROW LEVEL SECURITY');
  try {
    const { rows } = await env.db.withClub(a.id, (q) => q.query('SELECT DISTINCT club_id FROM players'));
    assert.equal(rows.length, 2); // proves that it really is off
    await attackEverything();
  } finally {
    await each('ENABLE ROW LEVEL SECURITY');
  }
});

test('layer 3 alone: a reference to another club cannot be stored, even by the owner', async () => {
  for (const [sql, values] of [
    ["INSERT INTO registrations (club_id, game_id, player_id, status) VALUES ($1, $2, $3, 'paid')", [a.id, ofB.game, ofA.player]],
    ["INSERT INTO registrations (club_id, game_id, player_id, status) VALUES ($1, $2, $3, 'paid')", [a.id, ofA.game, ofB.player]],
    ["INSERT INTO credit_ledger (club_id, player_id, delta_cents, reason) VALUES ($1, $2, 5, 'x')", [a.id, ofB.player]],
    ['INSERT INTO orders (club_id, registration_id, credit_cents, due_cents) VALUES ($1, $2, 0, 0)', [a.id, ofB.registration]],
    ["INSERT INTO payments (club_id, provider_payment_id, order_id, amount_cents, outcome) VALUES ($1, 'p', $2, 5, 'spot')", [a.id, ofB.order]],
  ]) await assert.rejects(env.owner.query(sql, values), { code: '23503' }, sql);
});

test('layer 4 alone: a query that forgets its filter still sees one club', async () => {
  for (const table of TABLES) {
    const { rows } = await env.db.withClub(a.id, (q) => q.query(`SELECT club_id FROM ${table}`));
    assert.ok(rows.length > 0, `${table} has rows to find`);
    assert.ok(rows.every((r) => r.club_id === a.id), table);
  }
  await env.db.withClub(a.id, async (q) => {
    assert.equal((await q.query("UPDATE registrations SET status = 'cancelled' WHERE id = $1", [ofB.registration])).rowCount, 0);
  });
  await assert.rejects(env.db.withClub(a.id, (q) => q.query("INSERT INTO players (club_id, name) VALUES ($1, 'x')", [b.id])), /row-level security/);
});

test('the club of one request does not leak into the next one on the same connection', async () => {
  const pool = new pg.Pool({ connectionString: env.appUrl, max: 1 });
  const db = createDb(env.appUrl, pool);
  try {
    assert.ok((await db.withClub(a.id, (q) => q.query('SELECT 1 FROM players'))).rowCount > 0);
    assert.equal((await pool.query('SELECT 1 FROM players')).rowCount, 0); // same connection, no club set
    await assert.rejects(db.withClub(a.id, () => { throw new Error('half way'); }), /half way/);
    assert.equal((await pool.query('SELECT 1 FROM players')).rowCount, 0);
    const { rows } = await db.withClub(b.id, (q) => q.query('SELECT DISTINCT club_id FROM players'));
    assert.deepEqual(rows, [{ club_id: b.id }]);
  } finally {
    await db.close();
  }
});

test('the application role cannot rewrite money or switch the protection off', async () => {
  for (const sql of ['UPDATE credit_ledger SET delta_cents = 1', 'DELETE FROM credit_ledger', 'DELETE FROM payments', 'UPDATE payments SET amount_cents = 1',
    'ALTER TABLE players DISABLE ROW LEVEL SECURITY', 'UPDATE clubs SET slug = \'x\'', 'TRUNCATE orders', 'UPDATE games SET capacity = 500']) {
    await assert.rejects(env.db.withClub(a.id, (q) => q.query(sql)), { code: '42501' }, sql);
  }
});

test('the app refuses to start when the last layer is off', async () => {
  await env.db.assertIsolation();
  const asOwner = createDb(env.ownerUrl);
  await assert.rejects(asOwner.assertIsolation(), /bypass/);
  await asOwner.close();
  await env.owner.query('ALTER TABLE orders NO FORCE ROW LEVEL SECURITY');
  await assert.rejects(env.db.assertIsolation(), /orders/);
  await env.owner.query('ALTER TABLE orders FORCE ROW LEVEL SECURITY');
  await env.owner.query('CREATE TABLE forgotten (club_id uuid)');
  await assert.rejects(env.db.assertIsolation(), /forgotten/);
  await env.owner.query('DROP TABLE forgotten');
});

test('only the Host header picks the club', async () => {
  const names = async (headers) => (await a.call('GET', '/games', undefined, headers)).status;
  assert.equal(await names({}), 200);
  assert.equal(await names({ host: 'alpha.example' }), 200);
  assert.equal(await names({ host: 'ALPHA.clubs.test:8080' }), 200);
  assert.equal(await names({ 'x-forwarded-host': b.host }), 200); // ignored: still club A
  for (const host of [ROOT, 'nobody.clubs.test', 'x.alpha.clubs.test', 'alpha.clubs.test.evil.example', 'alpha_.clubs.test', "alpha'--.clubs.test"]) {
    assert.equal(await names({ host }), 404, host);
  }
});

test('a webhook works only with the key of its own club', async () => {
  const before = await snapshot(b.id);
  const event = { orderId: ofB.order, amountCents: 1500 };
  assert.equal((await a.webhook({ ...event, clubId: b.id })).status, 401); // key of A, address of B
  assert.equal((await a.webhook(event)).body.result, 'unmatched'); // key and address of A, order of B
  assert.equal((await b.webhook({ ...event, key: 'guess' })).status, 401);
  assert.equal((await b.webhook({ ...event, at: Date.parse('2027-03-01T11:00:00Z') })).status, 401); // an old one, sent again
  assert.equal((await b.webhook({ ...event, clubId: randomUUID() })).status, 401);
  assert.deepEqual(await snapshot(b.id), before);
});

test('a webhook with a changed body, no signature or a strange event is refused', async () => {
  const send = async (change) => {
    const request = env.provider.webhook({ clubId: b.id, key: b.key, at: Date.parse('2027-03-01T12:00:00Z'), orderId: ofB.order, amountCents: 1500 });
    request.headers.host = ROOT;
    return (await env.app.inject(change(request))).statusCode;
  };
  assert.equal(await send((r) => ({ ...r, payload: r.payload.replace('1500', '1') })), 401);
  assert.equal(await send((r) => ({ ...r, headers: { ...r.headers, 'x-signature': '' } })), 401);
  assert.equal(await send((r) => ({ ...r, payload: undefined })), 401);
  assert.equal(await send((r) => ({ ...r, headers: { ...r.headers, host: b.host } })), 404);
  assert.equal((await b.webhook({ orderId: 'x', amountCents: 5 })).status, 400);
  assert.equal((await b.webhook({ orderId: ofB.order, amountCents: -5 })).status, 400);
});
