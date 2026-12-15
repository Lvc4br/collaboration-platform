import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { resolveServerUrl } = require("../src/server-url.js");

test("allows the default local development server over HTTP", () => {
  assert.equal(resolveServerUrl("http://127.0.0.1:4317/"), "http://127.0.0.1:4317");
  assert.equal(resolveServerUrl("http://localhost:4317"), "http://localhost:4317");
  assert.equal(resolveServerUrl("http://[::1]:4317"), "http://[::1]:4317");
  assert.equal(resolveServerUrl("http://127.12.34.56:4317"), "http://127.12.34.56:4317");
});

test("requires HTTPS for non-loopback collaboration servers", () => {
  assert.equal(resolveServerUrl("https://collab.example.com:8443"), "https://collab.example.com:8443");
  assert.throws(() => resolveServerUrl("http://collab.example.com:4317"), /must use HTTPS/);
  assert.throws(() => resolveServerUrl("http://192.168.1.20:4317"), /must use HTTPS/);
});

test("rejects URL schemes that cannot protect bearer credentials", () => {
  assert.throws(() => resolveServerUrl("ws://collab.example.com"), /HTTP or HTTPS/);
  assert.throws(() => resolveServerUrl("file:///tmp/server"), /HTTP or HTTPS/);
});

test("rejects embedded credentials and URL components outside the origin", () => {
  assert.throws(() => resolveServerUrl("https://user:pass@collab.example.com"), /embedded credentials/);
  assert.throws(() => resolveServerUrl("https://collab.example.com/api"), /only the origin/);
  assert.throws(() => resolveServerUrl("https://collab.example.com/?token=secret"), /only the origin/);
  assert.throws(() => resolveServerUrl("https://collab.example.com/#fragment"), /only the origin/);
});

test("rejects empty and malformed server URLs", () => {
  assert.throws(() => resolveServerUrl(""), /non-empty URL/);
  assert.throws(() => resolveServerUrl("not a URL"), /valid absolute URL/);
  assert.throws(() => resolveServerUrl(null), /non-empty URL/);
});
