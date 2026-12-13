import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("VS Code capability authority bundle stays identical to the shared package source", async () => {
  const bundled = await readFile(new URL("../src/local-capability-authority.mjs", import.meta.url), "utf8");
  const source = await readFile(new URL("../../../packages/capabilities/src/index.js", import.meta.url), "utf8");
  assert.equal(bundled, source);
});
