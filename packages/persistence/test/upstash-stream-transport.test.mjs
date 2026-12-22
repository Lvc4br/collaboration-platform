import test from "node:test";
import assert from "node:assert/strict";
import { createUpstashStreamsTransport } from "../src/upstash-stream-transport.js";

const event = {
  eventId: "document.updated:stable-event",
  type: "document.updated",
  aggregateId: "document:aggregate",
  sequence: 7,
  payload: { sessionId: "session-a", documentId: "src/main.js", sequence: 7 }
};

function response(result, { ok = true, statusText = "OK" } = {}) {
  return {
    ok,
    statusText,
    async json() { return { result }; }
  };
}

test("Upstash transport publishes validated events using XADD with bounded approximate trimming", async () => {
  const requests = [];
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io/",
    token: "secret",
    streamKey: "collaboration:events",
    maxLength: 5_000,
    fetchImpl: async (url, init) => {
      requests.push({ url, init, command: JSON.parse(init.body) });
      return response("1733500000000-0");
    }
  });

  const published = await transport.publish(event);
  assert.deepEqual(published, {
    accepted: true, deliveredTo: 0, eventId: event.eventId, streamId: "1733500000000-0"
  });
  assert.equal(requests[0].url, "https://example.upstash.io");
  assert.equal(requests[0].init.headers.authorization, "Bearer secret");
  assert.deepEqual(requests[0].command, [
    "XADD", "collaboration:events", "MAXLEN", "~", 5_000, "*",
    "eventId", event.eventId,
    "type", event.type,
    "aggregateId", event.aggregateId,
    "sequence", "7",
    "payload", JSON.stringify(event.payload)
  ]);
  await transport.close();
});

test("Upstash command requests abort after the configured timeout", async () => {
  let observedSignal;
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    requestTimeoutMs: 100,
    fetchImpl: async (_url, init) => {
      observedSignal = init.signal;
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("request aborted")), { once: true });
      });
    }
  });

  await assert.rejects(transport.publish(event), /timed out after 100ms/);
  assert.ok(observedSignal?.aborted);
  await transport.close();
});
test("Upstash keeps durable acceptance when the optional Pub/Sub wakeup fails", async () => {
  const commands = [];
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pubSubEnabled: true,
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      commands.push(command);
      if (command[0] === "XADD") return response("1733500000000-9");
      if (command[0] === "PUBLISH") return response(null, { ok: false, statusText: "temporarily unavailable" });
      throw new Error("Unexpected Redis command.");
    }
  });

  const published = await transport.publish(event);
  assert.deepEqual(published, {
    accepted: true, deliveredTo: 0, eventId: event.eventId, streamId: "1733500000000-9"
  });
  assert.equal(commands.filter(([name]) => name === "XADD").length, 1);
  assert.equal(commands.filter(([name]) => name === "PUBLISH").length, 1);
  await transport.close();
});

test("Upstash transport captures the current stream tail before state reconciliation", async () => {
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    fetchImpl: async (_url, init) => {
      assert.deepEqual(JSON.parse(init.body), ["XREVRANGE", "collaboration:events", "+", "-", "COUNT", 1]);
      return response([["1733500000000-4", ["eventId", "old"]]]);
    }
  });
  assert.equal(await transport.captureCursor(), "1733500000000-4");
  await transport.close();
});

test("Upstash starts durable polling without waiting for a stalled Pub/Sub SSE handshake", async () => {
  let wakeupAborted = false;
  const commands = [];
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pubSubEnabled: true,
    pollIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/subscribe/collaboration%3Aevents%3Awakeup")) {
        return await new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            wakeupAborted = true;
            reject(new Error("aborted"));
          }, { once: true });
        });
      }
      const command = JSON.parse(init.body);
      commands.push(command);
      if (command[0] === "XRANGE") return response([]);
      if (command[0] === "XREAD") return response(null);
      throw new Error("Unexpected Redis command: " + command[0]);
    }
  });

  const unsubscribe = await Promise.race([
    transport.subscribe({
      consumerId: "gateway-stalled-sse",
      cursor: "0-0",
      onEvent() {}
    }),
    new Promise((_, reject) => {
      const timeout = setTimeout(() => reject(new Error("SSE handshake blocked durable polling startup.")), 500);
      timeout.unref?.();
    })
  ]);

  assert.ok(commands.some(([name]) => name === "XREAD"));
  await unsubscribe();
  assert.equal(wakeupAborted, true);
  await transport.close();
});

test("Upstash rejects malformed or non-increasing stream IDs before advancing its cursor", async () => {
  const invalidBatches = [
    [["not-a-stream-id", [
      "eventId", event.eventId, "type", event.type, "aggregateId", event.aggregateId,
      "sequence", "7", "payload", JSON.stringify(event.payload)
    ]]],
    [["1733500000000-4", [
      "eventId", event.eventId, "type", event.type, "aggregateId", event.aggregateId,
      "sequence", "7", "payload", JSON.stringify(event.payload)
    ]]]
  ];

  for (const batch of invalidBatches) {
    const transport = createUpstashStreamsTransport({
      url: "https://example.upstash.io",
      token: "secret",
      fetchImpl: async (_url, init) => {
        const command = JSON.parse(init.body);
        if (command[0] === "XRANGE") return response([]);
        if (command[0] === "XREAD") return response([["collaboration:events", batch]]);
        throw new Error("Unexpected Redis command.");
      }
    });
    await assert.rejects(
      transport.subscribe({
        consumerId: "gateway-invalid-stream-id",
        cursor: "1733500000000-5",
        onEvent() {}
      }),
      /invalid stream ID|non-increasing stream ID/
    );
    await transport.close();
  }
});


test("Upstash subscribers independently XREAD after their cursor and advance only after handling", async () => {
  const commands = [];
  const delivered = [];
  let readyCalls = 0;
  let reads = 0;
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pollIntervalMs: 100,
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      commands.push(command);
      if (command[0] === "XREAD" && reads++ === 0) {
        return response([["collaboration:events", [[
          "1733500000000-5",
          ["eventId", event.eventId, "type", event.type, "aggregateId", event.aggregateId,
            "sequence", "7", "payload", JSON.stringify(event.payload)]
        ]]]]);
      }
      return response(null);
    }
  });

  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-a",
    cursor: "1733500000000-4",
    onEvent: async (received) => delivered.push(received),
    onReady: async () => { readyCalls += 1; }
  });
  assert.deepEqual(delivered, [event]);
  assert.equal(readyCalls, 1);
  await new Promise((resolve) => setTimeout(resolve, 130));
  const readsIssued = commands.filter((command) => command[0] === "XREAD");
  assert.equal(readsIssued.length, 2);
  assert.equal(commands.filter((command) => command[0] === "XRANGE").length, 1);
  assert.equal(readyCalls, 2);
  assert.deepEqual(readsIssued[0], [
    "XREAD", "COUNT", 100, "STREAMS", "collaboration:events", "1733500000000-4"
  ]);
  assert.equal(readsIssued[1].at(-1), "1733500000000-5");

  await unsubscribe();
  const countAtUnsubscribe = commands.length;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(commands.length, countAtUnsubscribe);
  await transport.close();
});

test("Upstash uses independent XREAD cursors so every gateway receives every event", async () => {
  const readers = [];
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      if (command[0] === "XRANGE") {
        return response([["1733500000000-5", []]]);
      }
      if (command[0] === "XREAD") readers.push(command.at(-1));
      return response([["collaboration:events", [[
        "1733500000000-6",
        ["eventId", event.eventId, "type", event.type, "aggregateId", event.aggregateId,
          "sequence", "7", "payload", JSON.stringify(event.payload)]
      ]]]]);
    }
  });
  const receivedA = [];
  const receivedB = [];
  const [unsubscribeA, unsubscribeB] = await Promise.all([
    transport.subscribe({ consumerId: "gateway-a", cursor: "1733500000000-5", onEvent: (item) => receivedA.push(item) }),
    transport.subscribe({ consumerId: "gateway-b", cursor: "1733500000000-5", onEvent: (item) => receivedB.push(item) })
  ]);
  assert.deepEqual(readers, ["1733500000000-5", "1733500000000-5"]);
  assert.deepEqual(receivedA, [event]);
  assert.deepEqual(receivedB, [event]);
  await unsubscribeA();
  await unsubscribeB();
  await transport.close();
});

test("Upstash reconciles an empty-stream capture before advancing past newly published entries", async () => {
  const commands = [];
  let reconciled = false;
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      commands.push(command);
      if (command[0] === "XRANGE") return response([["1733500000000-1", []]]);
      if (command[0] === "XREVRANGE") return response([["1733500000000-2", []]]);
      if (command[0] === "XREAD") return response(null);
      throw new Error("Unexpected Redis command.");
    }
  });
  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-empty", cursor: "0-0", onEvent() {},
    onGap: async ({ cursor, oldestId, captureCursor }) => {
      assert.equal(cursor, "0-0");
      assert.equal(oldestId, "1733500000000-1");
      const recoveredCursor = await captureCursor();
      reconciled = true;
      return recoveredCursor;
    }
  });
  assert.equal(reconciled, true);
  assert.deepEqual(commands.map((item) => item[0]), ["XRANGE", "XREVRANGE", "XREAD"]);
  assert.equal(commands[2].at(-1), "1733500000000-2");
  await unsubscribe();
  await transport.close();
});

test("Upstash detects trimmed cursors and resumes only after authoritative reconciliation", async () => {
  const commands = [];
  const received = [];
  let reconciled = false;
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      commands.push(command);
      if (command[0] === "XRANGE") {
        return response([["1733500000000-8", []]]);
      }
      if (command[0] === "XREVRANGE") {
        return response([["1733500000000-9", []]]);
      }
      if (command[0] === "XREAD") return response(null);
      throw new Error("Unexpected Redis command.");
    }
  });
  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-gap",
    cursor: "1733500000000-4",
    onEvent: (item) => received.push(item),
    onGap: async ({ cursor, oldestId, captureCursor }) => {
      assert.equal(cursor, "1733500000000-4");
      assert.equal(oldestId, "1733500000000-8");
      const freshCursor = await captureCursor();
      reconciled = true; // represents authoritative PostgreSQL reconciliation
      return freshCursor;
    }
  });
  assert.equal(reconciled, true);
  assert.deepEqual(commands.map((item) => item[0]), ["XRANGE", "XREVRANGE", "XREAD"]);
  assert.equal(commands[2].at(-1), "1733500000000-9");
  assert.deepEqual(received, []);
  await unsubscribe();
  await transport.close();
});

test("Upstash refuses to advance a trimmed cursor without a reconciliation handler", async () => {
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      return command[0] === "XRANGE"
        ? response([["1733500000000-8", []]])
        : response(null);
    }
  });
  await assert.rejects(transport.subscribe({
    consumerId: "gateway-gap", cursor: "1733500000000-4", onEvent() {}
  }), /onGap reconciliation is required/);
  await transport.close();
});

test("Upstash subscribe requires a cursor captured before reconciliation", async () => {
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    fetchImpl: async () => response(null)
  });
  await assert.rejects(transport.subscribe({
    consumerId: "gateway-a", onEvent() {}
  }), /cursor from captureCursor/);
  await transport.close();
});

test("Upstash transport validates configuration, events, and API failures", async () => {
  assert.throws(() => createUpstashStreamsTransport({
    url: "ftp://example.upstash.io", token: "secret"
  }), /HTTPS/);
  assert.throws(() => createUpstashStreamsTransport({
    url: "http://example.upstash.io", token: "secret"
  }), /HTTP is allowed only for loopback/);
  assert.throws(() => createUpstashStreamsTransport({
    url: "https://user:password@example.upstash.io", token: "secret"
  }), /must not contain credentials/);
  assert.throws(() => createUpstashStreamsTransport({
    url: "https://example.upstash.io?token=secret", token: "secret"
  }), /must not contain credentials/);
  const localDevelopmentTransport = createUpstashStreamsTransport({
    url: "http://127.0.0.1:8079", token: "local-secret",
    fetchImpl: async () => response(null)
  });
  await localDevelopmentTransport.close();
  assert.throws(() => createUpstashStreamsTransport({
    url: "https://example.upstash.io", token: ""
  }), /token is required/);
  assert.throws(() => createUpstashStreamsTransport({
    url: "https://example.upstash.io", token: "secret", gapCheckIntervalMs: 500
  }), /gapCheckIntervalMs must be between 1000 and 600000/);

  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    fetchImpl: async () => response(null, { ok: false, statusText: "Unauthorized" })
  });
  await assert.rejects(transport.publish(event), /Unauthorized/);
  await assert.rejects(transport.publish({ ...event, sequence: 0 }), /positive safe integer/);
  await transport.close();
});

test("Upstash publishes stream entries and wakes subscribers through REST Pub/Sub", async () => {
  const commands = [];
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pubSubEnabled: true,
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      commands.push(command);
      if (command[0] === "XADD") return response("1733500000000-7");
      if (command[0] === "PUBLISH") return response(1);
      throw new Error("Unexpected Redis command.");
    }
  });
  await transport.publish(event);
  assert.equal(commands[0][0], "XADD");
  assert.deepEqual(commands[1], [
    "PUBLISH", "collaboration:events:wakeup", "1733500000000-7"
  ]);
  await transport.close();
});

test("Upstash Pub/Sub wakeups drain the durable stream without waiting for the fallback poll", async () => {
  const commands = [];
  const delivered = [];
  const encoder = new TextEncoder();
  const queued = [{ done: false, value: encoder.encode("data: subscribe,collaboration:events:wakeup,1\n\n") }];
  const waiters = [];
  const reader = {
    read() {
      if (queued.length) return Promise.resolve(queued.shift());
      return new Promise((resolve) => waiters.push(resolve));
    },
    async cancel() {
      waiters.shift()?.({ done: true });
    }
  };
  const sendWakeup = () => {
    const chunk = {
      done: false,
      value: encoder.encode("data: message,collaboration:events:wakeup,1733500000000-6\n\n")
    };
    if (waiters.length) waiters.shift()(chunk);
    else queued.push(chunk);
  };
  let readCount = 0;
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pubSubEnabled: true,
    pollIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/subscribe/collaboration%3Aevents%3Awakeup")) {
        return { ok: true, statusText: "OK", body: { getReader: () => reader } };
      }
      const command = JSON.parse(init.body);
      commands.push(command);
      if (command[0] === "XRANGE") return response([["1733500000000-5", []]]);
      if (command[0] === "XREAD" && readCount++ === 0) return response(null);
      if (command[0] === "XREAD") {
        return response([["collaboration:events", [[
          "1733500000000-6",
          ["eventId", event.eventId, "type", event.type, "aggregateId", event.aggregateId,
            "sequence", "7", "payload", JSON.stringify(event.payload)]
        ]]]]);
      }
      throw new Error("Unexpected Redis command.");
    }
  });
  let resolveReceived;
  const received = new Promise((resolve) => { resolveReceived = resolve; });
  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-pubsub",
    cursor: "1733500000000-5",
    onEvent: (item) => { delivered.push(item); resolveReceived(item); }
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  sendWakeup();
  let timeout;
  const timedReceived = Promise.race([
    received,
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Pub/Sub wakeup was not delivered.")), 1_000);
    })
  ]);
  assert.deepEqual(await timedReceived, event);
  clearTimeout(timeout);
  assert.deepEqual(delivered, [event]);
  assert.equal(commands.filter((command) => command[0] === "XREAD").length, 2);
  await unsubscribe();
  await transport.close();
});


test("Upstash Pub/Sub reconnect backoff grows when SSE handshakes repeatedly end without messages", async () => {
  let subscriptionCount = 0;
  let resolveThirdSubscription;
  const thirdSubscription = new Promise((resolve) => { resolveThirdSubscription = resolve; });
  const thirdReaderWaiters = [];
  const readers = [
    { async read() { return { done: true }; }, async cancel() {} },
    { async read() { return { done: true }; }, async cancel() {} },
    {
      read() { return new Promise((resolve) => thirdReaderWaiters.push(resolve)); },
      async cancel() { thirdReaderWaiters.shift()?.({ done: true }); }
    }
  ];
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pubSubEnabled: true,
    pollIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/subscribe/collaboration%3Aevents%3Awakeup")) {
        const index = subscriptionCount++;
        if (index === 2) resolveThirdSubscription();
        return {
          ok: true,
          statusText: "OK",
          body: { getReader: () => readers[index] ?? readers[2] }
        };
      }
      const command = JSON.parse(init.body);
      if (command[0] === "XRANGE") return response([["1733500000000-5", []]]);
      if (command[0] === "XREAD") return response(null);
      throw new Error("Unexpected Redis command.");
    }
  });

  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-reconnect-backoff",
    cursor: "1733500000000-5",
    onEvent() {}
  });
  try {
    // The first retry has a 1s exponential ceiling and the second a 2s
    // ceiling; stable per-gateway jitter keeps both actual delays in 75–100%.
    // The previous implementation reset the counter at each HTTP 200 and
    // would already have attempted a third connection by this point.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    assert.equal(subscriptionCount, 2,
      "repeated empty SSE handshakes must not reset exponential reconnect backoff");
    let reconnectTimeout;
    await Promise.race([
      thirdSubscription,
      new Promise((_, reject) => {
        reconnectTimeout = setTimeout(
          () => reject(new Error("The third reconnect attempt was not scheduled.")), 2_000
        );
      })
    ]);
    clearTimeout(reconnectTimeout);
    assert.equal(subscriptionCount, 3);
  } finally {
    await unsubscribe();
    await transport.close();
  }
});


test("Upstash reconnects a dropped Pub/Sub SSE stream and replays missed events from its independent cursor", async () => {
  const commands = [];
  const delivered = [];
  const encoder = new TextEncoder();
  let subscriptionCount = 0;
  let xreadCount = 0;
  let fatalErrors = 0;
  let wakeupErrors = 0;
  const secondReaderWaiters = [];
  const readers = [
    {
      async read() { return { done: true }; },
      async cancel() {}
    },
    {
      read() {
        return new Promise((resolve) => secondReaderWaiters.push(resolve));
      },
      async cancel() {
        secondReaderWaiters.shift()?.({ done: true });
      }
    }
  ];
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pubSubEnabled: true,
    pollIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/subscribe/collaboration%3Aevents%3Awakeup")) {
        const index = subscriptionCount++;
        return {
          ok: true,
          statusText: "OK",
          body: { getReader: () => readers[index] }
        };
      }
      const command = JSON.parse(init.body);
      commands.push(command);
      if (command[0] === "XRANGE") return response([["1733500000000-5", []]]);
      if (command[0] === "XREAD" && xreadCount++ === 0) return response(null);
      if (command[0] === "XREAD") {
        return response([["collaboration:events", [[
          "1733500000000-6",
          ["eventId", event.eventId, "type", event.type, "aggregateId", event.aggregateId,
            "sequence", "7", "payload", JSON.stringify(event.payload)]
        ]]]]);
      }
      throw new Error("Unexpected Redis command.");
    }
  });

  let resolveReceived;
  const received = new Promise((resolve) => { resolveReceived = resolve; });
  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-reconnect",
    cursor: "1733500000000-5",
    onError: () => { fatalErrors += 1; },
    onWakeupError: () => { wakeupErrors += 1; },
    onEvent: (item) => { delivered.push(item); resolveReceived(item); }
  });

  let timeout;
  const timedReceived = Promise.race([
    received,
    new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error("The reconnect did not replay the missed stream event.")),
        3_000
      );
    })
  ]);
  assert.deepEqual(await timedReceived, event);
  clearTimeout(timeout);
  assert.equal(subscriptionCount, 2);
  assert.equal(fatalErrors, 0, "optional wakeup stream failure must not mark durable polling unhealthy");
  assert.equal(wakeupErrors, 1, "wakeup failure is reported through its dedicated callback");
  assert.deepEqual(delivered, [event]);
  const reads = commands.filter((command) => command[0] === "XREAD");
  assert.equal(reads.length, 2);
  assert.equal(reads[0].at(-1), "1733500000000-5");
  assert.equal(reads[1].at(-1), "1733500000000-5");

  await unsubscribe();
  await transport.close();
});

test("Upstash unsubscribe and close await an in-flight event handler", async (t) => {
  for (const shutdownMode of ["unsubscribe", "close"]) {
    await t.test(shutdownMode, async () => {
      let readCount = 0;
      let resolveHandlerStarted;
      const handlerStarted = new Promise((resolve) => { resolveHandlerStarted = resolve; });
      let releaseHandler;
      const handlerGate = new Promise((resolve) => { releaseHandler = resolve; });
      let shutdownFinished = false;
      const transport = createUpstashStreamsTransport({
        url: "https://example.upstash.io",
        token: "secret",
        pollIntervalMs: 100,
        fetchImpl: async (_url, init) => {
          const command = JSON.parse(init.body);
          if (command[0] === "XRANGE") return response([]);
          if (command[0] === "XREAD" && readCount++ === 0) return response(null);
          if (command[0] === "XREAD") {
            return response([["collaboration:events", [[
              "1733500000000-6",
              ["eventId", event.eventId, "type", event.type, "aggregateId", event.aggregateId,
                "sequence", "7", "payload", JSON.stringify(event.payload)]
            ]]]]);
          }
          throw new Error("Unexpected Redis command: " + command[0]);
        }
      });

      const unsubscribe = await transport.subscribe({
        consumerId: "gateway-shutdown-" + shutdownMode,
        cursor: "1733500000000-5",
        onEvent: async () => {
          resolveHandlerStarted();
          await handlerGate;
        }
      });

      await handlerStarted;
      const shutdown = (shutdownMode === "unsubscribe" ? unsubscribe() : transport.close())
        .then(() => { shutdownFinished = true; });
      await Promise.resolve();
      assert.equal(shutdownFinished, false,
        shutdownMode + " must wait for the active event handler to settle");

      releaseHandler();
      await shutdown;
      assert.equal(shutdownFinished, true);
      await transport.close();
    });
  }
});

test("Upstash close waits for a pending Pub/Sub handshake and cancels a late reader", async () => {
  let resolveHandshake;
  let readerCancelled = false;
  const handshake = new Promise((resolve) => { resolveHandshake = resolve; });
  const reader = {
    async read() { return { done: true }; },
    async cancel() { readerCancelled = true; }
  };
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pubSubEnabled: true,
    pollIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/subscribe/collaboration%3Aevents%3Awakeup")) return handshake;
      const command = JSON.parse(init.body);
      if (command[0] === "XRANGE") return response([]);
      if (command[0] === "XREAD") return response(null);
      throw new Error("Unexpected Redis command: " + command[0]);
    }
  });

  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-late-handshake",
    cursor: "1733500000000-5",
    onEvent() {}
  });
  let closeFinished = false;
  const closing = transport.close().then(() => { closeFinished = true; });
  await Promise.resolve();
  assert.equal(closeFinished, false, "close must await the pending handshake");
  resolveHandshake({
    ok: true,
    statusText: "OK",
    body: { getReader: () => reader }
  });
  await closing;
  assert.equal(readerCancelled, true, "a reader created after shutdown must be cancelled");
  await unsubscribe();
});

test("Upstash concurrent unsubscribe and close calls share their shutdown work", async () => {
  let readCount = 0;
  let resolveHandlerStarted;
  const handlerStarted = new Promise((resolve) => { resolveHandlerStarted = resolve; });
  let releaseHandler;
  const handlerGate = new Promise((resolve) => { releaseHandler = resolve; });
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pollIntervalMs: 100,
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      if (command[0] === "XRANGE") return response([]);
      if (command[0] === "XREAD" && readCount++ === 0) return response(null);
      if (command[0] === "XREAD") {
        return response([["collaboration:events", [[
          "1733500000000-6",
          ["eventId", event.eventId, "type", event.type, "aggregateId", event.aggregateId,
            "sequence", "7", "payload", JSON.stringify(event.payload)]
        ]]]]);
      }
      throw new Error("Unexpected Redis command: " + command[0]);
    }
  });
  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-concurrent-stop",
    cursor: "1733500000000-5",
    onEvent: async () => {
      resolveHandlerStarted();
      await handlerGate;
    }
  });
  await handlerStarted;

  const unsubscribeFirst = unsubscribe();
  const unsubscribeSecond = unsubscribe();
  assert.strictEqual(unsubscribeFirst, unsubscribeSecond,
    "repeated unsubscribe calls must share the same cleanup promise");
  const closeFirst = transport.close();
  const closeSecond = transport.close();
  assert.strictEqual(closeFirst, closeSecond,
    "repeated close calls must share the same cleanup promise");

  let closedBeforeHandler = false;
  void closeFirst.then(() => { closedBeforeHandler = true; });
  await Promise.resolve();
  assert.equal(closedBeforeHandler, false);
  releaseHandler();
  await Promise.all([unsubscribeFirst, closeFirst]);
  assert.equal(closedBeforeHandler, true);
});

test("Upstash subscribe rejects when transport closes during its initial poll", async () => {
  let resolveInitialRead;
  const initialRead = new Promise((resolve) => { resolveInitialRead = resolve; });
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      if (command[0] === "XRANGE") return response([]);
      if (command[0] === "XREAD") return initialRead;
      throw new Error("Unexpected Redis command: " + command[0]);
    }
  });
  const subscribing = transport.subscribe({
    consumerId: "gateway-startup-close",
    cursor: "1733500000000-5",
    onEvent() {}
  });
  const closing = transport.close();
  resolveInitialRead(response(null));
  await closing;
  await assert.rejects(subscribing, /closed while the subscriber was starting/);
});

test("Upstash retries from the last successfully delivered cursor after a partial handler failure", async () => {
  const delivered = [];
  const readCursors = [];
  let readCount = 0;
  let failedSecondEvent = false;
  let resolveThirdDelivery;
  const thirdDelivery = new Promise((resolve) => { resolveThirdDelivery = resolve; });
  const entries = [7, 8, 9].map((sequence) => {
    const item = {
      ...event,
      eventId: "document.updated:event-" + sequence,
      sequence,
      payload: { ...event.payload, sequence }
    };
    return [
      "1733500000000-" + sequence,
      ["eventId", item.eventId, "type", item.type, "aggregateId", item.aggregateId,
        "sequence", String(sequence), "payload", JSON.stringify(item.payload)]
    ];
  });
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pollIntervalMs: 100,
    gapCheckIntervalMs: 600_000,
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      if (command[0] === "XRANGE") return response([["1733500000000-5", []]]);
      if (command[0] === "XREAD") {
        readCursors.push(command.at(-1));
        if (readCount++ === 0) return response(null);
        if (readCount === 2) return response([["collaboration:events", entries]]);
        return response([["collaboration:events", entries.slice(1)]]);
      }
      throw new Error("Unexpected Redis command: " + command[0]);
    }
  });
  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-partial-delivery",
    cursor: "1733500000000-5",
    onError() {},
    onEvent: async (item) => {
      if (item.sequence === 8 && !failedSecondEvent) {
        failedSecondEvent = true;
        throw new Error("simulated handler failure");
      }
      delivered.push(item.sequence);
      if (item.sequence === 9) resolveThirdDelivery();
    }
  });
  try {
    let timeout;
    await Promise.race([
      thirdDelivery,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("partial batch was not retried")), 2_000);
      })
    ]);
    clearTimeout(timeout);
    assert.deepEqual(delivered, [7, 8, 9]);
    assert.deepEqual(readCursors.slice(0, 3), [
      "1733500000000-5",
      "1733500000000-5",
      "1733500000000-7"
    ], "retry must resume after the last successfully handled entry");
  } finally {
    await unsubscribe();
    await transport.close();
  }
});

test("Upstash rejects a gap-recovery cursor that regresses or precedes the retained stream", async () => {
  for (const recoveredCursor of ["1733500000000-3", "1733500000000-7"]) {
    const commands = [];
    const transport = createUpstashStreamsTransport({
      url: "https://example.upstash.io",
      token: "secret",
      fetchImpl: async (_url, init) => {
        const command = JSON.parse(init.body);
        commands.push(command);
        if (command[0] === "XRANGE") return response([["1733500000000-8", []]]);
        if (command[0] === "XREAD") return response(null);
        throw new Error("Unexpected Redis command: " + command[0]);
      }
    });
    await assert.rejects(transport.subscribe({
      consumerId: "gateway-invalid-gap-" + recoveredCursor.at(-1),
      cursor: "1733500000000-4",
      onEvent() {},
      onGap: async () => recoveredCursor
    }), /must return a cursor that does not regress and is at or beyond the oldest retained/);
    assert.deepEqual(commands.map((command) => command[0]), ["XRANGE"]);
    await transport.close();
  }
});

test("Upstash detects trimming between its pre-read check and XREAD before delivering the batch", async () => {
  const commands = [];
  const delivered = [];
  let reconciled = false;
  const fetchedBatch = [["1733500000000-6", [
    "eventId", event.eventId, "type", event.type, "aggregateId", event.aggregateId,
    "sequence", "7", "payload", JSON.stringify(event.payload)
  ]]];
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      commands.push(command);
      if (command[0] === "XRANGE") {
        // First call: no gap. Second call: trimming raced the XREAD.
        return response(commands.filter(([name]) => name === "XRANGE").length === 1
          ? [["1733500000000-4", []]]
          : [["1733500000000-6", []]]);
      }
      if (command[0] === "XREAD") return response([["collaboration:events", fetchedBatch]]);
      if (command[0] === "XREVRANGE") return response([["1733500000000-9", []]]);
      throw new Error("Unexpected Redis command: " + command[0]);
    }
  });
  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-trim-race",
    cursor: "1733500000000-5",
    onEvent: (item) => delivered.push(item),
    onGap: async ({ cursor, oldestId, captureCursor }) => {
      assert.equal(cursor, "1733500000000-5");
      assert.equal(oldestId, "1733500000000-6");
      const recoveredCursor = await captureCursor();
      reconciled = true;
      return recoveredCursor;
    }
  });
  assert.equal(reconciled, true, "the post-read retention check must trigger reconciliation");
  assert.deepEqual(delivered, [], "the possibly incomplete fetched batch must be discarded");
  assert.deepEqual(commands.map((command) => command[0]), [
    "XRANGE", "XREAD", "XRANGE", "XREVRANGE"
  ]);
  await unsubscribe();
  await transport.close();
});


test("Upstash keeps a healthy Pub/Sub stream when a wakeup-triggered durable read fails", async () => {
  const encoder = new TextEncoder();
  const queued = [{ done: false, value: encoder.encode(
    "data: subscribe,collaboration:events:wakeup,1\\n\\n"
  ) }];
  const waiters = [];
  const reader = {
    read() {
      if (queued.length) return Promise.resolve(queued.shift());
      return new Promise((resolve) => waiters.push(resolve));
    },
    async cancel() {
      while (waiters.length) waiters.shift()({ done: true });
    }
  };
  let subscriptionCount = 0;
  let readCount = 0;
  let durableErrors = 0;
  let wakeupErrors = 0;
  let resolveDurableError;
  const durableError = new Promise((resolve) => { resolveDurableError = resolve; });
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pubSubEnabled: true,
    pollIntervalMs: 60_000,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/subscribe/collaboration%3Aevents%3Awakeup")) {
        subscriptionCount += 1;
        return { ok: true, statusText: "OK", body: { getReader: () => reader } };
      }
      const command = JSON.parse(init.body);
      if (command[0] === "XRANGE") return response([]);
      if (command[0] === "XREAD" && readCount++ === 1) {
        throw new Error("temporary durable read failure");
      }
      if (command[0] === "XREAD") return response(null);
      throw new Error("Unexpected Redis command: " + command[0]);
    }
  });
  const sendWakeup = () => {
    const chunk = {
      done: false,
      value: encoder.encode(
        "data: message,collaboration:events:wakeup,1733500000000-6\\n\\n"
      )
    };
    if (waiters.length) waiters.shift()(chunk);
    else queued.push(chunk);
  };
  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-wakeup-read-failure",
    cursor: "1733500000000-5",
    onEvent() {},
    onError: () => {
      durableErrors += 1;
      resolveDurableError();
    },
    onWakeupError: () => { wakeupErrors += 1; }
  });
  try {
    sendWakeup();
    await Promise.race([
      durableError,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error("durable read failure was not reported")), 1_000
      ))
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(durableErrors, 1);
    assert.equal(wakeupErrors, 0,
      "a failed XREAD must not be reported as a Pub/Sub transport failure");
    assert.equal(subscriptionCount, 1,
      "a healthy SSE connection must not reconnect after a durable read failure");
  } finally {
    await unsubscribe();
    await transport.close();
  }
});


test("Upstash exponentially backs off durable polling after Redis failures and resets after recovery", async () => {
  let readCount = 0;
  const failureTimes = [];
  let recoveredAt = 0;
  let errorCount = 0;
  let resolveRecovery;
  const recovered = new Promise((resolve) => { resolveRecovery = resolve; });
  const transport = createUpstashStreamsTransport({
    url: "https://example.upstash.io",
    token: "secret",
    pollIntervalMs: 100,
    fetchImpl: async (_url, init) => {
      const command = JSON.parse(init.body);
      if (command[0] === "XRANGE") return response([]);
      if (command[0] === "XREAD") {
        readCount += 1;
        if (readCount === 1) return response(null);
        if (readCount === 2 || readCount === 3) {
          failureTimes.push(Date.now());
          throw new Error("temporary Redis outage");
        }
        if (readCount === 4) {
          recoveredAt = Date.now();
          resolveRecovery();
          return response(null);
        }
        return response(null);
      }
      throw new Error("Unexpected Redis command: " + command[0]);
    }
  });
  const unsubscribe = await transport.subscribe({
    consumerId: "gateway-durable-poll-backoff",
    cursor: "0-0",
    onEvent() {},
    onError: () => { errorCount += 1; }
  });
  let timeout;
  try {
    await Promise.race([
      recovered,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("durable polling did not recover")), 2_000
        );
      })
    ]);
    clearTimeout(timeout);
    assert.equal(errorCount, 2);
    assert.equal(readCount, 4);
    assert.ok(failureTimes[1] - failureTimes[0] >= 175,
      "the first failure must increase the next delay above the 100ms normal cadence");
    assert.ok(recoveredAt - failureTimes[1] >= 350,
      "the second consecutive failure must increase the delay exponentially again");
  } finally {
    clearTimeout(timeout);
    await unsubscribe();
    await transport.close();
  }
});
