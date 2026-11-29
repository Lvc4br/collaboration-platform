import { createReadStream } from "node:fs";
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";

if (process.argv.includes("--help")) {
  process.stdout.write("Usage: npm run selfhost:restore -- <backup-file> --confirm-replace --server-stopped\nRestores a custom-format PostgreSQL backup and replaces objects in the collaboration database.\n");
  process.exit(0);
}

const backupPath = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
if (!backupPath) throw new Error("A backup file path is required.");
if (!process.argv.includes("--confirm-replace")) {
  throw new Error("Restore is destructive. Pass --confirm-replace after verifying the target database and backup.");
}
if (!process.argv.includes("--server-stopped")) {
  throw new Error("Stop the collaboration server first, then pass --server-stopped to acknowledge that no application writes are occurring.");
}

const input = resolve(backupPath);
await access(input);

const child = spawn("docker", [
  "compose", "exec", "-T", "database",
  "pg_restore", "--clean", "--if-exists", "--no-owner",
  "--exit-on-error", "--single-transaction",
  "-U", "collaboration", "-d", "collaboration"
], { stdio: ["pipe", "inherit", "inherit"], windowsHide: true });

const exitPromise = new Promise((resolveExit, reject) => {
  child.once("error", reject);
  child.once("close", resolveExit);
});

try {
  await Promise.all([pipeline(createReadStream(input), child.stdin), exitPromise]);
  const exitCode = child.exitCode;
  if (exitCode !== 0) throw new Error(`pg_restore exited with status ${exitCode}`);
  process.stdout.write("Database restore completed. Start the server and verify /health and application data.\n");
} catch (error) {
  if (child.exitCode === null) child.kill();
  throw error;
}
