/**
 * Serializes mutations that must be ordered against document writes for a session.
 * A coordinator instance must be shared by the in-memory session and document repositories.
 */
export class SessionOperationCoordinator {
  #queues = new Map();

  run(sessionId, operation) {
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new TypeError("sessionId must be a non-empty string.");
    }
    if (typeof operation !== "function") {
      throw new TypeError("operation must be a function.");
    }
    const previous = this.#queues.get(sessionId) ?? Promise.resolve();
    const current = previous.then(operation);
    const settled = current.then(() => undefined, () => undefined);
    this.#queues.set(sessionId, settled);
    void settled.then(() => {
      if (this.#queues.get(sessionId) === settled) this.#queues.delete(sessionId);
    });
    return current;
  }
}
