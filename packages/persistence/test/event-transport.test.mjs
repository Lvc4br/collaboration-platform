import test from "node:test";
import assert from "node:assert/strict";
import { createInMemoryEventTransport } from "../src/event-transport.js";

function event(overrides = {}) {
  return {
    eventId: "event-1",
    type: "document.updated",
    aggregateId: "session-a:document-a",
    sequence: 1,
    payload: { sessionId: "session-a", documentId: "document-a" },
    ...overrides
  };
}

test("broadcast adapter delivers an independent copy to every gateway consumer", async () => {
  const transport = createInMemoryEventTransport();
  const gatewayA = [];
  const gatewayB = [];
  await transport.subscribe({ consumerId: "gateway-a", onEvent: (value) => gatewayA.push(value) });
  await transport.subscribe({ consumerId: "gateway-b", onEvent: (value) => gatewayB.push(value) });

  const result = await transport.publish(event());
  assert.deepEqual(result, { accepted: true, deliveredTo: 2, eventId: "event-1" });
  assert.equal(gatewayA.length, 1);
  assert.equal(gatewayB.length, 1);
  assert.deepEqual(gatewayA[0], gatewayB[0]);
  gatewayA[0].payload.documentId = "mutated";
  assert.equal(gatewayB[0].payload.documentId, "document-a");
  await transport.close();
});

test("each consumer can disconnect without affecting other gateways", async () => {
  const transport = createInMemoryEventTransport();
  const gatewayA = [];
  const gatewayB = [];
  const unsubscribeA = await transport.subscribe({ consumerId: "gateway-a", onEvent: (value) => gatewayA.push(value) });
  await transport.subscribe({ consumerId: "gateway-b", onEvent: (value) => gatewayB.push(value) });
  await unsubscribeA();
  await transport.publish(event({ eventId: "event-2", sequence: 2 }));
  assert.equal(gatewayA.length, 0);
  assert.equal(gatewayB.length, 1);
  await transport.close();
});

test("broadcast adapter intentionally delivers duplicate and out-of-order events as received", async () => {
  const transport = createInMemoryEventTransport();
  const received = [];
  await transport.subscribe({ consumerId: "gateway-a", onEvent: (value) => received.push(value) });
  await transport.publish(event({ eventId: "event-2", sequence: 2 }));
  await transport.publish(event({ eventId: "event-1", sequence: 1 }));
  await transport.publish(event({ eventId: "event-1", sequence: 1 }));
  assert.deepEqual(received.map((value) => [value.eventId, value.sequence]), [
    ["event-2", 2], ["event-1", 1], ["event-1", 1]
  ]);
  await transport.close();
});

test("transport validates event shape and lifecycle", async () => {
  const transport = createInMemoryEventTransport();
  await assert.rejects(transport.publish(event({ sequence: 0 })), /sequence/);
  await assert.rejects(transport.subscribe({ consumerId: "bad id", onEvent() {} }), /consumerId/);
  await transport.close();
  await assert.rejects(transport.publish(event()), /closed/);
  await assert.rejects(transport.subscribe({ consumerId: "gateway-a", onEvent() {} }), /closed/);
});
