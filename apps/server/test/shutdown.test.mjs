import test from "node:test";
import assert from "node:assert/strict";
import { createShutdownCoordinator } from "../src/shutdown.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("concurrent shutdown signals share one cleanup promise", async () => {
  const startup = deferred();
  const cleanup = deferred();
  let closeCalls = 0;
  const loggedSignals = [];
  const shutdown = createShutdownCoordinator({
    waitForStartup: () => startup.promise,
    close: () => {
      closeCalls += 1;
      return cleanup.promise;
    },
    log: (signal) => loggedSignals.push(signal)
  });

  const first = shutdown("SIGTERM");
  const second = shutdown("SIGINT");
  assert.equal(first, second);
  assert.deepEqual(loggedSignals, ["SIGTERM"]);
  assert.equal(closeCalls, 0);

  startup.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closeCalls, 1);
  cleanup.resolve();
  await Promise.all([first, second]);
  assert.equal(closeCalls, 1);
});

test("shutdown still closes runtime resources when startup fails", async () => {
  let closeCalls = 0;
  const shutdown = createShutdownCoordinator({
    waitForStartup: () => Promise.reject(new Error("startup failed")),
    close: async () => { closeCalls += 1; }
  });

  await shutdown("SIGTERM");
  assert.equal(closeCalls, 1);
});

test("shutdown still closes runtime resources when startup throws synchronously", async () => {
  let closeCalls = 0;
  const shutdown = createShutdownCoordinator({
    waitForStartup: () => { throw new Error("synchronous startup failure"); },
    close: async () => { closeCalls += 1; }
  });

  await shutdown("SIGTERM");
  assert.equal(closeCalls, 1);
});

test("shutdown rejects invalid lifecycle callbacks", () => {
  assert.throws(
    () => createShutdownCoordinator({ waitForStartup: null, close: () => {} }),
    /must be functions/
  );
});
