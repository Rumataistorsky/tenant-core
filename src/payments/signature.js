import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_SECONDS = 300;
const digest = (body, key, timestamp) => createHmac('sha256', key).update(`${timestamp}.`).update(body).digest();

export function signWebhook(body, key, timestamp) {
  return `t=${timestamp},v1=${digest(body, key, timestamp).toString('hex')}`;
}

/** `body` must be the raw bytes: parsing and printing the JSON again could change them. */
export function verifyWebhook(body, header, key, nowSeconds) {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!match) return false;
  if (Math.abs(nowSeconds - Number(match[1])) > TOLERANCE_SECONDS) return false;
  return timingSafeEqual(Buffer.from(match[2], 'hex'), digest(body, key, match[1]));
}
