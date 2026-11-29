import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../packages/persistence/src/migrate.js";

function createFakePool() {
  const applied = new Set();
  const statements = [];
  const client = {
    async query(sql, values = []) {
      statements.push(sql.trim().replace(/\\s+/g, " "));
      if (sql.includes("SELECT name FROM collaboration_schema_migrations")) {
        return { rows: applied.has(values[0]) ? [{ name: values[0] }] : [] };
      }
      if (sql.includes("INSERT INTO collaboration_schema_migrations")) {
        applied.add(values[0]);
      }
      return { rows: [] };
    },
    release() { statements.push("RELEASE"); }
  };
  return { applied, statements, async connect() { return client; } };
}

test("migration runner applies files in order and skips applied migrations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "collab-migrations-"));
  const pool = createFakePool();
  try {
    await writeFile(join(directory, "002_second.sql"), "SELECT 2;");
    await writeFile(join(directory, "001_first.sql"), "SELECT 1;");
    await writeFile(join(directory, "README.md"), "not a migration");

    assert.deepEqual(await runMigrations(pool, { directory }), [
      "001_first.sql",
      "002_second.sql"
    ]);
    assert.deepEqual(await runMigrations(pool, { directory }), []);
    assert.equal(pool.applied.size, 2);
    assert.equal(pool.statements.filter((sql) => sql === "RELEASE").length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("migration runner rejects a pool without connect", async () => {
  await assert.rejects(runMigrations({}), /node-postgres compatible pool/);
});
