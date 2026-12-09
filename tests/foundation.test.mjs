import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("package metadata identifies project and license", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.name, "collaboration-platform");
  assert.equal(pkg.license, "Apache-2.0");
  assert.ok(pkg.engines.node.includes("22"));
});

test("README accurately describes the persistence integration status", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const server = await readFile(new URL("../apps/server/src/runtime.js", import.meta.url), "utf8");
  assert.match(readme, /pre-alpha/i);
  assert.match(readme, /default server still uses in-memory storage/i);
  assert.match(readme, /COLLABORATION_STORAGE=postgres/);
  assert.match(readme, /DATABASE_URL/);
  assert.match(server, /env.NODE_ENV === "production"/);
  assert.match(server, /runMigrations\(pool\)/);
});
