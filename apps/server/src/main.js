import { createRuntimeServer } from "./runtime.js";

const port = Number.parseInt(process.env.PORT ?? "4317", 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

const host = process.env.HOST ??
  (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");

let runtime;
let startupPromise;
let shutdownPromise;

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

function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  process.stdout.write("Received " + signal + "; shutting down.\\n");
  shutdownPromise = (async () => {
    // A signal can arrive while PostgreSQL migrations or realtime startup are
    // still in progress. Wait for startup to settle before closing its resources.
    await startupPromise?.catch(() => {});
    await runtime?.close();
  })();
  return shutdownPromise;
}

process.once("SIGINT", () => void shutdown("SIGINT").then(() => process.exit(0)));
process.once("SIGTERM", () => void shutdown("SIGTERM").then(() => process.exit(0)));

startupPromise = start();
startupPromise.catch(async (error) => {
  process.stderr.write("Server startup failed: " + error.message + String.fromCharCode(10));
  await runtime?.close().catch(() => {});
  process.exitCode = 1;
});
