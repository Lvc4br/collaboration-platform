const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_TYPE = /^[a-z][a-z0-9._-]{0,95}$/;

export function validateCollaborationEvent(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new TypeError("event must be an object.");
  }
  if (typeof event.eventId !== "string" || !SAFE_ID.test(event.eventId)) {
    throw new TypeError("eventId must be a safe stable identifier.");
  }
  if (typeof event.type !== "string" || !SAFE_TYPE.test(event.type)) {
    throw new TypeError("type must be a safe event type.");
  }
  if (typeof event.aggregateId !== "string" || !SAFE_ID.test(event.aggregateId)) {
    throw new TypeError("aggregateId must be a safe identifier.");
  }
  if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) {
    throw new TypeError("sequence must be a positive safe integer.");
  }
  if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) {
    throw new TypeError("payload must be a JSON object.");
  }
  try {
    const serialized = JSON.stringify(event);
    if (serialized === undefined || Buffer.byteLength(serialized) > 64 * 1024) {
      throw new RangeError("event must serialize to at most 64 KiB.");
    }
    return JSON.parse(serialized);
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new TypeError("event must contain JSON-serializable data.");
  }
}

/**
 * Broadcast-only reference adapter for contract and multi-consumer tests.
 * It deliberately provides no persistence, replay, ordering, or deduplication.
 */
export function createInMemoryEventTransport() {
  const subscribers = new Map();
  let closed = false;

  return {
    async publish(input) {
      if (closed) throw new Error("Event transport is closed.");
      const event = validateCollaborationEvent(input);
      const results = await Promise.all([...subscribers.values()].map(async (subscriber) => {
        await subscriber(cloneEvent(event));
      }));
      return { accepted: true, deliveredTo: results.length, eventId: event.eventId };
    },

    async subscribe({ consumerId, onEvent } = {}) {
      if (closed) throw new Error("Event transport is closed.");
      if (typeof consumerId !== "string" || !SAFE_ID.test(consumerId)) {
        throw new TypeError("consumerId must be a safe identifier.");
      }
      if (typeof onEvent !== "function") throw new TypeError("onEvent must be a function.");
      if (subscribers.has(consumerId)) throw new Error("consumerId is already subscribed.");
      subscribers.set(consumerId, onEvent);
      let unsubscribed = false;
      return async () => {
        if (unsubscribed) return;
        unsubscribed = true;
        subscribers.delete(consumerId);
      };
    },

    async close() {
      if (closed) return;
      closed = true;
      subscribers.clear();
    }
  };
}

function cloneEvent(event) {
  return JSON.parse(JSON.stringify(event));
}
