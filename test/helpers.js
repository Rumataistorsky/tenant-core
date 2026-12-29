import { randomUUID } from 'node:crypto';
import { after } from 'node:test';
import pg from 'pg';
import { createDb } from '../src/db/pool.js';
import { adminUrlFromEnv, createScratchDatabase } from '../src/db/setup.js';
import { buildApp, hashToken } from '../src/http/app.js';
import { fakeProvider } from '../src/payments/fake-provider.js';

export const ROOT = 'clubs.test';
export const NOW = new Date('2027-03-01T12:00:00Z');
export const inHours = (h) => new Date(NOW.getTime() + h * 3600_000).toISOString();

/** A fresh database, the real app on it, and an owner connection for looking behind the scenes. */
export async function setup(options = {}) {
  const scratch = await createScratchDatabase(adminUrlFromEnv());
  const owner = new pg.Pool({ connectionString: scratch.ownerUrl, max: 2 });
  owner.on('error', () => {});
  const db = createDb(scratch.appUrl);
  const provider = options.provider ?? fakeProvider();
  const routes = [];
  const app = buildApp({ db, provider, rootDomain: ROOT, now: () => NOW, onRoute: (r) => routes.push(r) });
  await app.ready();
  after(async () => {
    await app.close();
    await db.close();
    await owner.end();
    await scratch.drop();
  });

  async function club(slug, domain = null) {
    const { rows: [{ id }] } = await owner.query('INSERT INTO clubs (slug, name, custom_domain) VALUES ($1, $1, $2) RETURNING id', [slug, domain]);
    const token = `token-${slug}-${randomUUID()}`;
    const key = `key-${slug}-${randomUUID()}`;
    await owner.query('INSERT INTO club_secrets VALUES ($1, $2)', [id, key]);
    await owner.query('INSERT INTO api_tokens VALUES ($1, $2, $3)', [id, hashToken(token), 'test']);
    const host = `${slug}.${ROOT}`;
    const call = async (method, url, payload, headers = {}) => {
      const response = await app.inject({ method, url, payload, headers: { host, authorization: `Bearer ${token}`, ...headers } });
      return { status: response.statusCode, body: response.json() };
    };
    const ok = async (...args) => {
      const { status, body } = await call(...args);
      if (status >= 300) throw new Error(`${args[0]} ${args[1]} gave ${status}: ${JSON.stringify(body)}`);
      return body;
    };
    return {
      id, slug, host, token, key, call, ok,
      player: async (name = 'Player') => (await ok('POST', '/players', { name })).id,
      game: async (more = {}) => (await ok('POST', '/games', { title: 'Friday game', startsAt: inHours(72), capacity: 10, priceCents: 1500, ...more })).id,
      register: (gameId, playerId) => ok('POST', `/games/${gameId}/registrations`, { playerId }),
      checkout: (id_) => ok('POST', `/registrations/${id_}/checkout`),
      cancel: (id_) => ok('POST', `/registrations/${id_}/cancel`),
      credit: async (playerId) => (await ok('GET', `/players/${playerId}/credit`)).balanceCents,
      statuses: async (gameId) => (await ok('GET', `/games/${gameId}`)).players.map((p) => p.status),
      giveCredit: (playerId, cents) => owner.query("INSERT INTO credit_ledger (club_id, player_id, delta_cents, reason) VALUES ($1, $2, $3, 'gift')", [id, playerId, cents]),
      webhook: async (more) => {
        const request = provider.webhook({ clubId: id, key, at: NOW.getTime(), ...more });
        const response = await app.inject({ ...request, headers: { ...request.headers, host: ROOT } });
        return { status: response.statusCode, body: response.json() };
      },
      /** Registers, opens a checkout and returns what is needed to pay. */
      async joinAndCheckout(gameId, playerId) {
        const registration = await this.register(gameId, playerId ?? await this.player());
        const order = await this.checkout(registration.id);
        return { registrationId: registration.id, orderId: order.orderId, amountCents: order.dueCents };
      },
    };
  }
  return { app, db, owner, provider, routes, club, appUrl: scratch.appUrl, ownerUrl: scratch.ownerUrl };
}
