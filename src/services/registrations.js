import { conflict, notFound } from '../errors.js';
import { addCredit, takeCredit } from './credit.js';

const LATE_CANCEL_HOURS = 24;

// Lock order, always: game, then registration, then order, then credit. The game row is the
// queue: everything that can change who has a spot waits there, so a game is never overbooked.

async function lockGame(q, clubId, gameId) {
  const { rows } = await q.query('SELECT * FROM games WHERE club_id = $1 AND id = $2 FOR UPDATE', [clubId, gameId]);
  if (!rows[0]) throw notFound('Game');
  return rows[0];
}

export async function lockRegistration(q, clubId, registrationId) {
  const { rows: [found] } = await q.query('SELECT game_id FROM registrations WHERE club_id = $1 AND id = $2', [clubId, registrationId]);
  if (!found) throw notFound('Registration');
  const game = await lockGame(q, clubId, found.game_id);
  const { rows: [registration] } = await q.query('SELECT * FROM registrations WHERE club_id = $1 AND id = $2 FOR UPDATE', [clubId, registrationId]);
  return { game, registration };
}

async function spotsLeft(q, clubId, game) {
  const { rows } = await q.query("SELECT count(*)::int AS taken FROM registrations WHERE club_id = $1 AND game_id = $2 AND status = 'paid'", [clubId, game.id]);
  return game.capacity - rows[0].taken;
}

export async function register(q, clubId, gameId, playerId, now) {
  const game = await lockGame(q, clubId, gameId);
  if (game.starts_at <= now) throw conflict('game_started', 'This game has already started');
  const player = await q.query('SELECT 1 FROM players WHERE club_id = $1 AND id = $2', [clubId, playerId]);
  if (!player.rowCount) throw notFound('Player');
  const active = await q.query("SELECT 1 FROM registrations WHERE club_id = $1 AND game_id = $2 AND player_id = $3 AND status <> 'cancelled'", [clubId, gameId, playerId]);
  if (active.rowCount) throw conflict('already_registered', 'This player is already registered');
  const status = (await spotsLeft(q, clubId, game)) > 0 ? 'unpaid' : 'waitlisted';
  const { rows } = await q.query('INSERT INTO registrations (club_id, game_id, player_id, status) VALUES ($1, $2, $3, $4) RETURNING id, status', [clubId, gameId, playerId, status]);
  return rows[0];
}

/** Uses credit first. Returns an order; `due_cents` above zero still has to be paid. */
export async function openOrder(q, clubId, registrationId, now) {
  const { game, registration } = await lockRegistration(q, clubId, registrationId);
  if (registration.status !== 'unpaid') throw conflict('not_payable', `Registration is ${registration.status}`);
  if (game.starts_at <= now) throw conflict('game_started', 'This game has already started');
  const { rows: [open] } = await q.query("SELECT * FROM orders WHERE club_id = $1 AND registration_id = $2 AND status = 'open'", [clubId, registrationId]);
  if (open) return open; // pressing Pay twice gives the same order

  const credit = await takeCredit(q, clubId, registration.player_id, game.price_cents, 'used for a game');
  const { rows: [order] } = await q.query('INSERT INTO orders (club_id, registration_id, credit_cents, due_cents) VALUES ($1, $2, $3, $4) RETURNING *',
    [clubId, registrationId, credit, game.price_cents - credit]);
  if (order.due_cents > 0) return order;
  const outcome = await settle(q, clubId, { game, registration, order });
  return { ...order, status: outcome === 'spot' ? 'paid' : 'credited' };
}

/**
 * The money is here. Either the player gets a spot or the whole amount becomes credit.
 * The caller holds the locks from lockRegistration.
 */
export async function settle(q, clubId, { game, registration, order }) {
  const total = order.credit_cents + order.due_cents;
  const canPlay = registration.status === 'unpaid' && (await spotsLeft(q, clubId, game)) > 0;
  await setOrder(q, clubId, order.id, canPlay ? 'paid' : 'credited');
  if (canPlay) {
    await q.query("UPDATE registrations SET status = 'paid', paid_cents = $3 WHERE club_id = $1 AND id = $2", [clubId, registration.id, total]);
    await releaseHeldRefund(q, clubId, game.id);
    return 'spot';
  }
  await addCredit(q, clubId, registration.player_id, total, 'paid after the game filled up');
  if (registration.status === 'unpaid') {
    await q.query("UPDATE registrations SET status = 'waitlisted' WHERE club_id = $1 AND id = $2", [clubId, registration.id]);
  }
  return 'credit';
}

export async function cancel(q, clubId, registrationId, now) {
  const { game, registration } = await lockRegistration(q, clubId, registrationId);
  if (registration.status === 'cancelled') throw conflict('already_cancelled', 'Already cancelled');
  if (game.starts_at <= now) throw conflict('game_started', 'This game has already started');
  await cancelOpenOrder(q, clubId, registration);

  const wasPaid = registration.status === 'paid';
  const late = game.starts_at - now < LATE_CANCEL_HOURS * 3600_000;
  const held = wasPaid && late ? registration.paid_cents : 0;
  await q.query("UPDATE registrations SET status = 'cancelled', held_refund_cents = $3 WHERE club_id = $1 AND id = $2", [clubId, registrationId, held]);
  if (wasPaid && !late) await addCredit(q, clubId, registration.player_id, registration.paid_cents, 'cancelled in time');

  if (wasPaid) {
    // The first in the queue may now pay. They do not hold the spot until they do.
    await q.query(`UPDATE registrations SET status = 'unpaid' WHERE club_id = $1 AND id =
      (SELECT id FROM registrations WHERE club_id = $1 AND game_id = $2 AND status = 'waitlisted' ORDER BY position LIMIT 1)`, [clubId, game.id]);
  }
  return { status: 'cancelled', refund: held ? 'when_the_spot_is_taken' : wasPaid ? 'credited' : 'nothing_paid' };
}

/** Gives back the credit in an order that will not be used. */
export async function cancelOpenOrder(q, clubId, registration) {
  const { rows: [order] } = await q.query("UPDATE orders SET status = 'cancelled' WHERE club_id = $1 AND registration_id = $2 AND status = 'open' RETURNING *", [clubId, registration.id]);
  if (order) await addCredit(q, clubId, registration.player_id, order.credit_cents, 'order cancelled');
}

async function setOrder(q, clubId, orderId, status) {
  await q.query('UPDATE orders SET status = $3 WHERE club_id = $1 AND id = $2', [clubId, orderId, status]);
}

async function releaseHeldRefund(q, clubId, gameId) {
  const { rows: [held] } = await q.query(`SELECT id, player_id, held_refund_cents FROM registrations
    WHERE club_id = $1 AND game_id = $2 AND held_refund_cents > 0 ORDER BY position LIMIT 1 FOR UPDATE`, [clubId, gameId]);
  if (!held) return;
  await q.query('UPDATE registrations SET held_refund_cents = 0 WHERE club_id = $1 AND id = $2', [clubId, held.id]);
  await addCredit(q, clubId, held.player_id, held.held_refund_cents, 'late cancellation, spot taken');
}
