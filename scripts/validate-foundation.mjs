import { access, readFile } from "node:fs/promises";
import { MESSAGE_TYPES } from "../packages/protocol/src/index.js";

const required = [
  "README.md", "LICENSE", "NOTICE", "CONTRIBUTING.md", "SECURITY.md",
  "Dockerfile", "compose.yaml", "compose.proxy.yaml", "Caddyfile", ".dockerignore", ".env.example",
  "docs/deployment/self-hosted-docker.md",
  "scripts/selfhost-backup.mjs", "scripts/selfhost-restore.mjs", "scripts/selfhost-backup-prune.mjs",
  "docs/architecture/overview.md", "docs/roadmap/README.md",
  "packages/protocol/src/index.js", "packages/protocol/src/index.d.ts",
  "packages/capabilities/src/index.js",
  "packages/sessions/src/index.js", "packages/sessions/src/index.d.ts",
  "packages/persistence/src/index.js",
  "packages/persistence/src/postgres-session-repository.js",
  "packages/persistence/src/document-repository.js",
  "packages/persistence/migrations/001_initial.sql",
  "packages/persistence/migrations/002_document_journal.sql",
  "packages/persistence/migrations/003_document_snapshots.sql",
  "packages/persistence/src/migrate.js",
  "apps/server/src/index.js", "apps/server/src/main.js"
];

for (const file of required) await access(new URL(`../${file}`, import.meta.url));

const root = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
if (root.license !== "Apache-2.0") throw new Error("Expected Apache-2.0 license");
if (!root.workspaces?.includes("packages/*")) throw new Error("npm workspaces are not configured");

const [dockerfile, compose, ciWorkflow, serverSource, runtimeSource] = await Promise.all([
  readFile(new URL("../Dockerfile", import.meta.url), "utf8"),
  readFile(new URL("../compose.yaml", import.meta.url), "utf8"),
  readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
  readFile(new URL("../apps/server/src/index.js", import.meta.url), "utf8"),
  readFile(new URL("../apps/server/src/runtime.js", import.meta.url), "utf8")
]);
for (const [name, source] of [["Dockerfile", dockerfile], ["Compose", compose]]) {
  if (!source.includes("127.0.0.1:4317/ready")) {
    throw new Error(`${name} health check must use the dependency readiness endpoint`);
  }
}
if (!serverSource.includes('path === "/ready"') ||
    !serverSource.includes('path === "/live"') ||
    !serverSource.includes('path === "/health"') ||
    !serverSource.includes("await onReadinessCheck()") ||
    !serverSource.includes("READINESS_CHECK_TIMEOUT_MS = 2500") ||
    !serverSource.includes("Promise.race([")) {
  throw new Error("Server liveness and readiness routes are incomplete");
}
if (!runtimeSource.includes("onReadinessCheck: async () =>") ||
    !runtimeSource.includes('pool.query({ text: "SELECT 1", query_timeout: 2000 })')) {
  throw new Error("PostgreSQL readiness must be wired to a bounded dependency probe");
}
if (!ciWorkflow.includes("127.0.0.1:4317/ready") ||
    !ciWorkflow.includes("127.0.0.1:4317/live") ||
    !ciWorkflow.includes("docker compose stop database") ||
    !ciWorkflow.includes("docker compose start database") ||
    ciWorkflow.includes("127.0.0.1:4317/health")) {
  throw new Error("CI must validate readiness, liveness, and PostgreSQL outage recovery");
}

const realtimeTests = await readFile(new URL("../apps/server/test/realtime.test.mjs", import.meta.url), "utf8");
const realtimeQueueTypes = [...realtimeTests.matchAll(/\.next\("([^"]+)"\)/g)].map((match) => match[1]);
const serverMessageTypes = new Set([...MESSAGE_TYPES, "session.snapshot"]);
const invalidRealtimeQueueTypes = [...new Set(realtimeQueueTypes.filter((type) => !serverMessageTypes.has(type)))];
if (invalidRealtimeQueueTypes.length) {
  throw new Error(`Realtime test message queue uses unknown protocol types: ${invalidRealtimeQueueTypes.join(", ")}`);
}

for (const name of ["protocol", "capabilities", "sessions", "persistence"]) {
  const pkg = JSON.parse(await readFile(new URL(`../packages/${name}/package.json`, import.meta.url), "utf8"));
  if (!pkg.name.startsWith("@collaboration-platform/")) throw new Error(`Invalid package namespace: ${pkg.name}`);
}

const serverPackage = JSON.parse(await readFile(new URL("../apps/server/package.json", import.meta.url), "utf8"));
if (serverPackage.name !== "@collaboration-platform/server") throw new Error("Server workspace metadata is invalid");


const extensionRoot = new URL("../apps/vscode-extension/", import.meta.url);
const extensionPackage = JSON.parse(await readFile(new URL("package.json", extensionRoot), "utf8"));
if (extensionPackage.publisher !== "lvc4br") throw new Error("VS Code extension publisher metadata is missing or unexpected");
if (!/^\d+\.\d+\.\d+$/.test(extensionPackage.version)) throw new Error("VS Code extension version must be a valid semver version");
if (!extensionPackage.engines?.vscode) throw new Error("VS Code extension engine compatibility is not declared");
if (extensionPackage.main !== "./src/extension.js") throw new Error("VS Code extension entry point is unexpected");
if (extensionPackage.icon !== "resources/icon.png") throw new Error("VS Code extension Marketplace icon is missing or unexpected");
if (!extensionPackage.scripts?.["package:vsix"]) throw new Error("VSIX packaging script is missing");
for (const dependency of ["ws", "yjs"]) {
  const version = extensionPackage.dependencies?.[dependency];
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`VS Code extension runtime dependency ${dependency} must be pinned to an exact version`);
  }
}
for (const file of [
  "src/extension.js",
  "src/document-sync.js",
  "src/document-recovery-store.js",
  "resources/collaboration.svg",
  "resources/icon.png",
  "agent/agent.mjs",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "package.nls.json",
  "package.nls.pt-br.json",
  ".vscodeignore"
]) await access(new URL(file, extensionRoot));

const baseLocalization = JSON.parse(await readFile(new URL("package.nls.json", extensionRoot), "utf8"));
const ptBrLocalization = JSON.parse(await readFile(new URL("package.nls.pt-br.json", extensionRoot), "utf8"));
const missingPtBrKeys = Object.keys(baseLocalization).filter((key) => !(key in ptBrLocalization));
const extraPtBrKeys = Object.keys(ptBrLocalization).filter((key) => !(key in baseLocalization));
if (missingPtBrKeys.length || extraPtBrKeys.length) {
  throw new Error(`VS Code localization catalogs differ (missing pt-BR: ${missingPtBrKeys.join(", ") || "none"}; extra pt-BR: ${extraPtBrKeys.join(", ") || "none"})`);
}

console.log(`Foundation validation passed (${required.length} required files, 5 core package/server workspaces, and VS Code extension package/localization metadata).`);
