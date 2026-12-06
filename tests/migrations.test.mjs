import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../packages/persistence/src/migrate.js";

function fakePool() {
  const ledger = new Map();
  const statements = [];
  const client = {
    async query(sql, params = []) {
      const normalized = sql.trim();
      statements.push(normalized);
      if (normalized.startsWith("SELECT checksum FROM schema_migrations")) {
        const checksum = ledger.get(params[0]);
        return { rows: checksum ? [{ checksum }] : [] };
      }
      if (normalized.startsWith("INSERT INTO schema_migrations")) {
        ledger.set(params[0], params[1]);
      }
      return { rows: [] };
    },
    release() { statements.push("RELEASE"); }
  };
  return { connect: async () => client, ledger, statements };
}

test("migration runner applies each numbered migration once", async () => {
  const directory = await mkdtemp(join(tmpdir(), "collab-migrations-"));
  try {
    await writeFile(join(directory, "002_second.sql"), "SELECT 2;");
    await writeFile(join(directory, "001_first.sql"), "SELECT 1;");
    await writeFile(join(directory, "ignored.txt"), "not sql");
    const pool = fakePool();

    assert.deepEqual(await runMigrations(pool, { migrationsDirectory: directory }), [
      "001_first.sql", "002_second.sql"
    ]);
    assert.deepEqual(await runMigrations(pool, { migrationsDirectory: directory }), []);
    assert.equal(pool.ledger.size, 2);
    assert.equal(pool.statements.filter((sql) => sql === "COMMIT").length, 2);
    assert.equal(pool.statements.filter((sql) => sql === "RELEASE").length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("migration runner refuses to change an already applied migration", async () => {
  const directory = await mkdtemp(join(tmpdir(), "collab-migrations-"));
  try {
    const file = join(directory, "001_initial.sql");
    await writeFile(file, "SELECT 1;");
    const pool = fakePool();
    await runMigrations(pool, { migrationsDirectory: directory });
    await writeFile(file, "SELECT 2;");
    await assert.rejects(
      runMigrations(pool, { migrationsDirectory: directory }),
      /Applied migration was modified/
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
