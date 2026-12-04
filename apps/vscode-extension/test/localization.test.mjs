import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const readJson = async (path) => JSON.parse(await readFile(new URL(path, root), "utf8"));
const manifest = await readJson("package.json");
const defaultStrings = await readJson("package.nls.json");
const portugueseStrings = await readJson("package.nls.pt-br.json");
const runtimePortuguese = await readJson("l10n/bundle.l10n.pt-br.json");

test("every localized extension manifest token has default and pt-BR values", () => {
  const serialized = JSON.stringify(manifest);
  const tokens = [...serialized.matchAll(/%([A-Za-z0-9]+)%/g)].map((match) => match[1]);
  assert.ok(tokens.length > 0);
  for (const token of tokens) {
    assert.equal(typeof defaultStrings[token], "string", `Missing default string: ${token}`);
    assert.equal(typeof portugueseStrings[token], "string", `Missing pt-BR string: ${token}`);
  }
});

test("runtime session and participant labels have Brazilian Portuguese translations", () => {
  for (const key of [
    "No active session", "Connection: {0}", "Your role: {0}", "Participants: {0}",
    "No online participants", "Owner", "Editor", "Viewer", "Focused", "Idle", "Active",
    "1 connection", "{0} connections"
  ]) {
    assert.equal(typeof runtimePortuguese[key], "string", `Missing runtime translation: ${key}`);
  }
});
