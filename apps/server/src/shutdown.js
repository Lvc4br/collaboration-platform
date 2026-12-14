/**
 * Create an idempotent shutdown coordinator.
 * All signals share one promise so a second signal cannot bypass in-flight cleanup.
 */
export function createShutdownCoordinator({ waitForStartup, close, log = () => {} }) {
  if (typeof waitForStartup !== "function" || typeof close !== "function" ||
      typeof log !== "function") {
    throw new TypeError("waitForStartup, close, and log must be functions.");
  }
  let shutdownPromise;
  return (signal) => {
    if (shutdownPromise) return shutdownPromise;
    log(signal);
    shutdownPromise = (async () => {
      await Promise.resolve().then(waitForStartup).catch(() => {});
      await close();
    })();
    return shutdownPromise;
  };
}
