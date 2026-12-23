import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { closeRuntimeResources, createRuntimeServer, createSerializedDispatcher } from "../src/runtime.js";
import { createCollaborationServer, drainCollaborationServerRequests } from "../src/index.js";
import { InMemorySessionRepository, PostgresHttpRateLimiter } from "../../../packages/persistence/src/index.js";

test("runtime serializes every outbox dispatch caller and recovers after a failed dispatch", async () => {
  const calls = [];
  let active = 0;
  let maximumActive = 0;
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const dispatcher = createSerializedDispatcher(async (label) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    calls.push(`start:${label}`);
    try {
      if (label === "first") await firstGate;
      if (label === "second") throw new Error("expected dispatch failure");
      return label;
    } finally {
      calls.push(`end:${label}`);
      active -= 1;
    }
  });

  const first = dispatcher("first");
  const second = dispatcher("second");
  const third = dispatcher("third");
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(calls, ["start:first"]);
  assert.equal(active, 1);
  releaseFirst();
  assert.equal(await first, "first");
  await assert.rejects(second, /expected dispatch failure/);
  assert.equal(await third, "third");
  assert.deepEqual(calls, [
    "start:first", "end:first",
    "start:second", "end:second",
    "start:third", "end:third"
  ]);
  assert.equal(maximumActive, 1);
  assert.equal(active, 0);
});

test("runtime shutdown attempts every cleanup step and preserves failures", async () => {
  const calls = [];
  const realtimeFailure = new Error("realtime transport did not close");
  const poolFailure = new Error("database pool did not close");

  await assert.rejects(
    closeRuntimeResources([
      { name: "HTTP server", close: async () => { calls.push("http"); } },
      { name: "realtime gateway", close: async () => { calls.push("realtime"); throw realtimeFailure; } },
      { name: "PostgreSQL pool", close: async () => { calls.push("pool"); throw poolFailure; } }
    ]),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      assert.equal(error.errors[0].cause, realtimeFailure);
      assert.equal(error.errors[1].cause, poolFailure);
      return true;
    }
  );
  assert.deepEqual(calls, ["http", "realtime", "pool"]);
});

test("runtime initialization preserves startup failure when pool cleanup also fails", async () => {
  const startupFailure = new Error("database startup probe failed");
  const poolCloseFailure = new Error("pool close failed");
  class FailingPool {
    constructor() {}
    async query() { throw startupFailure; }
    end() { throw poolCloseFailure; }
  }

  await assert.rejects(
    createRuntimeServer({
      env: {
        NODE_ENV: "test",
        COLLABORATION_STORAGE: "postgres",
        DATABASE_URL: "postgresql://localhost/collaboration"
      },
      PoolClass: FailingPool
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, startupFailure);
      assert.equal(error.errors[0], startupFailure);
      assert.equal(error.errors[1].cause, poolCloseFailure);
      return true;
    }
  );
});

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
    const liveResponse = await fetch(`http://127.0.0.1:${address.port}/live`);
    assert.equal(liveResponse.status, 200);
    const readyResponse = await fetch(`http://127.0.0.1:${address.port}/ready`);
    assert.equal(readyResponse.status, 200);
    assert.deepEqual(await readyResponse.json(), {
      status: "ready",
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

test("runtime config exposes a bounded gateway-wide pending-message cap", async () => {
  const { readRuntimeConfig } = await import("../src/runtime.js");
  const defaults = readRuntimeConfig({ NODE_ENV: "test", COLLABORATION_STORAGE: "memory" });
  assert.equal(defaults.maxPendingMessagesPerGateway, 1024);
  const configured = readRuntimeConfig({
    NODE_ENV: "test",
    COLLABORATION_STORAGE: "memory",
    COLLABORATION_MAX_PENDING_MESSAGES_PER_GATEWAY: "256"
  });
  assert.equal(configured.maxPendingMessagesPerGateway, 256);
  assert.throws(() => readRuntimeConfig({
    NODE_ENV: "test",
    COLLABORATION_STORAGE: "memory",
    COLLABORATION_MAX_PENDING_MESSAGES_PER_GATEWAY: "100001"
  }), /COLLABORATION_MAX_PENDING_MESSAGES_PER_GATEWAY/);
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


test("readiness returns 503 when its dependency check fails without exposing internals", async () => {
  const server = createCollaborationServer({
    onReadinessCheck: async () => {
      throw new Error("database password or host details must not leak");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/ready`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      status: "not_ready",
      service: "collaboration-platform-server"
    });
    const live = await fetch(`http://127.0.0.1:${address.port}/live`);
    assert.equal(live.status, 200);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("readiness returns 503 when a dependency explicitly reports false", async () => {
  const server = createCollaborationServer({ onReadinessCheck: async () => false });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/ready`);
    assert.equal(response.status, 503);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});


test("readiness returns 503 when its dependency check does not settle", async () => {
  const server = createCollaborationServer({
    onReadinessCheck: () => new Promise(() => {})
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const startedAt = Date.now();
    const response = await fetch(`http://127.0.0.1:${server.address().port}/ready`);
    assert.equal(response.status, 503);
    assert.ok(Date.now() - startedAt < 4000, "readiness must fail within its bounded timeout");
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});


test("PostgreSQL HTTP rate limiter uses atomic shared buckets and returns retry delay", async () => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql, values });
      return { rows: [{ allowed: false, retry_after_seconds: 23 }] };
    }
  };
  const limiter = new PostgresHttpRateLimiter(pool, { pruneEvery: 100_000 });
  const decision = await limiter.consume({ bucketHash: "a".repeat(64), limit: 10, windowMs: 60_000 });
  assert.deepEqual(decision, { allowed: false, retryAfterSeconds: 23 });
  assert.match(calls[0].sql, /ON CONFLICT \(bucket_hash, window_started_at\)/);
  assert.match(calls[0].sql, /hit_count < \$2/);
  assert.deepEqual(calls[0].values, ["a".repeat(64), 10, 60_000]);
});

test("HTTP API uses the injected shared limiter and ignores untrusted forwarded IP headers", async () => {
  const decisions = [];
  const server = createCollaborationServer({
    repository: new InMemorySessionRepository(),
    rateLimits: { createSession: 1 },
    consumeHttpRateLimit: async (input) => {
      decisions.push(input);
      return decisions.length === 1
        ? { allowed: true, retryAfterSeconds: 60 }
        : { allowed: false, retryAfterSeconds: 17 };
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const url = `http://127.0.0.1:${server.address().port}/v1/sessions`;
    const request = (forwardedFor) => fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": forwardedFor
      },
      body: JSON.stringify({ displayName: "Rate limit test" })
    });
    const first = await request("198.51.100.10");
    assert.equal(first.status, 201);
    const second = await request("203.0.113.20");
    assert.equal(second.status, 429);
    assert.equal(second.headers.get("retry-after"), "17");
    assert.deepEqual(await second.json(), {
      error: "Too many requests. Retry after the rate-limit window."
    });
    assert.equal(decisions.length, 2);
    assert.equal(decisions[0].bucketHash, decisions[1].bucketHash,
      "client-controlled forwarding headers must not change the rate-limit identity");
    assert.match(decisions[0].bucketHash, /^[a-f0-9]{64}$/);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});


test("runtime closes its PostgreSQL pool when migration startup fails", async () => {
  const migrationFailure = new Error("migration transaction could not start");
  const calls = [];
  class MigrationFailingPool {
    constructor() {}
    on() {}
    async query(sql) {
      calls.push("pool.query");
      return { rows: [] };
    }
    async connect() {
      calls.push("pool.connect");
      return {
        async query(sql) {
          calls.push(String(sql).trim());
          if (String(sql).trim() === "BEGIN") throw migrationFailure;
          return { rows: [] };
        },
        release() { calls.push("client.release"); }
      };
    }
    async end() { calls.push("pool.end"); }
  }

  await assert.rejects(
    createRuntimeServer({
      env: {
        NODE_ENV: "test",
        COLLABORATION_STORAGE: "postgres",
        DATABASE_URL: "postgresql://localhost/collaboration"
      },
      PoolClass: MigrationFailingPool
    }),
    (error) => error === migrationFailure
  );
  assert.deepEqual(calls, [
    "pool.query",
    "pool.connect",
    "BEGIN",
    "ROLLBACK",
    "client.release",
    "pool.end"
  ]);
});


test("HTTP shutdown drain waits for handlers that outlive forcibly closed sockets", { timeout: 10000 }, async () => {
  let releaseReadiness;
  let readinessStarted;
  const readinessGate = new Promise((resolve) => { releaseReadiness = resolve; });
  const readinessEntered = new Promise((resolve) => { readinessStarted = resolve; });
  const server = createCollaborationServer({
    onReadinessCheck: async () => {
      readinessStarted();
      await readinessGate;
      return true;
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  try {
    const request = httpRequest({
      host: "127.0.0.1",
      port: server.address().port,
      method: "GET",
      path: "/ready"
    });
    request.on("error", () => {});
    request.end();
    await readinessEntered;

    const serverClosed = new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    server.closeAllConnections();
    await serverClosed;

    let drained = false;
    const drain = drainCollaborationServerRequests(server).then(() => { drained = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(drained, false,
      "closing the HTTP socket must not be mistaken for completion of its async handler");

    releaseReadiness();
    await drain;
    assert.equal(drained, true);
  } finally {
    releaseReadiness?.();
    if (server.listening) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }
});
