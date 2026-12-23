/**
 * Owns a dedicated node-postgres client for one or more LISTEN channels.
 * Notifications are transient; callers must rebuild authoritative state after
 * reconnecting rather than treating the event stream as a durable queue.
 */
export async function subscribePostgresNotifications(pool, {
  channels,
  listener,
  onDisconnect = () => {},
  onReconnect = () => {},
  reconnectDelayMs = 1_000,
  maxReconnectDelayMs = 30_000
}) {
  if (!pool || typeof pool.connect !== "function") {
    throw new TypeError("A node-postgres compatible pool is required.");
  }
  if (!Array.isArray(channels) || channels.length === 0 ||
      channels.some((channel) => typeof channel !== "string" || !/^[a-z_][a-z0-9_]*$/.test(channel)) ||
      new Set(channels).size !== channels.length) {
    throw new TypeError("channels must contain unique safe PostgreSQL channel names.");
  }
  if (typeof listener !== "function" || typeof onDisconnect !== "function" ||
      typeof onReconnect !== "function") {
    throw new TypeError("Notification and lifecycle callbacks must be functions.");
  }
  if (!Number.isSafeInteger(reconnectDelayMs) || reconnectDelayMs < 1 ||
      !Number.isSafeInteger(maxReconnectDelayMs) || maxReconnectDelayMs < reconnectDelayMs) {
    throw new RangeError("Listener reconnect delays must be positive safe integers and maxReconnectDelayMs must be at least reconnectDelayMs.");
  }

  let closed = false;
  let activeClient = null;
  let activeHandlers = null;
  let connectingClient = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let disconnectNotified = false;
  let connectPromise = null;
  const pendingCallbacks = new Set();

  const trackCallback = (callback) => {
    const task = Promise.resolve().then(callback);
    pendingCallbacks.add(task);
    void task.catch(() => {}).finally(() => pendingCallbacks.delete(task));
  };

  const drainCallbacks = async () => {
    while (pendingCallbacks.size > 0) {
      await Promise.allSettled([...pendingCallbacks]);
    }
  };

  const notify = (callback, error) => {
    trackCallback(() => callback(error));
  };

  const detach = (client, handlers) => {
    client.off("notification", handlers.notification);
    client.off("error", handlers.error);
    client.off("end", handlers.end);
  };

  const connect = async (reconnecting) => {
    if (closed) return;
    const client = await pool.connect();
    if (closed) {
      client.release();
      return;
    }
    connectingClient = client;
    let connectionLost = false;
    const handlers = {
      notification: (message) => {
        if (!channels.includes(message.channel)) return;
        let payload;
        try { payload = JSON.parse(message.payload); } catch { return; }
        trackCallback(() => listener(message.channel, payload));
      },
      error: (error) => {
        connectionLost = true;
        handleConnectionLoss(client, handlers, error);
      },
      end: () => {
        connectionLost = true;
        handleConnectionLoss(client, handlers, new Error("PostgreSQL LISTEN connection ended."));
      }
    };
    client.on("notification", handlers.notification);
    client.on("error", handlers.error);
    client.on("end", handlers.end);
    try {
      for (const channel of channels) {
        await client.query(`LISTEN ${channel}`);
        if (connectionLost) throw new Error("PostgreSQL LISTEN connection was lost during setup.");
      }
      if (closed) {
        detach(client, handlers);
        for (const channel of channels) await client.query(`UNLISTEN ${channel}`);
        client.release();
        return;
      }
      activeClient = client;
      activeHandlers = handlers;
      connectingClient = null;
      if (reconnecting) {
        await onReconnect();
        if (closed || activeClient !== client) {
          throw new Error("PostgreSQL LISTEN connection was lost during reconnect reconciliation.");
        }
      }
      reconnectAttempt = 0;
      disconnectNotified = false;
    } catch (error) {
      detach(client, handlers);
      if (activeClient === client) {
        activeClient = null;
        activeHandlers = null;
      }
      if (connectingClient === client) connectingClient = null;
      if (!connectionLost) client.release(error);
      if (reconnecting && !closed) {
        disconnectNotified = true;
        notify(onDisconnect, error);
      }
      throw error;
    }
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    const delay = Math.min(maxReconnectDelayMs, reconnectDelayMs * (2 ** Math.min(reconnectAttempt, 10)));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectPromise = connect(true).catch((error) => {
        if (!closed) {
          if (!disconnectNotified) {
            disconnectNotified = true;
            notify(onDisconnect, error);
          }
          scheduleReconnect();
        }
      }).finally(() => { connectPromise = null; });
    }, delay);
    reconnectTimer.unref?.();
  };

  function handleConnectionLoss(client, handlers, error) {
    if ((activeClient !== client && connectingClient !== client) || closed) return;
    if (activeClient === client) {
      activeClient = null;
      activeHandlers = null;
    }
    if (connectingClient === client) connectingClient = null;
    detach(client, handlers);
    client.release(error);
    if (!disconnectNotified) {
      disconnectNotified = true;
      notify(onDisconnect, error);
    }
    scheduleReconnect();
  }

  try {
    await connect(false);
  } catch (error) {
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    throw error;
  }
  return async () => {
    if (closed) return;
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (connectPromise) await connectPromise.catch(() => {});
    const client = activeClient;
    const handlers = activeHandlers;
    activeClient = null;
    activeHandlers = null;
    if (handlers) detach(client, handlers);
    // EventEmitter notification callbacks are not awaited by node-postgres.
    // Detach first to prevent new work, then join callbacks already admitted
    // before releasing the dedicated listener connection or its shared pool.
    await drainCallbacks();
    if (!client) return;
    try {
      for (const channel of channels) await client.query(`UNLISTEN ${channel}`);
    } finally {
      client.release();
    }
  };
}
