import { randomBytes } from "node:crypto";
import { chmod, link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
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

async function prepareSecret(content) {
  const temporaryPath = resolve(
    directory,
    `.secret-${randomBytes(16).toString("hex")}.tmp`
  );
  let handle;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.chmod(0o444);
    await handle.close();
    handle = null;
    return temporaryPath;
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function installSecret(temporaryPath, destinationPath) {
  try {
    if (force) {
      // rename replaces the directory entry itself; it never follows a swapped symlink.
      await rename(temporaryPath, destinationPath);
    } else {
      // link is an atomic no-overwrite install, even if another process races us.
      await link(temporaryPath, destinationPath);
      await unlink(temporaryPath);
    }
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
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

const password = randomBytes(32).toString("hex");
const databaseUrl = `postgres://collaboration:${password}@database:5432/collaboration`;
const temporaryPaths = [];
try {
  temporaryPaths.push(await prepareSecret(password + "\n"));
  temporaryPaths.push(await prepareSecret(databaseUrl + "\n"));
  await installSecret(temporaryPaths[0], passwordPath);
  temporaryPaths.shift();
  await installSecret(temporaryPaths[0], databaseUrlPath);
  temporaryPaths.shift();
} finally {
  await Promise.all(temporaryPaths.map((path) => unlink(path).catch(() => {})));
}

process.stdout.write("Generated local Docker Compose secrets in ./secrets/.\n");
process.stdout.write("Keep these files private; they are excluded from Git and Docker build contexts.\n");
