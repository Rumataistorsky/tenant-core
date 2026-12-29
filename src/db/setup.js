import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrate } from './migrate.js';

/**
 * Makes a throw-away database with its own unprivileged role. For the tests and the demo.
 * `adminUrl` must belong to a role that may create databases and roles.
 */
export async function createScratchDatabase(adminUrl) {
  const name = `tenant_core_${randomBytes(6).toString('hex')}`;
  const password = randomBytes(18).toString('hex');
  await run(adminUrl, `CREATE ROLE ${name} LOGIN PASSWORD '${password}'`, `CREATE DATABASE ${name}`);

  const ownerUrl = new URL(adminUrl);
  ownerUrl.pathname = `/${name}`;
  const appUrl = new URL(ownerUrl);
  appUrl.username = name;
  appUrl.password = password;
  await migrate(ownerUrl.href, name);
  return {
    ownerUrl: ownerUrl.href,
    appUrl: appUrl.href,
    drop: () => run(adminUrl, `DROP DATABASE ${name} WITH (FORCE)`, `DROP ROLE ${name}`),
  };
}

async function run(url, ...statements) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    for (const sql of statements) await client.query(sql);
  } finally {
    await client.end();
  }
}

export function adminUrlFromEnv() {
  const url = process.env.ADMIN_DATABASE_URL;
  if (!url) throw new Error('Set ADMIN_DATABASE_URL to a PostgreSQL role that may create databases, for example postgres://postgres:postgres@127.0.0.1:5432/postgres');
  return url;
}
