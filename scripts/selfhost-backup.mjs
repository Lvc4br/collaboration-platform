import { createWriteStream } from "node:fs";
import { mkdir, chmod, unlink } from "node:fs/promises";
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
await chmod(dirname(output), 0o700);
const file = createWriteStream(output, { flags: "wx", mode: 0o600 });

const child = spawn("docker", [
  "compose", "exec", "-T", "database",
  "pg_dump", "-Fc", "-U", "collaboration", "collaboration"
], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });

try {
  await pipeline(child.stdout, file);
  const exitCode = await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", resolveExit);
  });
  if (exitCode !== 0) throw new Error(`pg_dump exited with status ${exitCode}`);
  await chmod(output, 0o600);
  process.stdout.write(`Backup created: ${output}\nKeep this file private and store a copy off-host.\n`);
} catch (error) {
  file.destroy();
  await unlink(output).catch(() => {});
  if (child.exitCode === null) child.kill();
  throw error;
}
