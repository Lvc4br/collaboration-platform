import { validateCollaborationEvent } from "./event-transport.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const STREAM_ID = /^\d+-\d+$/;

function validateOptions({ url, token, streamKey, maxLength, batchSize, pollIntervalMs, gapCheckIntervalMs, fetchImpl }) {
  let parsed;
  try { parsed = new URL(url); } catch {
    throw new TypeError("url must be a valid HTTP(S) URL.");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new TypeError("url must use HTTP or HTTPS.");
  }
  if (typeof token !== "string" || !token.trim()) throw new TypeError("token is required.");
  if (typeof streamKey !== "string" || !streamKey.trim() || streamKey.length > 256) {
    throw new TypeError("streamKey must contain between 1 and 256 characters.");
  }
  if (!Number.isSafeInteger(maxLength) || maxLength < 100 || maxLength > 10_000_000) {
    throw new RangeError("maxLength must be between 100 and 10000000.");
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 500) {
    throw new RangeError("batchSize must be between 1 and 500.");
  }
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 60_000) {
    throw new RangeError("pollIntervalMs must be between 100 and 60000.");
  }
  if (!Number.isSafeInteger(gapCheckIntervalMs) || gapCheckIntervalMs < 1_000 || gapCheckIntervalMs > 600_000) {
    throw new RangeError("gapCheckIntervalMs must be between 1000 and 600000.");
  }
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function.");
  return parsed.toString().replace(/\/$/, "");
}

function parseFields(fields) {
  if (Array.isArray(fields)) {
    const result = {};
    for (let index = 0; index + 1 < fields.length; index += 2) {
      result[String(fields[index])] = String(fields[index + 1]);
    }
    return result;
  }
  if (fields && typeof fields === "object") return fields;
  throw new TypeError("Upstash stream entry fields are malformed.");
}

function compareStreamIds(left, right) {
  const [leftMs, leftSeq] = left.split("-").map(BigInt);
  const [rightMs, rightSeq] = right.split("-").map(BigInt);
  return leftMs === rightMs ? (leftSeq < rightSeq ? -1 : leftSeq > rightSeq ? 1 : 0)
    : leftMs < rightMs ? -1 : 1;
}

function parseOldestStreamId(result) {
  if (result == null || (Array.isArray(result) && result.length === 0)) return null;
  if (!Array.isArray(result[0]) || typeof result[0][0] !== "string" ||
      !STREAM_ID.test(result[0][0])) {
    throw new TypeError("Upstash XRANGE returned an invalid stream ID.");
  }
  return result[0][0];
}

function parseStreamEntries(result, streamKey) {
  if (result == null) return [];
  if (!Array.isArray(result)) throw new TypeError("Upstash XREAD returned an unexpected response.");
  const stream = result.find((entry) => Array.isArray(entry) && entry[0] === streamKey);
  if (!stream || !Array.isArray(stream[1])) return [];
  return stream[1].map((entry) => {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") {
      throw new TypeError("Upstash stream entry is malformed.");
    }
    const fields = parseFields(entry[1]);
    let payload;
    try { payload = JSON.parse(fields.payload); } catch {
      throw new TypeError("Upstash stream event payload is not valid JSON.");
    }
    const event = validateCollaborationEvent({
      eventId: fields.eventId,
      type: fields.type,
      aggregateId: fields.aggregateId,
      sequence: Number(fields.sequence),
      payload
    });
    return { id: entry[0], event };
  });
}

/**
 * Upstash Redis Streams adapter for serverless HTTP runtimes.
 *
 * Every subscriber reads independently with XREAD (never XREADGROUP), so each
 * warm gateway receives the full stream. Capture a cursor before reconciling
 * authoritative PostgreSQL state, then pass that cursor to subscribe().
 * REST XREAD is non-blocking; this adapter uses bounded polling.
 */
export function createUpstashStreamsTransport({
  url,
  token,
  streamKey = "collaboration:events",
  maxLength = 100_000,
  batchSize = 100,
  pollIntervalMs = 15_000,
  gapCheckIntervalMs = 60_000,
  fetchImpl = globalThis.fetch
} = {}) {
  const baseUrl = validateOptions({ url, token, streamKey, maxLength, batchSize, pollIntervalMs, gapCheckIntervalMs, fetchImpl });
  const subscribers = new Map();
  let closed = false;

  async function command(parts) {
    const response = await fetchImpl(baseUrl, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json"
      },
      body: JSON.stringify(parts)
    });
    let body;
    try { body = await response.json(); } catch {
      throw new Error("Upstash REST API returned a non-JSON response.");
    }
    if (!response.ok || body?.error) {
      throw new Error("Upstash Redis command failed: " + String(body?.error ?? response.statusText ?? response.status));
    }
    return body?.result;
  }

  async function captureCursor() {
    if (closed) throw new Error("Event transport is closed.");
    const result = await command(["XREVRANGE", streamKey, "+", "-", "COUNT", 1]);
    if (result == null || (Array.isArray(result) && result.length === 0)) return "0-0";
    if (!Array.isArray(result[0]) || typeof result[0][0] !== "string" ||
        !STREAM_ID.test(result[0][0])) {
      throw new TypeError("Upstash XREVRANGE returned an invalid stream ID.");
    }
    return result[0][0];
  }

  return {
    async publish(input) {
      if (closed) throw new Error("Event transport is closed.");
      const event = validateCollaborationEvent(input);
      const result = await command([
        "XADD", streamKey, "MAXLEN", "~", maxLength, "*",
        "eventId", event.eventId,
        "type", event.type,
        "aggregateId", event.aggregateId,
        "sequence", String(event.sequence),
        "payload", JSON.stringify(event.payload)
      ]);
      if (typeof result !== "string" || !STREAM_ID.test(result)) {
        throw new TypeError("Upstash XADD did not return a valid stream ID.");
      }
      return { accepted: true, deliveredTo: 0, eventId: event.eventId, streamId: result };
    },

    captureCursor,

    async subscribe({ consumerId, onEvent, cursor, onError, onReady, onGap } = {}) {
      if (closed) throw new Error("Event transport is closed.");
      if (typeof consumerId !== "string" || !SAFE_ID.test(consumerId)) {
        throw new TypeError("consumerId must be a safe identifier.");
      }
      if (typeof onEvent !== "function") throw new TypeError("onEvent must be a function.");
      if (typeof cursor !== "string" || !STREAM_ID.test(cursor)) {
        throw new TypeError("A cursor from captureCursor() is required before subscribing.");
      }
      if (onError !== undefined && typeof onError !== "function") {
        throw new TypeError("onError must be a function.");
      }
      if (onReady !== undefined && typeof onReady !== "function") {
        throw new TypeError("onReady must be a function.");
      }
      if (subscribers.has(consumerId)) throw new Error("consumerId is already subscribed.");

      const subscriber = { cursor, timer: null, stopped: false, polling: false, lastGapCheckAt: 0 };
      subscribers.set(consumerId, subscriber);

      const pollOnce = async () => {
        if (subscriber.stopped || subscriber.polling || closed) return;
        subscriber.polling = true;
        try {
          // XREAD alone cannot reveal that MAXLEN trimming removed entries
          // between this cursor and the current stream head. Check the oldest
          // retained ID before reading so a gateway never silently skips a gap.
          let oldestId = null;
          if (Date.now() - subscriber.lastGapCheckAt >= gapCheckIntervalMs) {
            oldestId = parseOldestStreamId(await command([
              "XRANGE", streamKey, "-", "+", "COUNT", 1
            ]));
            subscriber.lastGapCheckAt = Date.now();
          }
          // 0-0 is the intentional "empty at capture" sentinel. New entries
          // after that capture are expected, not evidence of trimming.
          if (oldestId && subscriber.cursor !== "0-0" &&
              compareStreamIds(subscriber.cursor, oldestId) < 0) {
            if (!onGap) {
              throw new Error("Upstash stream cursor was trimmed; onGap reconciliation is required.");
            }
            const recoveredCursor = await onGap({
              cursor: subscriber.cursor,
              oldestId,
              captureCursor
            });
            if (typeof recoveredCursor !== "string" || !STREAM_ID.test(recoveredCursor)) {
              throw new TypeError("onGap must return a valid cursor after authoritative reconciliation.");
            }
            subscriber.cursor = recoveredCursor;
          }
          const result = await command([
            "XREAD", "COUNT", batchSize, "STREAMS", streamKey, subscriber.cursor
          ]);
          const entries = parseStreamEntries(result, streamKey);
          for (const entry of entries) {
            if (subscriber.stopped || closed) break;
            await onEvent(entry.event);
            subscriber.cursor = entry.id;
          }
          if (!subscriber.stopped && !closed) await onReady?.();
        } finally {
          subscriber.polling = false;
        }
      };

      const schedule = () => {
        if (subscriber.stopped || closed || subscriber.timer) return;
        subscriber.timer = setTimeout(async () => {
          subscriber.timer = null;
          try {
            await pollOnce();
          } catch (error) {
            try { await onError?.(error); } catch { /* isolate error observers */ }
          }
          schedule();
        }, pollIntervalMs);
        subscriber.timer.unref?.();
      };

      try {
        await pollOnce();
      } catch (error) {
        subscriber.stopped = true;
        subscribers.delete(consumerId);
        throw error;
      }
      schedule();

      return async () => {
        if (subscriber.stopped) return;
        subscriber.stopped = true;
        if (subscriber.timer) clearTimeout(subscriber.timer);
        subscriber.timer = null;
        subscribers.delete(consumerId);
      };
    },

    async close() {
      if (closed) return;
      closed = true;
      for (const subscriber of subscribers.values()) {
        subscriber.stopped = true;
        if (subscriber.timer) clearTimeout(subscriber.timer);
      }
      subscribers.clear();
    }
  };
}
