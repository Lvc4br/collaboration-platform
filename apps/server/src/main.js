import { createRuntimeServer } from "./runtime.js";
import { createShutdownCoordinator } from "./shutdown.js";

const rawPort = process.env.PORT ?? "4317";
const port = Number(rawPort);
if (!/^[0-9]+$/.test(rawPort) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

const host = process.env.HOST ??
  (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");

let runtime;
let startupPromise;

async function start() {
  runtime = await createRuntimeServer();
  await new Promise((resolve, reject) => {
    runtime.server.once("error", reject);
    runtime.server.listen(port, host, () => {
      runtime.server.off("error", reject);
      resolve();
    });
  });
  process.stdout.write("Collaboration Platform server listening on http://" + host +
    ":" + port + " (storage: " + runtime.storageMode + ")" + String.fromCharCode(10));
}

const shutdown = createShutdownCoordinator({
  waitForStartup: () => startupPromise ?? Promise.resolve(),
  close: () => runtime?.close(),
  log: (signal) => process.stdout.write("Received " + signal + "; shutting down.\n")
});

function handleSignal(signal) {
  void shutdown(signal).then(
    () => process.exit(0),
    (error) => {
      process.stderr.write("Server shutdown failed: " + error.message + String.fromCharCode(10));
      process.exit(1);
    }
  );
}

process.once("SIGINT", () => handleSignal("SIGINT"));
process.once("SIGTERM", () => handleSignal("SIGTERM"));

startupPromise = start();
startupPromise.catch(async (error) => {
  process.stderr.write("Server startup failed: " + error.message + String.fromCharCode(10));
  await runtime?.close().catch(() => {});
  process.exitCode = 1;
});
