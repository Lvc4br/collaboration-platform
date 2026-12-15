import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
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
    const firstClose = runtime.close();
    const concurrentClose = runtime.close();
    assert.equal(firstClose, concurrentClose, "concurrent close calls must share one shutdown operation");
    await Promise.all([firstClose, concurrentClose]);
  }

  assert.equal(runtime.server.listening, false);
});

test("runtime factory rejects malformed integer configuration instead of truncating it", async () => {
  const { readRuntimeConfig } = await import("../src/runtime.js");
  for (const value of ["32garbage", "1.5", "1e2", "-1", ""]) {
    assert.throws(
      () => readRuntimeConfig({
        NODE_ENV: "test",
        COLLABORATION_STORAGE: "memory",
        COLLABORATION_MAX_CONNECTIONS_PER_SESSION: value
      }),
      /COLLABORATION_MAX_CONNECTIONS_PER_SESSION/
    );
  }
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

test("runtime factory requires explicit Upstash credentials and an outbox dispatch secret", async () => {
  let poolCreated = false;
  class UnexpectedPool {
    constructor() { poolCreated = true; }
  }
  await assert.rejects(
    createRuntimeServer({
      env: {
        NODE_ENV: "production",
        COLLABORATION_STORAGE: "postgres",
        COLLABORATION_EVENT_TRANSPORT: "upstash",
        DATABASE_URL: "postgresql://localhost/collaboration"
      },
      PoolClass: UnexpectedPool
    }),
    /UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN/
  );
  assert.equal(poolCreated, false);
});

test("shared terminal is disabled by default and requires explicit opt-in", async () => {
  const { readRuntimeConfig } = await import("../src/runtime.js");
  const defaults = readRuntimeConfig({ NODE_ENV: "test", COLLABORATION_STORAGE: "memory" });
  assert.equal(defaults.terminalEnabled, false);

  const optedIn = readRuntimeConfig({
    NODE_ENV: "test",
    COLLABORATION_STORAGE: "memory",
    COLLABORATION_TERMINAL_ENABLED: "true"
  });
  assert.equal(optedIn.terminalEnabled, true);

  assert.throws(
    () => readRuntimeConfig({
      NODE_ENV: "test",
      COLLABORATION_STORAGE: "memory",
      COLLABORATION_TERMINAL_ENABLED: "yes"
    }),
    /COLLABORATION_TERMINAL_ENABLED/
  );
});

test("runtime shutdown force-closes HTTP requests that exceed the grace period", async () => {
  const runtime = await createRuntimeServer({
    env: {
      NODE_ENV: "test",
      COLLABORATION_STORAGE: "memory",
      COLLABORATION_HTTP_SHUTDOWN_TIMEOUT_MS: "100"
    }
  });

  await new Promise((resolve, reject) => {
    runtime.server.once("error", reject);
    runtime.server.listen(0, "127.0.0.1", resolve);
  });

  const address = runtime.server.address();
  const request = httpRequest({
    host: "127.0.0.1",
    port: address.port,
    method: "POST",
    path: "/v1/sessions",
    headers: { "content-type": "application/json" }
  });
  request.on("error", () => {});
  request.flushHeaders();
  await new Promise((resolve, reject) => {
    request.once("socket", (socket) => {
      if (socket.connecting) socket.once("connect", resolve);
      else resolve();
    });
    request.once("error", reject);
  });
  request.write('{"displayName":');

  await runtime.close();
  assert.equal(runtime.server.listening, false);
});
