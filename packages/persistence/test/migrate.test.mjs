import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../src/migrate.js";

function createPool() {
  const migrations = new Map();
  const executed = [];
  let snapshot;
  const client = {
    async query(sql, values = []) {
      const normalized = sql.trim();
      if (normalized === "BEGIN") { snapshot = new Map(migrations); return { rows: [] }; }
      if (normalized === "COMMIT") { snapshot = undefined; return { rows: [] }; }
      if (normalized === "ROLLBACK") {
        migrations.clear();
        for (const [key, value] of snapshot ?? []) migrations.set(key, value);
        snapshot = undefined;
        return { rows: [] };
      }
      if (normalized.startsWith("SELECT pg_advisory_xact_lock") ||
          normalized.startsWith("CREATE TABLE IF NOT EXISTS")) return { rows: [] };
      if (normalized.startsWith("SELECT checksum")) {
        const value = migrations.get(values[0]);
        return { rows: value ? [{ checksum: value }] : [] };
      }
      if (normalized.startsWith("INSERT INTO collaboration_schema_migrations")) {
        migrations.set(values[0], values[1]);
        return { rows: [] };
      }
      executed.push(normalized);
      return { rows: [] };
    },
    release() {}
  };
  return {
    executed,
    async connect() { return client; },
    async query(sql) { return client.query(sql); }
  };
}

test("migrations apply once in lexical order and become no-ops on restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "collab-migrations-"));
  const pool = createPool();
  try {
    await writeFile(join(directory, "002_second.sql"), "CREATE TABLE second_table (id INT);");
    await writeFile(join(directory, "001_first.sql"), "CREATE TABLE first_table (id INT);");
    await writeFile(join(directory, "ignored.txt"), "not a migration");

    assert.deepEqual(await runMigrations(pool, { directory }), ["001_first.sql", "002_second.sql"]);
    assert.deepEqual(pool.executed, [
      "CREATE TABLE first_table (id INT);",
      "CREATE TABLE second_table (id INT);"
    ]);
    assert.deepEqual(await runMigrations(pool, { directory }), []);
    assert.equal(pool.executed.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("migration runner rejects edits to an already-applied migration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "collab-migrations-"));
  const pool = createPool();
  try {
    const migration = join(directory, "001_first.sql");
    await writeFile(migration, "CREATE TABLE first_table (id INT);");
    await runMigrations(pool, { directory });
    await writeFile(migration, "CREATE TABLE first_table (id BIGINT);");
    await assert.rejects(
      runMigrations(pool, { directory }),
      /has changed; create a new migration/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
