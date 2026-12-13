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


test("gitignore protects local secrets and backup directories", async () => {
  const ignore = await readFile(new URL("../.gitignore", import.meta.url), "utf8");
  const rules = ignore.split(/\r?\n/).map(rule => rule.trim());
  assert.ok(rules.includes("/secrets/"), "the local secrets directory must be ignored as its own rule");
  assert.ok(rules.includes("/backups/"), "local backup artifacts must be ignored");
  assert.ok(rules.includes(".env"));
  assert.ok(rules.includes("!.env.example"), "the documented environment template must remain trackable");
});


test("workspace runtime dependencies are pinned to exact versions", async () => {
  const extension = JSON.parse(await readFile(new URL("../apps/vscode-extension/package.json", import.meta.url), "utf8"));
  const server = JSON.parse(await readFile(new URL("../apps/server/package.json", import.meta.url), "utf8"));
  const documents = JSON.parse(await readFile(new URL("../packages/documents/package.json", import.meta.url), "utf8"));
  assert.deepEqual(extension.dependencies, { ws: "8.18.3", yjs: "13.6.27" });
  assert.deepEqual(server.dependencies, { pg: "8.16.3", ws: "8.18.3" });
  assert.deepEqual(documents.dependencies, { yjs: "13.6.27" });
});

test("prepare:vsix runs the full verification gate before packaging", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(
    pkg.scripts["prepare:vsix"],
    "npm run verify && npm run package:vsix --workspace collaboration-platform-vscode"
  );
});
