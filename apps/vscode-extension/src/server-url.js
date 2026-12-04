const { isIP } = require("node:net");

function isLoopback(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost") return true;
  if (host === "::1") return true;
  if (isIP(host) === 4) return Number(host.split(".")[0]) === 127;
  return false;
}

function resolveServerUrl(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError("Collaboration server URL must be a non-empty URL.");
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("Collaboration server URL must be a valid absolute URL.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("Collaboration server URL must use HTTP or HTTPS.");
  }
  if (url.username || url.password) {
    throw new TypeError("Collaboration server URL must not contain embedded credentials.");
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new TypeError("Collaboration server URL must contain only the origin (scheme, host, and optional port).");
  }
  if (url.protocol === "http:" && !isLoopback(url.hostname)) {
    throw new TypeError("Remote collaboration servers must use HTTPS. Plain HTTP is allowed only for loopback development.");
  }

  return url.origin;
}

module.exports = { resolveServerUrl };
