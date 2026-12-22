import { validateCollaborationEvent } from "./event-transport.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const STREAM_ID = /^\d+-\d+$/;

function validateOptions({ url, token, streamKey, maxLength, batchSize, pollIntervalMs, gapCheckIntervalMs, requestTimeoutMs, pubSubEnabled, wakeupChannel, fetchImpl }) {
  let parsed;
  try { parsed = new URL(url); } catch {
    throw new TypeError("url must be a valid HTTP(S) URL.");
  }
  const loopbackHosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  if (parsed.protocol !== "https:" &&
      !(parsed.protocol === "http:" && loopbackHosts.has(parsed.hostname.toLowerCase()))) {
    throw new TypeError("url must use HTTPS; HTTP is allowed only for loopback development.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TypeError("url must not contain credentials, query parameters, or a fragment.");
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
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 100 || requestTimeoutMs > 120_000) {
    throw new RangeError("requestTimeoutMs must be between 100 and 120000.");
  }
  if (typeof pubSubEnabled !== "boolean") throw new TypeError("pubSubEnabled must be a boolean.");
  if (typeof wakeupChannel !== "string" || !wakeupChannel.trim() || wakeupChannel.length > 256) {
    throw new TypeError("wakeupChannel must contain between 1 and 256 characters.");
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

function reconnectDelayMs(consumerId, attempt) {
  const ceiling = Math.min(30_000, 1_000 * (2 ** Math.min(attempt, 5)));
  // Stable per gateway and attempt: spread simultaneous reconnects without
  // relying on nondeterministic randomness in tests or changing retry bounds.
  let hash = 2_166_136_261;
  for (const byte of Buffer.from(consumerId + ":" + attempt)) {
    hash ^= byte;
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  const jitter = 0.75 + (hash / 0xffff_ffff) * 0.25;
  return Math.round(ceiling * jitter);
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
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !STREAM_ID.test(entry[0])) {
      throw new TypeError("Upstash stream entry has an invalid stream ID.");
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
 * REST Pub/Sub over SSE wakes subscribers immediately; periodic XREAD/XRANGE
 * polling remains as a bounded recovery and stream-trim detection fallback.
 */
export function createUpstashStreamsTransport({
  url,
  token,
  streamKey = "collaboration:events",
  maxLength = 100_000,
  batchSize = 100,
  pollIntervalMs = 15_000,
  gapCheckIntervalMs = 60_000,
  requestTimeoutMs = 10_000,
  pubSubEnabled = false,
  wakeupChannel = streamKey + ':wakeup',
  fetchImpl = globalThis.fetch
} = {}) {
  const baseUrl = validateOptions({ url, token, streamKey, maxLength, batchSize, pollIntervalMs, gapCheckIntervalMs, requestTimeoutMs, pubSubEnabled, wakeupChannel, fetchImpl });
  const subscribers = new Map();
  let closed = false;
  let closePromise = null;

  async function command(parts) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    timeout.unref?.();
    try {
      const response = await fetchImpl(baseUrl, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json"
        },
        body: JSON.stringify(parts),
        signal: controller.signal
      });
      let body;
      try { body = await response.json(); } catch {
        throw new Error("Upstash REST API returned a non-JSON response.");
      }
      if (!response.ok || body?.error) {
        throw new Error("Upstash Redis command failed: " + String(body?.error ?? response.statusText ?? response.status));
      }
      return body?.result;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error("Upstash Redis command timed out after " + requestTimeoutMs + "ms.");
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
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
      if (pubSubEnabled) {
        // XADD is the durable acceptance point. Pub/Sub is only a latency
        // optimization; a wakeup failure must not make callers retry XADD
        // and create duplicate durable stream entries.
        try {
          await command(["PUBLISH", wakeupChannel, result]);
        } catch {
          // Subscribers recover through their independent periodic XREAD.
        }
      }
      return { accepted: true, deliveredTo: 0, eventId: event.eventId, streamId: result };
    },

    captureCursor,

    async subscribe({ consumerId, onEvent, cursor, onError, onWakeupError, onReady, onGap } = {}) {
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
      if (onWakeupError !== undefined && typeof onWakeupError !== "function") {
        throw new TypeError("onWakeupError must be a function.");
      }
      if (onReady !== undefined && typeof onReady !== "function") {
        throw new TypeError("onReady must be a function.");
      }
      if (subscribers.has(consumerId)) throw new Error("consumerId is already subscribed.");

      const subscriber = {
        cursor, timer: null, stopped: false, polling: false, pendingPoll: false, pollTask: null,
        lastGapCheckAt: 0, pollFailureAttempt: 0, wakeupController: null, wakeupReader: null,
        wakeupTask: null, wakeupConnectTask: null, reconnectTimer: null, reconnectAttempt: 0, wakeupConnecting: false
      };
      subscribers.set(consumerId, subscriber);

      const pollOnce = () => {
        if (subscriber.stopped || closed) return Promise.resolve();
        if (subscriber.polling) {
          subscriber.pendingPoll = true;
          return subscriber.pollTask ?? Promise.resolve();
        }
        subscriber.polling = true;
        const task = (async () => {
          try {
            do {
              subscriber.pendingPoll = false;
              // Periodic REST reconciliation is a fallback for missed Pub/Sub
              // notifications and also detects stream trimming.
              const reconcileTrimmedCursor = async (oldestId) => {
                if (!oldestId || (subscriber.cursor !== "0-0" &&
                    compareStreamIds(subscriber.cursor, oldestId) >= 0)) return false;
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
                if (compareStreamIds(recoveredCursor, subscriber.cursor) < 0 ||
                    compareStreamIds(recoveredCursor, oldestId) < 0) {
                  throw new RangeError("onGap must return a cursor that does not regress and is at or beyond the oldest retained stream entry.");
                }
                subscriber.cursor = recoveredCursor;
                return true;
              };
  
              if (Date.now() - subscriber.lastGapCheckAt >= gapCheckIntervalMs) {
                const oldestId = parseOldestStreamId(await command([
                  "XRANGE", streamKey, "-", "+", "COUNT", 1
                ]));
                subscriber.lastGapCheckAt = Date.now();
                // An empty capture has no durable lower bound. If entries now
                // exist, reconcile authoritative PostgreSQL state before advancing.
                await reconcileTrimmedCursor(oldestId);
              }
  
              // Keep the pre-read cursor: trimming can race the periodic XRANGE
              // above. Recheck the oldest retained ID after XREAD and before
              // delivering its batch, so a batch cannot silently jump over entries
              // removed between the two commands.
              const readCursor = subscriber.cursor;
              const result = await command([
                "XREAD", "COUNT", batchSize, "STREAMS", streamKey, readCursor
              ]);
              let entries = parseStreamEntries(result, streamKey);
              const oldestAfterRead = parseOldestStreamId(await command([
                "XRANGE", streamKey, "-", "+", "COUNT", 1
              ]));
              if (oldestAfterRead && (readCursor === "0-0" ||
                  compareStreamIds(readCursor, oldestAfterRead) < 0)) {
                // The fetched batch may start after trimmed events. Discard it:
                // onGap rebuilds authoritative state and returns a fresh cursor.
                await reconcileTrimmedCursor(oldestAfterRead);
                entries = [];
              }
              let previousId = subscriber.cursor;
              for (const entry of entries) {
                if (compareStreamIds(entry.id, previousId) <= 0) {
                  throw new Error("Upstash XREAD returned a non-increasing stream ID.");
                }
                previousId = entry.id;
              }
              for (const entry of entries) {
                if (subscriber.stopped || closed) break;
                await onEvent(entry.event);
                subscriber.cursor = entry.id;
              }
              if (!subscriber.stopped && !closed) await onReady?.();
              if (entries.length === batchSize) subscriber.pendingPoll = true;
            } while (subscriber.pendingPoll && !subscriber.stopped && !closed);
            // Successful durable polling restores the normal cadence. Pub/Sub
            // handshakes alone never reset this counter.
            subscriber.pollFailureAttempt = 0;
          } catch (error) {
            subscriber.pollFailureAttempt = Math.min(10, subscriber.pollFailureAttempt + 1);
            throw error;
          } finally {
            subscriber.polling = false;
          }
        })();
        subscriber.pollTask = task;
        task.then(
          () => { if (subscriber.pollTask === task) subscriber.pollTask = null; },
          () => { if (subscriber.pollTask === task) subscriber.pollTask = null; }
        );
        return task;
      };

      const scheduleReconnect = () => {
        if (subscriber.stopped || closed || subscriber.reconnectTimer) return;
        const delay = reconnectDelayMs(consumerId, subscriber.reconnectAttempt);
        subscriber.reconnectAttempt += 1;
        subscriber.reconnectTimer = setTimeout(() => {
          subscriber.reconnectTimer = null;
          void startWakeupConnection();
        }, delay);
        subscriber.reconnectTimer.unref?.();
      };

      const consumeWakeupStream = async (reader) => {
        const decoder = new TextDecoder();
        let buffer = "";
        while (!subscriber.stopped && !closed) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Upstash Pub/Sub stream ended.");
          buffer += decoder.decode(chunk.value, { stream: true });
          let boundary;
          while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
            const block = buffer.slice(0, boundary);
            const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)[0];
            buffer = buffer.slice(boundary + separator.length);
            for (const line of block.split(/\r?\n/)) {
              if (!line.startsWith("data:")) continue;
              const data = line.slice(5).trimStart();
              const firstComma = data.indexOf(",");
              const secondComma = data.indexOf(",", firstComma + 1);
              if (firstComma < 0 || secondComma < 0) continue;
              const messageType = data.slice(0, firstComma);
              const channel = data.slice(firstComma + 1, secondComma);
              if (messageType === "message" && channel === wakeupChannel) {
                // Reset backoff only after the SSE connection proves useful.
                // A successful HTTP handshake followed by immediate EOF must
                // continue increasing the reconnect delay instead of looping
                // at the minimum interval forever.
                subscriber.reconnectAttempt = 0;
                // A wakeup only triggers durable polling; a Redis read or
                // event-handler failure must not be misclassified as an SSE
                // disconnect or force a needless Pub/Sub reconnect.
                try {
                  await pollOnce();
                } catch (error) {
                  try { await onError?.(error); } catch { /* isolate durable error observers */ }
                }
              }
            }
          }
        }
      };

      const connectWakeup = async () => {
        if (!pubSubEnabled || subscriber.stopped || closed ||
            subscriber.wakeupConnecting || subscriber.wakeupController) return;
        subscriber.wakeupConnecting = true;
        const controller = new AbortController();
        subscriber.wakeupController = controller;
        try {
          const response = await fetchImpl(
            baseUrl + "/subscribe/" + encodeURIComponent(wakeupChannel),
            {
              method: "POST",
              headers: {
                authorization: "Bearer " + token,
                accept: "text/event-stream"
              },
              signal: controller.signal
            }
          );
          if (!response.ok) throw new Error("Upstash Pub/Sub subscribe failed: " + String(response.statusText ?? response.status));
          const reader = response.body?.getReader?.();
          if (!reader) throw new TypeError("Upstash Pub/Sub did not return an event stream.");
          if (subscriber.stopped || closed) {
            try { await reader.cancel(); } catch { /* late connection cleanup */ }
            return;
          }
          subscriber.wakeupReader = reader;
          subscriber.wakeupTask = consumeWakeupStream(reader).catch(async (error) => {
            subscriber.wakeupController = null;
            subscriber.wakeupReader = null;
            if (!subscriber.stopped && !closed) {
              try { await onWakeupError?.(error); } catch { /* isolate wakeup error observers */ }
              scheduleReconnect();
            }
          });
          if (subscriber.started) {
            void pollOnce().catch(async (error) => {
              try { await onError?.(error); } catch { /* isolate error observers */ }
            });
          }
        } catch (error) {
          subscriber.wakeupController = null;
          subscriber.wakeupReader = null;
          if (!subscriber.stopped && !closed) {
            try { await onWakeupError?.(error); } catch { /* isolate wakeup error observers */ }
            scheduleReconnect();
          }
        } finally {
          subscriber.wakeupConnecting = false;
        }
      };

      const startWakeupConnection = () => {
        const task = connectWakeup();
        subscriber.wakeupConnectTask = task;
        task.then(
          () => { if (subscriber.wakeupConnectTask === task) subscriber.wakeupConnectTask = null; },
          () => { if (subscriber.wakeupConnectTask === task) subscriber.wakeupConnectTask = null; }
        );
        return task;
      };

      const schedule = () => {
        if (subscriber.stopped || closed || subscriber.timer) return;
        const delay = subscriber.pollFailureAttempt === 0
          ? pollIntervalMs
          : Math.min(60_000, pollIntervalMs * (2 ** Math.min(subscriber.pollFailureAttempt, 10)));
        subscriber.timer = setTimeout(async () => {
          subscriber.timer = null;
          try {
            await pollOnce();
          } catch (error) {
            try { await onError?.(error); } catch { /* isolate error observers */ }
          }
          schedule();
        }, delay);
        subscriber.timer.unref?.();
      };

      subscriber.stop = () => {
        if (subscriber.stopPromise) return subscriber.stopPromise;
        subscriber.stopped = true;
        subscriber.stopPromise = (async () => {
          if (subscriber.timer) clearTimeout(subscriber.timer);
          if (subscriber.reconnectTimer) clearTimeout(subscriber.reconnectTimer);
          subscriber.timer = null;
          subscriber.reconnectTimer = null;
          subscriber.wakeupController?.abort();
          try { await subscriber.wakeupReader?.cancel(); } catch { /* shutdown continues */ }
          await subscriber.wakeupConnectTask?.catch(() => {});
          await subscriber.wakeupTask?.catch(() => {});
          await subscriber.pollTask?.catch(() => {});
          subscribers.delete(consumerId);
        })();
        return subscriber.stopPromise;
      };

      // Start the optional wakeup connection in the background. A slow or
      // stalled SSE handshake must never block the durable XREAD polling path.
      if (pubSubEnabled) void startWakeupConnection();
      try {
        await pollOnce();
        if (subscriber.stopped || closed) {
          throw new Error("Event transport closed while the subscriber was starting.");
        }
        subscriber.started = true;
      } catch (error) {
        await subscriber.stop();
        throw error;
      }
      schedule();

      return subscriber.stop;
    },

    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        await Promise.all([...subscribers.values()].map((subscriber) => subscriber.stop()));
        subscribers.clear();
      })();
      return closePromise;
    }
  };
}
