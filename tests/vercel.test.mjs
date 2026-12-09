import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { POST as scheduledOutboxPost } from "../api/outbox-dispatch.js";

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
  assert.equal(config.functions["api/[...path].js"].includeFiles, "packages/persistence/migrations/*.sql");
  assert.equal(config.functions["api/outbox-dispatch.js"].maxDuration, 300);
  assert.equal(config.functions["api/outbox-dispatch.js"].includeFiles, "packages/persistence/migrations/*.sql");
  assert.deepEqual(config.schedules["outbox-retry"], {
    schedule: "*/30 * * * *",
    function: "api/outbox-dispatch"
  });
  assert.deepEqual(config.rewrites, [{
    source: "/:path((?!api/).*)",
    destination: "/api/:path*"
  }]);
});

test("Vercel scheduled outbox function is private and uses the Schedules handler", async () => {
  const handler = await readFile(new URL("../api/outbox-dispatch.js", import.meta.url), "utf8");
  const config = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.match(handler, /handleSchedule/);
  assert.match(handler, /runOutboxDispatch/);
  assert.deepEqual(config.functions["api/outbox-dispatch.js"].experimentalTriggers, [
    { type: "schedule/v1beta" }
  ]);
});

test("private scheduled outbox function rejects ordinary requests", async () => {
  const response = await scheduledOutboxPost(new Request("https://example.test/api/outbox-dispatch", {
    method: "POST"
  }));
  assert.equal(response.status, 400);
});
