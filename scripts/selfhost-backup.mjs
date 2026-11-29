import { createWriteStream } from "node:fs";
import { mkdir, chmod, unlink, open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";

const requested = process.argv[2];
const timestamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
const output = resolve(requested ?? `backups/collaboration-${timestamp}.dump`);

if (process.argv.includes("--help")) {
  process.stdout.write("Usage: npm run selfhost:backup -- [output-file]\nCreates a PostgreSQL custom-format backup without exposing database credentials.\n");
  process.exit(0);
}

await mkdir(dirname(output), { recursive: true, mode: 0o700 });
// Create exclusively before starting the stream. If the path already exists,
// fail without ever deleting or truncating the existing backup.
const handle = await open(output, "wx", 0o600);
const file = createWriteStream(output, { fd: handle.fd, autoClose: true });

const child = spawn("docker", [
  "compose", "exec", "-T", "database",
  "pg_dump", "-Fc", "-U", "collaboration", "collaboration"
], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });

const exitPromise = new Promise((resolveExit, reject) => {
  child.once("error", reject);
  child.once("close", resolveExit);
});

try {
  await Promise.all([pipeline(child.stdout, file), exitPromise]);
  const exitCode = child.exitCode;
  if (exitCode !== 0) throw new Error(`pg_dump exited with status ${exitCode}`);
  await chmod(output, 0o600);
  process.stdout.write(`Backup created: ${output}\nKeep this file private and store a copy off-host.\n`);
} catch (error) {
  file.destroy();
  await unlink(output).catch(() => {});
  if (child.exitCode === null) child.kill();
  throw error;
}
