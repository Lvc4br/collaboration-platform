import { createRuntimeServer } from "../apps/server/src/runtime.js";

// Vercel Functions owns the listener lifecycle. Keep this module-level server
// alive for all requests and WebSocket upgrades handled by one Function instance.
const runtime = await createRuntimeServer({
  env: {
    ...process.env,
    NODE_ENV: "production",
    COLLABORATION_STORAGE: "postgres",
    COLLABORATION_TERMINAL_ENABLED: "false",
    DATABASE_POOL_MAX: process.env.DATABASE_POOL_MAX ?? "3"
  }
});

const server = runtime.server;

function restoreApplicationPath(request) {
  const rawUrl = request.url ?? "/";
  try {
    const url = new URL(rawUrl, "http://127.0.0.1");
    if (url.pathname === "/api") {
      url.pathname = "/";
    } else if (url.pathname.startsWith("/api/")) {
      url.pathname = url.pathname.slice(4);
    }
    request.url = url.pathname + url.search;
  } catch {
    // Let the underlying HTTP/upgrade handler reject malformed URLs.
  }
}

// vercel.json routes the public application paths through api/[...path].js.
// Strip only the internal /api function prefix; preserve the public route and
// query string expected by the existing HTTP and WebSocket handlers.
server.prependListener("request", restoreApplicationPath);
server.prependListener("upgrade", restoreApplicationPath);

export default server;
