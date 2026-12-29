import { randomUUID } from 'node:crypto';
import { signWebhook } from './signature.js';

/** Stands in for a card processor. Takes no money and makes no network call. */
export function fakeProvider() {
  const checkouts = new Map();
  return {
    checkouts,
    async createCheckout({ clubId, orderId, amountCents, idempotencyKey }) {
      if (!checkouts.has(idempotencyKey)) {
        checkouts.set(idempotencyKey, { clubId, orderId, amountCents, url: `https://pay.example/${orderId}` });
      }
      return { url: checkouts.get(idempotencyKey).url };
    },
    /** The signed webhook that a real provider would send after the player pays. */
    webhook({ clubId, orderId, amountCents, key, eventId = randomUUID(), paymentId = randomUUID(), at = Date.now() }) {
      const payload = JSON.stringify({ id: eventId, type: 'payment.completed', data: { paymentId, orderId, amountCents } });
      return {
        method: 'POST',
        url: `/webhooks/payments/${clubId}`,
        headers: { 'content-type': 'application/json', 'x-signature': signWebhook(payload, key, Math.floor(at / 1000)) },
        payload,
      };
    },
  };
}
