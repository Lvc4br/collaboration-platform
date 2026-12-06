import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("Vercel Function exports the shared HTTP server and keeps terminal disabled", async () => {
  const entrypoint = await readFile(new URL("../api/[...path].js", import.meta.url), "utf8");
  assert.match(entrypoint, /createRuntimeServer/);
  assert.match(entrypoint, /COLLABORATION_STORAGE: "postgres"/);
  assert.match(entrypoint, /COLLABORATION_TERMINAL_ENABLED: "false"/);
  assert.match(entrypoint, /DATABASE_POOL_MAX: process\.env\.DATABASE_POOL_MAX \?\? "3"/);
  assert.match(entrypoint, /server\.prependListener\("upgrade"/);
  assert.match(entrypoint, /export default server/);
  assert.doesNotMatch(entrypoint, /server\.listen\(/);
});

test("Vercel routing preserves application endpoints through the catch-all function", async () => {
  const config = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.equal(config.functions["api/[...path].js"].maxDuration, 300);
  assert.deepEqual(config.rewrites, [{
    source: "/:path((?!api/).*)",
    destination: "/api/:path*"
  }]);
});
