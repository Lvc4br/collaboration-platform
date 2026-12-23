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


test("migration failure rolls back the entire batch and releases its client", async () => {
  const directory = await mkdtemp(join(tmpdir(), "collab-migrations-"));
  const migrationFailure = new Error("second migration failed");
  const statements = [];
  let releaseCalls = 0;
  let transactionOpen = false;
  const client = {
    async query(sql) {
      const normalized = sql.trim();
      statements.push(normalized);
      if (normalized === "BEGIN") transactionOpen = true;
      if (normalized === "COMMIT") transactionOpen = false;
      if (normalized === "ROLLBACK") transactionOpen = false;
      if (normalized.startsWith("CREATE TABLE second_table")) throw migrationFailure;
      return { rows: [] };
    },
    release() { releaseCalls += 1; }
  };
  const pool = { async connect() { return client; } };

  try {
    await writeFile(join(directory, "001_first.sql"), "CREATE TABLE first_table (id INT);");
    await writeFile(join(directory, "002_second.sql"), "CREATE TABLE second_table (id INT);");

    await assert.rejects(runMigrations(pool, { directory }), (error) => error === migrationFailure);
    assert.ok(statements.indexOf("CREATE TABLE first_table (id INT);") <
      statements.indexOf("CREATE TABLE second_table (id INT);"));
    assert.ok(statements.includes("ROLLBACK"));
    assert.equal(statements.includes("COMMIT"), false);
    assert.equal(transactionOpen, false);
    assert.equal(releaseCalls, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("migration runner preserves the migration error when rollback also fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "collab-migrations-"));
  const migrationFailure = new Error("migration statement failed");
  const rollbackFailure = new Error("rollback connection failed");
  const statements = [];
  let releaseCalls = 0;
  const client = {
    async query(sql) {
      const normalized = sql.trim();
      statements.push(normalized);
      if (normalized.startsWith("CREATE TABLE broken_table")) throw migrationFailure;
      if (normalized === "ROLLBACK") throw rollbackFailure;
      return { rows: [] };
    },
    release() { releaseCalls += 1; }
  };
  const pool = { async connect() { return client; } };

  try {
    await writeFile(join(directory, "001_broken.sql"), "CREATE TABLE broken_table (id INT);");
    await assert.rejects(runMigrations(pool, { directory }), (error) => error === migrationFailure);
    assert.ok(statements.includes("ROLLBACK"));
    assert.equal(releaseCalls, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
