import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const force = process.argv.includes("--force");
const directory = resolve(process.cwd(), "secrets");
const passwordPath = resolve(directory, "postgres_password");
const databaseUrlPath = resolve(directory, "database_url");
const secretPaths = [passwordPath, databaseUrlPath];

async function inspectSecretPath(path) {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      throw new Error(`Refusing to use an unsafe secret path: ${path}`);
    }
    return stat;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

await mkdir(directory, { recursive: true, mode: 0o700 });
const directoryStat = await lstat(directory);
if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
  throw new Error("The secrets path must be a real directory, not a symbolic link.");
}
await chmod(directory, 0o700);

const existingSecrets = await Promise.all(secretPaths.map(inspectSecretPath));
if (!force && existingSecrets.some(Boolean)) {
  throw new Error("Self-hosting secret files already exist. Re-run with --force only if you intend to rotate the database password.");
}

if (force) {
  for (let index = 0; index < secretPaths.length; index += 1) {
    if (existingSecrets[index]) await chmod(secretPaths[index], 0o600);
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
