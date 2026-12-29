import { addCredit } from './credit.js';
import { cancelOpenOrder, lockRegistration, openOrder, settle } from './registrations.js';

/**
 * The provider is called between two transactions, never inside one, so a slow provider does not
 * keep a game locked. The order id is the idempotency key: after a failure, trying again is safe.
 */
export async function checkout(db, provider, clubId, registrationId, now) {
  const order = await db.withClub(clubId, (q) => openOrder(q, clubId, registrationId, now));
  if (order.status !== 'open' || order.checkout_url) return summary(order);
  const { url } = await provider.createCheckout({ clubId, orderId: order.id, amountCents: order.due_cents, idempotencyKey: order.id });
  await db.withClub(clubId, (q) => q.query('UPDATE orders SET checkout_url = $3 WHERE club_id = $1 AND id = $2', [clubId, order.id, url]));
  return summary({ ...order, checkout_url: url });
}

const summary = (o) => ({ orderId: o.id, status: o.status, creditCents: o.credit_cents, dueCents: o.due_cents, checkoutUrl: o.checkout_url ?? null });

/**
 * Providers send the same event more than once, and can report one payment in two events.
 * Both the event and the payment are stored under a unique key in the same transaction as
 * their effect, so money counts once or not at all.
 */
export async function applyPaymentEvent(q, clubId, event) {
  const fresh = await q.query('INSERT INTO payment_events (club_id, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [clubId, event.id]);
  if (!fresh.rowCount) return 'duplicate';
  if (event.type !== 'payment.completed') return 'ignored';

  const { paymentId, orderId, amountCents } = event.data;
  // Two events about one payment: the second waits here, then finds the first one's row.
  await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`payment:${clubId}:${paymentId}`]);
  const known = await q.query('SELECT 1 FROM payments WHERE club_id = $1 AND provider_payment_id = $2', [clubId, paymentId]);
  if (known.rowCount) return 'duplicate';

  const record = (outcome, order) => q.query('INSERT INTO payments (club_id, provider_payment_id, order_id, amount_cents, outcome) VALUES ($1, $2, $3, $4, $5)',
    [clubId, paymentId, order?.id ?? null, amountCents, outcome]);

  const { rows: [found] } = await q.query('SELECT id, registration_id FROM orders WHERE club_id = $1 AND id = $2', [clubId, orderId]);
  if (!found) {
    await record('unmatched'); // kept for a person to look at
    return 'unmatched';
  }
  const { game, registration } = await lockRegistration(q, clubId, found.registration_id);
  const { rows: [order] } = await q.query('SELECT * FROM orders WHERE club_id = $1 AND id = $2 FOR UPDATE', [clubId, found.id]);

  let outcome;
  if (order.status === 'open' && order.due_cents === amountCents) {
    outcome = await settle(q, clubId, { game, registration, order });
  } else {
    // Paid after cancelling, paid twice, or the wrong amount. The money is never lost: it becomes credit.
    if (order.status === 'open') await cancelOpenOrder(q, clubId, registration);
    await addCredit(q, clubId, registration.player_id, amountCents, 'payment that did not fit its order');
    outcome = 'credit';
  }
  await record(outcome, order);
  return outcome;
}
