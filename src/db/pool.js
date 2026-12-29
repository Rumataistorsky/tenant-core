import pg from 'pg';

/**
 * The only door to the database. There is no way to run a query without saying for which club,
 * except to look up a club by its address.
 */
export function createDb(connectionString, pool = new pg.Pool({ connectionString, max: 10 })) {
  pool.on('error', () => {}); // an idle connection dropped: the pool opens a new one

  return {
    /** Runs `fn` in one transaction in which row-level security shows only this club. */
    async withClub(clubId, fn) {
      if (!clubId) throw new Error('withClub needs a club id');
      const client = await pool.connect();
      let broken;
      try {
        await client.query('BEGIN');
        // `true` keeps the setting inside the transaction, so it cannot leak to the next user of the connection.
        await client.query("SELECT set_config('app.club_id', $1, true)", [clubId]);
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch((e) => { broken = e; });
        throw error;
      } finally {
        client.release(broken);
      }
    },

    async findClub({ slug, domain }) {
      const { rows } = slug
        ? await pool.query('SELECT id, slug, name FROM clubs WHERE slug = $1', [slug])
        : await pool.query('SELECT id, slug, name FROM clubs WHERE custom_domain = $1', [domain]);
      return rows[0] ?? null;
    },

    assertIsolation: () => assertIsolation(pool),
    close: () => pool.end(),
  };
}

/** Called at start-up. The app refuses to run if a wrong setting has switched the last layer off. */
async function assertIsolation(pool) {
  const { rows: [role] } = await pool.query(`
    SELECT rolsuper OR rolbypassrls AS bypasses,
      EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relowner = r.oid) AS owns_tables
    FROM pg_roles r WHERE rolname = current_user`);
  if (role.bypasses) throw new Error('The application role can bypass row-level security');
  if (role.owns_tables) throw new Error('The application role owns tables, so it could switch row-level security off');

  const { rows: open } = await pool.query(`
    SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'club_id' AND NOT a.attisdropped
    WHERE c.relkind = 'r' AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity
      OR NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid))`);
  if (open.length) throw new Error(`Row-level security is not forced on: ${open.map((r) => r.relname).join(', ')}`);
}
