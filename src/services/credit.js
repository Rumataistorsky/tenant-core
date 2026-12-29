/** Two requests for one player's credit take turns until the transaction ends. */
async function lockCredit(q, clubId, playerId) {
  await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`credit:${clubId}:${playerId}`]);
}

export async function creditBalance(q, clubId, playerId) {
  const { rows } = await q.query('SELECT COALESCE(SUM(delta_cents), 0)::int AS balance FROM credit_ledger WHERE club_id = $1 AND player_id = $2', [clubId, playerId]);
  return rows[0].balance;
}

export async function addCredit(q, clubId, playerId, cents, reason) {
  if (cents === 0) return;
  if (cents < 0) throw new Error('addCredit only adds');
  await q.query('INSERT INTO credit_ledger (club_id, player_id, delta_cents, reason) VALUES ($1, $2, $3, $4)', [clubId, playerId, cents, reason]);
}

/** Takes up to `wanted` cents and says how much it took. The balance never goes below zero. */
export async function takeCredit(q, clubId, playerId, wanted, reason) {
  await lockCredit(q, clubId, playerId);
  const cents = Math.min(wanted, await creditBalance(q, clubId, playerId));
  if (cents <= 0) return 0;
  await q.query('INSERT INTO credit_ledger (club_id, player_id, delta_cents, reason) VALUES ($1, $2, $3, $4)', [clubId, playerId, -cents, reason]);
  return cents;
}
