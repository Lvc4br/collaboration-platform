import { randomBytes } from "node:crypto";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const force = process.argv.includes("--force");
const directory = resolve(process.cwd(), "secrets");
const passwordPath = resolve(directory, "postgres_password");
const databaseUrlPath = resolve(directory, "database_url");

async function exists(path) {
  try { await access(path); return true; }
  catch { return false; }
}

await mkdir(directory, { recursive: true, mode: 0o700 });
await chmod(directory, 0o700);
if (!force && (await exists(passwordPath) || await exists(databaseUrlPath))) {
  throw new Error("Self-hosting secret files already exist. Re-run with --force only if you intend to rotate the database password.");
}

if (force) {
  for (const path of [passwordPath, databaseUrlPath]) {
    if (await exists(path)) await chmod(path, 0o600);
  }
}

const password = randomBytes(32).toString("hex");
const databaseUrl = `postgres://collaboration:${password}@database:5432/collaboration`;
await writeFile(passwordPath, password + "\n", { mode: 0o444, flag: force ? "w" : "wx" });
await writeFile(databaseUrlPath, databaseUrl + "\n", { mode: 0o444, flag: force ? "w" : "wx" });
await chmod(passwordPath, 0o444);
await chmod(databaseUrlPath, 0o444);

process.stdout.write("Generated local Docker Compose secrets in ./secrets/.\n");
process.stdout.write("Keep these files private; they are excluded from Git and Docker build contexts.\n");
