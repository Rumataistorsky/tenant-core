import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { AppError, notFound } from '../errors.js';
import { verifyWebhook } from '../payments/signature.js';
import { creditBalance } from '../services/credit.js';
import { applyPaymentEvent, checkout } from '../services/payments.js';
import { cancel, register } from '../services/registrations.js';
import { requireClub, requireRoot, tenantHook } from './tenant.js';

const uuid = { type: 'string', pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' };
const params = { type: 'object', properties: { id: uuid }, required: ['id'] };
const body = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const name = { type: 'string', minLength: 1, maxLength: 100 };

export const hashToken = (token) => createHash('sha256').update(token).digest();

export function buildApp({ db, provider, rootDomain, now = () => new Date(), logger = false, onRoute }) {
  // Strict types: "5" is not 5, and an unknown field is an error instead of being dropped.
  const app = Fastify({ logger, bodyLimit: 64 * 1024, ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  if (onRoute) app.addHook('onRoute', onRoute);
  app.decorateRequest('club', null);
  app.decorateRequest('site', null);
  app.addHook('onRequest', tenantHook(db, rootDomain));

  app.setErrorHandler((error, request, reply) => {
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      request.log.error(error);
      return reply.code(500).send({ error: 'internal', message: 'Something went wrong' });
    }
    return reply.code(status).send({ error: error instanceof AppError ? error.code : 'bad_request', message: error.message });
  });
  app.setNotFoundHandler((_, reply) => reply.code(404).send({ error: 'not_found', message: 'Not found' }));

  app.get('/health', async () => ({ status: 'ok' }));
  app.register(clubRoutes);
  app.register(webhookRoutes);
  return app;

  async function clubRoutes(scope) {
    scope.addHook('onRequest', requireClub);
    scope.addHook('onRequest', requireToken);

    scope.get('/games', async ({ club }) => db.withClub(club.id, async (q) => (await q.query(`
      SELECT g.id, g.title, g.starts_at, g.capacity, g.price_cents, count(r.id) FILTER (WHERE r.status = 'paid')::int AS paid
      FROM games g LEFT JOIN registrations r ON r.club_id = g.club_id AND r.game_id = g.id
      WHERE g.club_id = $1 GROUP BY g.club_id, g.id ORDER BY g.starts_at`, [club.id])).rows));

    scope.post('/games', { schema: { body: body({
      title: name, startsAt: { type: 'string', format: 'date-time' },
      capacity: { type: 'integer', minimum: 1, maximum: 500 }, priceCents: { type: 'integer', minimum: 0, maximum: 1_000_000 },
    }) } }, async ({ club, body: b }, reply) => {
      reply.code(201);
      return db.withClub(club.id, async (q) => (await q.query(
        'INSERT INTO games (club_id, title, starts_at, capacity, price_cents) VALUES ($1, $2, $3, $4, $5) RETURNING id', [club.id, b.title, b.startsAt, b.capacity, b.priceCents])).rows[0]);
    });

    scope.get('/games/:id', { schema: { params } }, async ({ club, params: { id } }) => db.withClub(club.id, async (q) => {
      const { rows: [game] } = await q.query('SELECT id, title, starts_at, capacity, price_cents FROM games WHERE club_id = $1 AND id = $2', [club.id, id]);
      if (!game) throw notFound('Game');
      const { rows: players } = await q.query(`SELECT r.id AS registration_id, p.name, r.status FROM registrations r
        JOIN players p ON p.club_id = r.club_id AND p.id = r.player_id
        WHERE r.club_id = $1 AND r.game_id = $2 AND r.status <> 'cancelled' ORDER BY r.position`, [club.id, id]);
      return { ...game, players };
    }));

    scope.post('/games/:id/registrations', { schema: { params, body: body({ playerId: uuid }) } }, async ({ club, params: { id }, body: b }, reply) => {
      reply.code(201);
      return db.withClub(club.id, (q) => register(q, club.id, id, b.playerId, now()));
    });

    scope.post('/players', { schema: { body: body({ name }) } }, async ({ club, body: b }, reply) => {
      reply.code(201);
      return db.withClub(club.id, async (q) => (await q.query('INSERT INTO players (club_id, name) VALUES ($1, $2) RETURNING id', [club.id, b.name])).rows[0]);
    });

    scope.get('/players/:id/credit', { schema: { params } }, async ({ club, params: { id } }) => db.withClub(club.id, async (q) => {
      if (!(await q.query('SELECT 1 FROM players WHERE club_id = $1 AND id = $2', [club.id, id])).rowCount) throw notFound('Player');
      return { balanceCents: await creditBalance(q, club.id, id) };
    }));

    scope.post('/registrations/:id/checkout', { schema: { params } }, async ({ club, params: { id } }) => checkout(db, provider, club.id, id, now()));
    scope.post('/registrations/:id/cancel', { schema: { params } }, async ({ club, params: { id } }) => db.withClub(club.id, (q) => cancel(q, club.id, id, now())));
  }

  async function requireToken({ club, headers }) {
    const token = /^Bearer (\S{1,200})$/.exec(headers.authorization ?? '')?.[1];
    const known = token && await db.withClub(club.id, async (q) => (await q.query('SELECT 1 FROM api_tokens WHERE club_id = $1 AND token_hash = $2', [club.id, hashToken(token)])).rowCount);
    if (!known) throw new AppError(401, 'unauthorized', 'A valid token for this club is required');
  }

  async function webhookRoutes(scope) {
    // Webhooks have one address for all clubs, so here the club comes from the path. That is safe
    // because the signature is checked with that club's own key before anything is read.
    scope.addHook('onRequest', requireRoot);
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_, raw, done) => done(null, raw));

    scope.post('/webhooks/payments/:id', { schema: { params } }, async ({ params: { id: clubId }, headers, body: raw }) => {
      const key = await db.withClub(clubId, async (q) => (await q.query('SELECT webhook_key FROM club_secrets WHERE club_id = $1', [clubId])).rows[0]?.webhook_key);
      if (!key || !Buffer.isBuffer(raw) || !verifyWebhook(raw, headers['x-signature'], key, now().getTime() / 1000)) {
        throw new AppError(401, 'bad_signature', 'The signature is not valid');
      }
      const event = parseEvent(raw);
      return { result: await db.withClub(clubId, (q) => applyPaymentEvent(q, clubId, event)) };
    });
  }
}

function parseEvent(raw) {
  const bad = new AppError(400, 'bad_event', 'The event is not in the expected format');
  let event;
  try { event = JSON.parse(raw); } catch { throw bad; }
  const text = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;
  if (!text(event?.id) || !text(event.type)) throw bad;
  if (event.type === 'payment.completed') {
    const { paymentId, orderId, amountCents } = event.data ?? {};
    if (!text(paymentId) || !new RegExp(uuid.pattern).test(orderId) || !Number.isInteger(amountCents) || amountCents <= 0 || amountCents > 100_000_000) throw bad;
  }
  return event;
}
