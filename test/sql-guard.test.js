import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Layer 2 depends on people not forgetting. This reads the source and remembers for them:
// every SQL text that uses a table with a club_id has to mention club_id.
const root = new URL('../src/', import.meta.url).pathname;
const schema = readFileSync(join(root, 'db/migrations/001_init.sql'), 'utf8');
const scoped = [...schema.matchAll(/CREATE TABLE (\w+) \(([\s\S]*?)\n\);/g)].filter((m) => /\bclub_id\b/.test(m[2])).map((m) => m[1]);

export function unscopedQueries(source) {
  const texts = source.match(/`(?:\\.|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g) ?? [];
  const uses = new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE)\\s+(?:${scoped.join('|')})\\b`, 'i');
  return texts.filter((t) => uses.test(t) && !/\bclub_id\b/.test(t));
}

test('the guard knows the tables', () => assert.equal(scoped.length, 9));

test('no query in the source forgets the club', () => {
  const files = readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.js'));
  assert.ok(files.length > 8);
  const found = files.flatMap((f) => unscopedQueries(readFileSync(join(root, f), 'utf8')).map((sql) => `${f}: ${sql}`));
  assert.deepEqual(found, []);
});

test('the guard does find a bad query', () => {
  assert.equal(unscopedQueries("q.query('SELECT * FROM players WHERE id = $1')").length, 1);
  assert.equal(unscopedQueries('q.query(`UPDATE orders\n SET status = 1`)').length, 1);
  assert.equal(unscopedQueries('q.query("DELETE FROM games")').length, 1);
  assert.equal(unscopedQueries("q.query('SELECT * FROM players WHERE club_id = $1')").length, 0);
});
