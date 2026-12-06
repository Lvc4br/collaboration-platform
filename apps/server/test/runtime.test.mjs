import test from "node:test";
import assert from "node:assert/strict";
import { createRuntimeServer } from "../src/runtime.js";

test("runtime factory prepares HTTP and realtime without binding a port", async () => {
  const runtime = await createRuntimeServer({
    env: {
      NODE_ENV: "test",
      COLLABORATION_STORAGE: "memory",
      DATABASE_POOL_MAX: "not-used-in-memory-mode"
    }
  });

  try {
    assert.equal(runtime.storageMode, "memory");
    assert.equal(runtime.server.listening, false);
    await new Promise((resolve, reject) => {
      runtime.server.once("error", reject);
      runtime.server.listen(0, "127.0.0.1", resolve);
    });
    const address = runtime.server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "ok",
      service: "collaboration-platform-server"
    });
  } finally {
    await runtime.close();
  }

  assert.equal(runtime.server.listening, false);
});

test("runtime factory rejects in-memory storage in production", async () => {
  await assert.rejects(
    createRuntimeServer({
      env: { NODE_ENV: "production", COLLABORATION_STORAGE: "memory" }
    }),
    /Production deployments must use PostgreSQL persistence/
  );
});

test("runtime factory validates PostgreSQL pool capacity before creating a pool", async () => {
  let poolCreated = false;
  class UnexpectedPool {
    constructor() { poolCreated = true; }
  }

  await assert.rejects(
    createRuntimeServer({
      env: {
        NODE_ENV: "test",
        COLLABORATION_STORAGE: "postgres",
        DATABASE_URL: "postgresql://localhost/collaboration",
        DATABASE_POOL_MAX: "2"
      },
      PoolClass: UnexpectedPool
    }),
    /DATABASE_POOL_MAX/
  );
  assert.equal(poolCreated, false);
});
