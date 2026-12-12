import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const extensionSource = await readFile(new URL("../src/extension.js", import.meta.url), "utf8");
const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

test("extension manifest contributes an Activity Bar container", () => {
  assert.equal(manifest.contributes.viewsContainers.activitybar[0].id, "collaborationPlatform");
});
test("extension manifest declares sessions and participants views", () => {
  const views = manifest.contributes.views.collaborationPlatform.map(view => view.id);
  assert.deepEqual(views, ["collaborationPlatform.sessions", "collaborationPlatform.participants"]);
});
test("extension commands and configuration are declared", () => {
  const commands = manifest.contributes.commands.map(command => command.command);
  assert.ok(commands.includes("collaborationPlatform.startSession"));
  assert.ok(commands.includes("collaborationPlatform.joinSession"));
  assert.ok(commands.includes("collaborationPlatform.leaveSession"));
  assert.ok(manifest.contributes.configuration.properties["collaborationPlatform.serverUrl"]);
});
test("owner invitation management commands are contributed and activated", () => {
  const commands = manifest.contributes.commands.map(command => command.command);
  assert.ok(commands.includes("collaborationPlatform.copyInvitation"));
  assert.ok(commands.includes("collaborationPlatform.revokeInvitation"));
  assert.ok(manifest.activationEvents.includes("onCommand:collaborationPlatform.copyInvitation"));
  assert.ok(manifest.activationEvents.includes("onCommand:collaborationPlatform.revokeInvitation"));
});

test("extension stores rotating access and refresh credentials in SecretStorage", () => {
  assert.match(extensionSource, /context\.secrets\.store\(CREDENTIALS_KEY/);
  assert.match(extensionSource, /context\.secrets\.get\(CREDENTIALS_KEY/);
  assert.match(extensionSource, /operationId: current\.operationId/);
  assert.match(extensionSource, /api\("\/v1\/credentials\/refresh"/);
  assert.match(extensionSource, /realtime\.updateToken\(credentials\.accessToken\)/);
  assert.match(extensionSource, /scheduleCredentialRefresh\(session\)/);
  assert.match(extensionSource, /stopRealtime\(\{ preserveDocumentSync: true \}\)/);
});

test("workspace sharing commands are explicitly available", () => {
  const commands = manifest.contributes.commands.map(command => command.command);
  assert.ok(commands.includes("collaborationPlatform.enableWorkspaceSync"));
  assert.ok(commands.includes("collaborationPlatform.disableWorkspaceSync"));
});

test("shared terminal request command is contributed and activated", () => {
  const commands = manifest.contributes.commands.map(command => command.command);
  assert.ok(commands.includes("collaborationPlatform.requestTerminal"));
  assert.ok(manifest.activationEvents.includes("onCommand:collaborationPlatform.requestTerminal"));
});

test("VSIX packaging includes the isolated local terminal agent directory", async () => {
  const packaging = await readFile(new URL("../../../scripts/package-vsix.mjs", import.meta.url), "utf8");
  assert.match(packaging, /\["src", "resources", "agent"\]/);
});

test("VSIX packaging includes both localization catalogs", async () => {
  const packaging = await readFile(new URL("../../../scripts/package-vsix.mjs", import.meta.url), "utf8");
  assert.match(packaging, /"package\.nls\.json"/);
  assert.match(packaging, /"package\.nls\.pt-br\.json"/);
  const english = JSON.parse(await readFile(new URL("../package.nls.json", import.meta.url), "utf8"));
  const portuguese = JSON.parse(await readFile(new URL("../package.nls.pt-br.json", import.meta.url), "utf8"));
  const localizedKeys = [...new Set([...Object.keys(english), ...Object.keys(portuguese)])];
  for (const key of localizedKeys) {
    assert.ok(Object.hasOwn(english, key), `English localization is missing "${key}".`);
    assert.ok(Object.hasOwn(portuguese, key), `Brazilian Portuguese localization is missing "${key}".`);
  }
  for (const value of Object.values(manifest)) {
    if (typeof value === "string" && value.startsWith("%") && value.endsWith("%")) {
      assert.ok(Object.hasOwn(english, value.slice(1, -1)), `English localization is missing manifest key ${value}.`);
      assert.ok(Object.hasOwn(portuguese, value.slice(1, -1)), `Brazilian Portuguese localization is missing manifest key ${value}.`);
    }
  }
});

test("shared terminal emergency stop command is contributed and activated", () => {
  const commands = manifest.contributes.commands.map(command => command.command);
  assert.ok(commands.includes("collaborationPlatform.emergencyStopSharedTerminal"));
  assert.ok(manifest.activationEvents.includes("onCommand:collaborationPlatform.emergencyStopSharedTerminal"));
});
