import { access, readFile } from "node:fs/promises";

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

for (const name of ["protocol", "capabilities", "sessions", "persistence"]) {
  const pkg = JSON.parse(await readFile(new URL(`../packages/${name}/package.json`, import.meta.url), "utf8"));
  if (!pkg.name.startsWith("@collaboration-platform/")) throw new Error(`Invalid package namespace: ${pkg.name}`);
}

const serverPackage = JSON.parse(await readFile(new URL("../apps/server/package.json", import.meta.url), "utf8"));
if (serverPackage.name !== "@collaboration-platform/server") throw new Error("Server workspace metadata is invalid");

console.log(`Foundation validation passed (${required.length} required files and 5 core package/server workspaces; VS Code extension is validated separately).`);
