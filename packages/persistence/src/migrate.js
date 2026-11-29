import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const DEFAULT_DIRECTORY = fileURLToPath(new URL("../migrations/", import.meta.url));
const MIGRATION_NAME = /^[0-9]{3}_[a-z0-9_]+[.]sql$/;

export async function runMigrations(pool, { directory = DEFAULT_DIRECTORY } = {}) {
  if (!pool || typeof pool.connect !== "function") {
    throw new TypeError("A node-postgres compatible pool is required.");
  }

  const names = (await readdir(directory)).filter((name) => MIGRATION_NAME.test(name)).sort();
  if (names.length === 0) throw new Error("No valid database migrations were found.");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(741923610)");
    await client.query([
      "CREATE TABLE IF NOT EXISTS collaboration_schema_migrations (",
      "  migration_name TEXT PRIMARY KEY,",
      "  checksum CHAR(64) NOT NULL,",
      "  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
      ")"
    ].join(String.fromCharCode(10)));

    const applied = [];
    for (const name of names) {
      const sql = await readFile(join(directory, name), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const existing = await client.query(
        "SELECT checksum FROM collaboration_schema_migrations WHERE migration_name = $1",
        [name]
      );
      if (existing.rows[0]) {
        if (existing.rows[0].checksum.trim() !== checksum) {
          throw new Error("Applied migration \"" + name + "\" has changed; create a new migration instead.");
        }
        continue;
      }

      await client.query(sql);
      await client.query(
        "INSERT INTO collaboration_schema_migrations (migration_name, checksum) VALUES ($1, $2)",
        [name, checksum]
      );
      applied.push(name);
    }

    await client.query("COMMIT");
    return applied;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
    throw error;
  } finally {
    client.release();
  }
}
