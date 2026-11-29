import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MIGRATIONS_DIRECTORY = fileURLToPath(new URL("../migrations/", import.meta.url));
const LOCK_KEY = "collaboration-platform:migrations";

export async function runMigrations(pool, { directory = DEFAULT_MIGRATIONS_DIRECTORY } = {}) {
  if (!pool || typeof pool.connect !== "function") {
    throw new TypeError("A node-postgres compatible pool is required.");
  }

  const client = await pool.connect();
  const applied = [];
  let locked = false;

  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [LOCK_KEY]);
    locked = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS collaboration_schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const names = (await readdir(directory))
      .filter((name) => /^\\d+_[a-z0-9_-]+\\.sql$/.test(name))
      .sort();

    for (const name of names) {
      const existing = await client.query(
        "SELECT name FROM collaboration_schema_migrations WHERE name = $1",
        [name]
      );
      if (existing.rows.length > 0) continue;

      const sql = await readFile(join(directory, name), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO collaboration_schema_migrations (name) VALUES ($1)",
          [name]
        );
        await client.query("COMMIT");
        applied.push(name);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    return applied;
  } finally {
    if (locked) {
      try {
        await client.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_KEY]);
      } catch {
        // Releasing the connection also releases session-scoped advisory locks.
      }
    }
    client.release();
  }
}
