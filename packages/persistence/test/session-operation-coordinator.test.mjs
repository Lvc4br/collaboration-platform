import test from "node:test";
import assert from "node:assert/strict";
import { SessionOperationCoordinator } from "../src/session-operation-coordinator.js";

test("session operation coordinator serializes one session without blocking another", async () => {
  const coordinator = new SessionOperationCoordinator();
  const order = [];
  let releaseFirst;
  const blocked = new Promise((resolve) => { releaseFirst = resolve; });

  const first = coordinator.run("session-a", async () => {
    order.push("a-start");
    await blocked;
    order.push("a-end");
  });
  const second = coordinator.run("session-a", async () => {
    order.push("a-second");
  });
  const independent = coordinator.run("session-b", async () => {
    order.push("b-independent");
  });

  await independent;
  assert.deepEqual(order, ["a-start", "b-independent"]);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["a-start", "b-independent", "a-end", "a-second"]);
});

test("a rejected session operation does not poison later queued work", async () => {
  const coordinator = new SessionOperationCoordinator();
  const failure = coordinator.run("session-a", async () => {
    throw new Error("expected failure");
  });
  const recovery = coordinator.run("session-a", async () => "recovered");

  await assert.rejects(failure, /expected failure/);
  assert.equal(await recovery, "recovered");
});
