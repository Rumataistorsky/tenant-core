import test from 'node:test';
import assert from 'node:assert/strict';
import { inHours, setup } from './helpers.js';

const env = await setup();
const club = await env.club('bookings');

test('paying gives a spot', async () => {
  const game = await club.game();
  const { orderId, amountCents } = await club.joinAndCheckout(game);
  assert.equal(amountCents, 1500);
  assert.deepEqual((await club.webhook({ orderId, amountCents })).body, { result: 'spot' });
  assert.deepEqual(await club.statuses(game), ['paid']);
});

test('20 players pay for 5 spots at the same moment: 5 play, 15 get credit', async () => {
  const game = await club.game({ capacity: 5 });
  const players = await Promise.all(Array.from({ length: 20 }, (_, i) => club.player(`P${i}`)));
  const entries = await Promise.all(players.map((p) => club.joinAndCheckout(game, p)));
  const results = await Promise.all(entries.map((e) => club.webhook(e)));
  const count = (name) => results.filter((r) => r.body.result === name).length;
  assert.deepEqual([count('spot'), count('credit')], [5, 15]);
  assert.equal((await club.statuses(game)).filter((s) => s === 'paid').length, 5);
  const credits = await Promise.all(players.map(club.credit));
  assert.equal(credits.reduce((a, b) => a + b), 15 * 1500);
});

test('the same event sent 10 times at once counts once', async () => {
  const game = await club.game();
  const player = await club.player();
  const entry = await club.joinAndCheckout(game, player);
  const results = await Promise.all(Array.from({ length: 10 }, () => club.webhook({ ...entry, eventId: 'evt-same', paymentId: 'pay-same' })));
  assert.equal(results.filter((r) => r.body.result === 'spot').length, 1);
  assert.equal(results.filter((r) => r.body.result === 'duplicate').length, 9);
  assert.equal(await club.credit(player), 0);
});

test('one payment reported in several events counts once', async () => {
  const game = await club.game();
  const player = await club.player();
  const entry = await club.joinAndCheckout(game, player);
  const results = await Promise.all(Array.from({ length: 6 }, () => club.webhook({ ...entry, paymentId: 'pay-once' })));
  assert.deepEqual(results.map((r) => r.body.result).sort(), [...Array(5).fill('duplicate'), 'spot']);
  assert.equal(await club.credit(player), 0);
});

test('a full game puts the next player on the waitlist, and a cancellation lets them pay', async () => {
  const game = await club.game({ capacity: 1 });
  const first = await club.joinAndCheckout(game);
  await club.webhook(first);
  const second = await club.register(game, await club.player());
  const third = await club.register(game, await club.player());
  assert.deepEqual([second.status, third.status], ['waitlisted', 'waitlisted']);
  assert.equal((await club.call('POST', `/registrations/${second.id}/checkout`)).status, 409);
  await club.cancel(first.registrationId);
  assert.deepEqual(await club.statuses(game), ['unpaid', 'waitlisted']);
});

test('cancelling early gives credit at once', async () => {
  const game = await club.game();
  const player = await club.player();
  const entry = await club.joinAndCheckout(game, player);
  await club.webhook(entry);
  assert.equal((await club.cancel(entry.registrationId)).refund, 'credited');
  assert.equal(await club.credit(player), 1500);
});

test('cancelling late gives credit only when someone else pays for a spot', async () => {
  const game = await club.game({ capacity: 1, startsAt: inHours(5) });
  const player = await club.player();
  const entry = await club.joinAndCheckout(game, player);
  await club.webhook(entry);
  assert.equal((await club.cancel(entry.registrationId)).refund, 'when_the_spot_is_taken');
  assert.equal(await club.credit(player), 0);
  await club.webhook(await club.joinAndCheckout(game));
  assert.equal(await club.credit(player), 1500);
  assert.deepEqual(await club.statuses(game), ['paid']);
});

test('credit is used first, and enough credit needs no payment', async () => {
  const [some, enough] = [await club.player(), await club.player()];
  await club.giveCredit(some, 400);
  await club.giveCredit(enough, 2000);
  const game = await club.game();
  const partly = await club.checkout((await club.register(game, some)).id);
  assert.deepEqual([partly.creditCents, partly.dueCents, partly.status], [400, 1100, 'open']);
  const fully = await club.checkout((await club.register(game, enough)).id);
  assert.deepEqual([fully.dueCents, fully.status, fully.checkoutUrl], [0, 'paid', null]);
  assert.equal(await club.credit(enough), 500);
});

test('the same credit cannot be spent in two games at once', async () => {
  const player = await club.player();
  await club.giveCredit(player, 1500);
  const games = await Promise.all(Array.from({ length: 6 }, () => club.game()));
  const registrations = await Promise.all(games.map((g) => club.register(g, player)));
  const orders = await Promise.all(registrations.map((r) => club.checkout(r.id)));
  assert.equal(orders.reduce((sum, o) => sum + o.creditCents, 0), 1500);
  assert.equal(await club.credit(player), 0);
});

test('pressing Pay twice gives one order and takes credit once', async () => {
  const player = await club.player();
  await club.giveCredit(player, 500);
  const { id } = await club.register(await club.game(), player);
  const [a, b] = await Promise.all([club.checkout(id), club.checkout(id)]);
  assert.equal(a.orderId, b.orderId);
  assert.equal(a.checkoutUrl, b.checkoutUrl);
  assert.equal(await club.credit(player), 0);
});

test('money that arrives after a cancellation becomes credit', async () => {
  const player = await club.player();
  await club.giveCredit(player, 500);
  const entry = await club.joinAndCheckout(await club.game(), player);
  await club.cancel(entry.registrationId);
  assert.equal(await club.credit(player), 500);
  assert.equal((await club.webhook(entry)).body.result, 'credit');
  assert.equal(await club.credit(player), 1500);
});

test('a wrong amount or a second payment becomes credit and never a free spot', async () => {
  const game = await club.game();
  const player = await club.player();
  const entry = await club.joinAndCheckout(game, player);
  assert.equal((await club.webhook({ ...entry, amountCents: 1 })).body.result, 'credit');
  assert.deepEqual(await club.statuses(game), ['unpaid']);
  const again = await club.checkout(entry.registrationId);
  assert.deepEqual([again.creditCents, again.dueCents], [1, 1499]);
  await club.webhook({ orderId: again.orderId, amountCents: 1499 });
  await club.webhook({ orderId: again.orderId, amountCents: 1499 });
  assert.deepEqual(await club.statuses(game), ['paid']);
  assert.equal(await club.credit(player), 1499);
});

test('a player cannot register twice, even at the same moment', async () => {
  const [game, player] = [await club.game(), await club.player()];
  const results = await Promise.all(Array.from({ length: 5 }, () => club.call('POST', `/games/${game}/registrations`, { playerId: player })));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409]);
});

test('a game that has started is closed', async () => {
  const game = await club.game({ startsAt: inHours(-1) });
  assert.equal((await club.call('POST', `/games/${game}/registrations`, { playerId: await club.player() })).body.error, 'game_started');
});

test('a provider failure leaves an order that can be tried again', async () => {
  let fail = true;
  const original = env.provider.createCheckout;
  env.provider.createCheckout = async (...args) => { if (fail) throw new Error('provider is down'); return original(...args); };
  try {
    const { id } = await club.register(await club.game(), await club.player());
    const broken = await club.call('POST', `/registrations/${id}/checkout`);
    assert.deepEqual([broken.status, broken.body.message], [500, 'Something went wrong']);
    fail = false;
    assert.match((await club.checkout(id)).checkoutUrl, /^https:\/\/pay\.example\//);
  } finally {
    env.provider.createCheckout = original;
  }
});

test('nobody has negative credit and no game has more players than spots, after all of the above', async () => {
  const { rows: negative } = await env.owner.query('SELECT player_id FROM credit_ledger GROUP BY club_id, player_id HAVING sum(delta_cents) < 0');
  const { rows: overbooked } = await env.owner.query("SELECT g.id FROM games g JOIN registrations r ON r.game_id = g.id AND r.status = 'paid' GROUP BY g.id, g.capacity HAVING count(*) > g.capacity");
  const { rows: [{ count }] } = await env.owner.query('SELECT count(*)::int FROM credit_ledger');
  assert.ok(count > 10); // the owner here is a superuser, so this does see the rows
  assert.deepEqual([negative, overbooked], [[], []]);
});
