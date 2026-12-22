"use strict";

class DocumentAckTracker {
  constructor({ timeoutMs = 15_000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError("timeoutMs must be a positive finite number");
    }
    this.timeoutMs = timeoutMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.pending = new Map();
  }

  wait(operationId, socket, send) {
    if (typeof operationId !== "string" || operationId.length === 0 || !socket || typeof send !== "function") {
      return Promise.resolve(false);
    }
    if (this.pending.has(operationId)) return Promise.resolve(false);

    return new Promise((resolve) => {
      const pending = { resolve, timer: null, socket };
      const settle = (result) => {
        if (this.pending.get(operationId) !== pending) return false;
        this.clearTimer(pending.timer);
        this.pending.delete(operationId);
        pending.resolve(result);
        return true;
      };

      pending.timer = this.setTimer(() => settle(false), this.timeoutMs);
      this.pending.set(operationId, pending);

      Promise.resolve().then(send).then((sent) => {
        if (!sent) settle(false);
      }).catch(() => settle(false));
    });
  }

  settle(operationId, socket, result) {
    const pending = this.pending.get(operationId);
    if (!pending || pending.socket !== socket) return false;
    this.clearTimer(pending.timer);
    this.pending.delete(operationId);
    pending.resolve(Boolean(result));
    return true;
  }

  settleSocket(socket, result = false) {
    let settled = 0;
    for (const [operationId, pending] of this.pending) {
      if (pending.socket !== socket) continue;
      this.clearTimer(pending.timer);
      this.pending.delete(operationId);
      pending.resolve(Boolean(result));
      settled += 1;
    }
    return settled;
  }

  clear() {
    for (const [operationId, pending] of this.pending) {
      this.clearTimer(pending.timer);
      this.pending.delete(operationId);
      pending.resolve(false);
    }
  }
}

module.exports = { DocumentAckTracker };
