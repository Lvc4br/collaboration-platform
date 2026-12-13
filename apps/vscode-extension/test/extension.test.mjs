import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const extensionSource = await readFile(new URL("../src/extension.js", import.meta.url), "utf8");
const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

function collectLocalizationKeys(value, keys = []) {
  if (typeof value === "string" && value.startsWith("%") && value.endsWith("%")) {
    keys.push(value.slice(1, -1));
  } else if (Array.isArray(value)) {
    for (const item of value) collectLocalizationKeys(item, keys);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectLocalizationKeys(item, keys);
  }
  return keys;
}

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

test("VSIX packaging includes both localization catalogs and all manifest keys", async () => {
  const packaging = await readFile(new URL("../../../scripts/package-vsix.mjs", import.meta.url), "utf8");
  assert.match(packaging, /"package\.nls\.json"/);
  assert.match(packaging, /"package\.nls\.pt-br\.json"/);
  const english = JSON.parse(await readFile(new URL("../package.nls.json", import.meta.url), "utf8"));
  const portuguese = JSON.parse(await readFile(new URL("../package.nls.pt-br.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(portuguese).sort(), Object.keys(english).sort());
  for (const key of collectLocalizationKeys(manifest)) {
    assert.ok(Object.hasOwn(english, key), `English localization is missing manifest key "${key}".`);
    assert.ok(Object.hasOwn(portuguese, key), `Brazilian Portuguese localization is missing manifest key "${key}".`);
  }
});

test("shared terminal emergency stop command is contributed and activated", () => {
  const commands = manifest.contributes.commands.map(command => command.command);
  assert.ok(commands.includes("collaborationPlatform.emergencyStopSharedTerminal"));
  assert.ok(manifest.activationEvents.includes("onCommand:collaborationPlatform.emergencyStopSharedTerminal"));
});


test("leaving a session flushes local recovery persistence before revoking access", () => {
  assert.match(extensionSource, /await documentSync\?\.flushRecovery\(\);[\s\S]*?method: "DELETE"/);
});

test("document sync exposes an awaited recovery persistence barrier", async () => {
  const syncSource = await readFile(new URL("../src/document-sync.js", import.meta.url), "utf8");
  assert.match(syncSource, /async flushRecovery\(\)/);
  assert.match(syncSource, /await entry\.recoveryReady/);
  assert.match(syncSource, /await entry\.persistenceQueue/);
  assert.match(syncSource, /if \(entry\.persistenceError\) throw entry\.persistenceError/);
});


test("server-confirmed leave with a failed local flush retains an offline recovery session", () => {
  assert.match(extensionSource, /LEAVE_RECOVERY_KEY = "collaborationPlatform\.leaveRecoveryPending"/);
  assert.match(extensionSource, /stopRealtime\(\{ preserveDocumentSync: true \}\)/);
  assert.match(extensionSource, /if \(session && pendingLeave\?\.sessionId === session\.sessionId\)/);
  assert.match(extensionSource, /const recoveryOnly = pendingLeave\?\.sessionId === session\?\.sessionId/);
  assert.match(extensionSource, /Local recovery is saved and session cleanup is complete/);
});

test("session view identifies server-ended sessions with pending local recovery", () => {
  assert.match(extensionSource, /Server session ended · local recovery pending/);
  assert.match(extensionSource, /Keep this VS Code window open until pending edits are saved/);
});


test("local recovery export command is contributed and activated", () => {
  const commands = manifest.contributes.commands.map(command => command.command);
  assert.ok(commands.includes("collaborationPlatform.exportRecovery"));
  assert.ok(manifest.activationEvents.includes("onCommand:collaborationPlatform.exportRecovery"));
  assert.match(extensionSource, /recoveryStore\.exportAll\(\)/);
  const exportCommand = extensionSource.indexOf('vscode.commands.registerCommand("collaborationPlatform.exportRecovery"');
  const exportBarrier = extensionSource.indexOf("await documentSync?.flushRecovery();", exportCommand);
  const exportRead = extensionSource.indexOf("recoveryStore.exportAll()", exportCommand);
  assert.ok(exportBarrier > exportCommand && exportRead > exportBarrier, "export must flush the latest local journal before reading it");
  assert.match(extensionSource, /showSaveDialog/);
  assert.match(extensionSource, /Recovery exports contain unsent document contents/);
});


test("leave recovery always stops realtime if the persistent recovery marker write fails", () => {
  const markerUpdate = extensionSource.indexOf("await context.globalState.update(LEAVE_RECOVERY_KEY");
  const markerFailure = extensionSource.indexOf("markerError = storageError", markerUpdate);
  const finallyBlock = extensionSource.indexOf("} finally {", markerFailure);
  const stopPreservingJournal = extensionSource.indexOf("stopRealtime({ preserveDocumentSync: true })", finallyBlock);
  assert.ok(markerUpdate >= 0);
  assert.ok(markerFailure > markerUpdate);
  assert.ok(finallyBlock > markerFailure);
  assert.ok(stopPreservingJournal > finallyBlock);
  assert.match(extensionSource, /automatic offline recovery after restart cannot be guaranteed/);
});


test("local recovery import command is contributed and restricted to the current session", () => {
  const commands = manifest.contributes.commands.map(command => command.command);
  assert.ok(commands.includes("collaborationPlatform.importRecovery"));
  assert.ok(manifest.activationEvents.includes("onCommand:collaborationPlatform.importRecovery"));
  assert.match(extensionSource, /recoveryStore\.importJournal\(archive, session\.sessionId, selected\.label\)/);
  assert.match(extensionSource, /pendingLeave\?\.sessionId === session\.sessionId/);
  assert.match(extensionSource, /This session has already ended/);
  assert.match(extensionSource, /Existing local recovery data will never be overwritten/);
  assert.match(extensionSource, /workbench\.action\.reloadWindow/);
});


test("recovery import checks archive size before parsing file contents", () => {
  const statCheck = extensionSource.indexOf("archiveStat.size > 90 * 1024 * 1024");
  const readArchive = extensionSource.indexOf("vscode.workspace.fs.readFile(files[0])");
  assert.ok(statCheck >= 0);
  assert.ok(readArchive > statCheck);
});


test("disabling workspace sharing waits for local recovery persistence before stopping document sync", () => {
  const commandStart = extensionSource.indexOf('"collaborationPlatform.disableWorkspaceSync"');
  const barrier = extensionSource.indexOf("await documentSync?.flushRecovery();", commandStart);
  const stop = extensionSource.indexOf("documentSync.stop()", commandStart);
  const consentUpdate = extensionSource.indexOf("WORKSPACE_SYNC_CONSENT_KEY", stop);
  assert.ok(commandStart >= 0);
  assert.ok(barrier > commandStart);
  assert.ok(stop > barrier, "document sync must not stop before recovery persistence completes");
  assert.ok(consentUpdate > stop);
  assert.match(extensionSource, /Could not save local recovery before disabling workspace sharing/);
});


test("extension deactivation awaits the local recovery barrier before realtime teardown", () => {
  assert.match(extensionSource, /let deactivateExtension = async \(\) => \{\};/);
  assert.match(extensionSource, /function deactivate\(\) \{\s*return deactivateExtension\(\);\s*\}/);
  const handler = extensionSource.indexOf("deactivateExtension = async () =>");
  const barrier = extensionSource.indexOf("await documentSync?.flushRecovery();", handler);
  const teardown = extensionSource.indexOf("stopRealtime({ preserveDocumentSync: Boolean(persistenceError) })", handler);
  const startup = extensionSource.indexOf("void (async () => {", handler);
  assert.ok(handler >= 0);
  assert.ok(barrier > handler);
  assert.ok(teardown > barrier);
  assert.ok(startup > teardown, "shutdown handler must be installed before asynchronous startup");
  assert.match(extensionSource, /Extension is shutting down with local recovery persistence still pending/);
});


test("document ACKs are owned by the socket that sent the operation", () => {
  assert.match(extensionSource, /if \(this\.socket !== socket\) return;/);
  assert.match(extensionSource, /this\.pendingDocumentAcks\.set\(operationId, pending\)/);
  assert.match(extensionSource, /const pending = \{ resolve, timer: null, socket \}/);
  assert.match(extensionSource, /if \(pending\?\.socket === socket\)/);
  assert.match(extensionSource, /if \(pending\.socket !== socket\) continue/);
});

test("late send callbacks and timeouts cannot delete a replacement ACK entry", () => {
  assert.match(extensionSource, /this\.pendingDocumentAcks\.get\(operationId\) !== pending/);
  assert.match(extensionSource, /const settleAsNotSent = \(\) =>/);
  assert.match(extensionSource, /Promise\.resolve\(send\(\)\)\.then\(\(sent\) => \{\s*if \(!sent\) settleAsNotSent\(\);\s*\}\)\.catch\(settleAsNotSent\)/);
});


test("VSIX packaging pins the VS Code extension manager CLI", async () => {
  const packaging = await readFile(new URL("../../../scripts/package-vsix.mjs", import.meta.url), "utf8");
  assert.match(packaging, /"@vscode\/vsce@4\.1\.1"/);
  assert.doesNotMatch(packaging, /"@vscode\/vsce"/);
});


test("correlated update and transfer protocol errors settle only the matching socket ACK", () => {
  assert.ok(extensionSource.includes("const operationId = event.payload?.transferId ?? event.payload?.operationId;"));
  assert.ok(extensionSource.includes("const pending = typeof operationId === \"string\" ? this.pendingDocumentAcks.get(operationId) : null;"));
  assert.ok(extensionSource.includes("if (pending?.socket === socket)"));
  assert.ok(extensionSource.includes("this.pendingDocumentAcks.delete(operationId);"));
  assert.ok(extensionSource.includes("pending.resolve(false);"));
});


test("role and connection changes update the document sync manager", () => {
  assert.match(extensionSource, /documentSync\?\.setSession\(updatedSession\)/);
  assert.match(extensionSource, /documentSync\?\.setSession\(session\)/);
  assert.doesNotMatch(extensionSource, /documentSync\.session = (?:updatedSession|session)/);
  assert.match(extensionSource, /if \(state !== "connected"\) documentSync\?\.setConnectionAvailable\(false\)/);
  assert.match(extensionSource, /if \(state === "connected"\) \{\s*documentSync\?\.setConnectionAvailable\(true\);\s*documentSync\?\.openAll\(\);/);
  assert.match(extensionSource, /documentSync\?\.setSession\(updatedSession\)/);
  assert.doesNotMatch(extensionSource, /documentSync\.session = updatedSession/);
  assert.match(extensionSource, /if \(preserveDocumentSync\) documentSync\?\.setConnectionAvailable\(false\)/);
});


test("leaving a session checks unacknowledged operations and offers recovery export", async () => {
  assert.match(extensionSource, /flushPendingAndVerify\(\)/);
  assert.match(extensionSource, /countSessionRecoveryOperations\(session\.sessionId\)/);
  assert.match(extensionSource, /return recoveryStore\.countOperations\(sessionId\)/);
  assert.match(extensionSource, /collaborationPlatform\.exportRecovery/);
  assert.match(extensionSource, /remainingOperations > 0/);
  const english = JSON.parse(await readFile(new URL("../package.nls.json", import.meta.url), "utf8"));
  const portuguese = JSON.parse(await readFile(new URL("../package.nls.pt-br.json", import.meta.url), "utf8"));
  for (const key of [
    "Finish Cleanup", "Leave Anyway",
    "The server session has ended. {0} unacknowledged operations remain in local recovery and cannot be sent to this session. Export them before finishing cleanup; the journal will remain on this device.",
    "Session cleanup is complete. {0} unacknowledged operations remain in local recovery; use Export Recovery to preserve an external copy.",
    "{0} document operations have not been acknowledged by the server. Reconnect/reopen documents and wait for synchronization, or export the local recovery journal before leaving. Leaving anyway keeps the journal on this device but the edits will not be sent to the ended session.",
    "{0} operations were edited while leaving and remain unacknowledged in local recovery.",
    "Exported recovery journals, but the latest edits may be missing because local persistence failed: {0}"
  ]) {
    assert.ok(Object.hasOwn(english, key), `English localization is missing ${key}.`);
    assert.ok(Object.hasOwn(portuguese, key), `Brazilian Portuguese localization is missing ${key}.`);
  }
});


test("VS Code extension runtime dependencies use exact versions", () => {
  assert.equal(manifest.dependencies.ws, "8.18.3");
  assert.equal(manifest.dependencies.yjs, "13.6.27");
  for (const version of Object.values(manifest.dependencies)) {
    assert.doesNotMatch(version, /^[~^*]/, "runtime dependency ranges must not float");
  }
});

test("VSIX packaging cannot leave a stale artifact after a failed build", async () => {
  const packaging = await readFile(new URL("../../../scripts/package-vsix.mjs", import.meta.url), "utf8");
  assert.match(packaging, /await rm\(outputPath, \{ force: true \}\)/);
  assert.match(packaging, /const packageInfo = await stat\(outputPath\)/);
  assert.match(packaging, /!packageInfo\.isFile\(\) \|\| packageInfo\.size === 0/);
});

test("extension manifest declares an existing 128 by 128 PNG package icon", async () => {
  assert.equal(manifest.icon, "resources/icon.png");
  const icon = await readFile(new URL("../resources/icon.png", import.meta.url));
  assert.equal(icon.readUInt32BE(16), 128);
  assert.equal(icon.readUInt32BE(20), 128);
  assert.deepEqual([...icon.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
});

test("VSIX packaging includes changelog and repository NOTICE", async () => {
  const packaging = await readFile(new URL("../../../scripts/package-vsix.mjs", import.meta.url), "utf8");
  assert.match(packaging, /"CHANGELOG\.md"/);
  assert.match(packaging, /join\(repositoryRoot, "NOTICE"\)/);
});
