import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_DIRECTORY = fileURLToPath(new URL("../migrations/", import.meta.url));
const LOCK_ID = "73190420261206";

function checksum(content) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Apply ordered SQL migrations using a node-postgres compatible pool.
 * Each migration is atomic and protected by a PostgreSQL advisory lock.
 */
export async function runMigrations(pool, { migrationsDirectory = DEFAULT_DIRECTORY } = {}) {
  if (!pool || typeof pool.connect !== "function") {
    throw new TypeError("A node-postgres compatible pool is required.");
  }

  const client = await pool.connect();
  const applied = [];
  let locked = false;

  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [LOCK_ID]);
    locked = true;
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        checksum CHAR(64) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const names = (await readdir(migrationsDirectory))
      .filter((name) => name.endsWith(".sql") && /^[0-9]+_[a-z0-9_-]+$/.test(name.slice(0, -4)))
      .sort();

    for (const name of names) {
      const sql = await readFile(join(migrationsDirectory, name), "utf8");
      const digest = checksum(sql);
      const existing = await client.query(
        "SELECT checksum FROM schema_migrations WHERE name = $1",
        [name]
      );

      if (existing.rows[0]) {
        if (existing.rows[0].checksum.trim() !== digest) {
          throw new Error(`Applied migration was modified: ${name}`);
        }
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)",
          [name, digest]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      applied.push(name);
    }

    return applied;
  } finally {
    if (locked) {
      try {
        await client.query("SELECT pg_advisory_unlock($1::bigint)", [LOCK_ID]);
      } finally {
        client.release();
      }
    } else {
      client.release();
    }
  }
}
