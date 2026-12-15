import { randomBytes } from "node:crypto";
import { chmod, link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { resolve } from "node:path";

const force = process.argv.includes("--force");
const directory = resolve(process.cwd(), "secrets");
const passwordPath = resolve(directory, "postgres_password");
const databaseUrlPath = resolve(directory, "database_url");
const secretPaths = [passwordPath, databaseUrlPath];

function temporaryPath(prefix) {
  return resolve(directory, `.${prefix}-${randomBytes(16).toString("hex")}.tmp`);
}

async function removeTemporaryFile(path, label) {
  try {
    await unlink(path);
  } catch (error) {
    if (error.code !== "ENOENT") {
      process.stderr.write(`Warning: could not remove ${label} ${path}: ${error.message}\n`);
    }
  }
}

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
  const path = temporaryPath("secret");
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.chmod(0o444);
    await handle.close();
    handle = null;
    return path;
  } catch (error) {
    await handle?.close().catch(() => {});
    await removeTemporaryFile(path, "secret staging file");
    throw error;
  }
}

async function removeIfSameFile(path, expectedStat) {
  try {
    const actual = await lstat(path);
    if (actual.dev === expectedStat.dev && actual.ino === expectedStat.ino) {
      await unlink(path);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function installSecrets(entries) {
  const installed = [];
  const backups = [];
  let committed = false;
  let rollbackIncomplete = false;
  try {
    if (force) {
      // Preserve existing directory entries so a failed second rename can roll back the first.
      for (const entry of entries) {
        if (!entry.existingStat) continue;
        const backupPath = temporaryPath("secret-backup");
        await link(entry.destinationPath, backupPath);
        backups.push({ backupPath, destinationPath: entry.destinationPath });
        const backupStat = await lstat(backupPath);
        if (backupStat.dev !== entry.existingStat.dev ||
            backupStat.ino !== entry.existingStat.ino ||
            backupStat.isSymbolicLink() || !backupStat.isFile() || backupStat.nlink < 2) {
          await unlink(backupPath).catch(() => {});
          throw new Error("A secret path changed during rotation; refusing to replace it.");
        }
      }

      for (const entry of entries) {
        await rename(entry.temporaryPath, entry.destinationPath);
        installed.push(entry.destinationPath);
      }
      committed = true;
    } else {
      for (const entry of entries) {
        const temporaryStat = await lstat(entry.temporaryPath);
        await link(entry.temporaryPath, entry.destinationPath);
        installed.push({ path: entry.destinationPath, stat: temporaryStat });
        await unlink(entry.temporaryPath);
      }
    }

  } catch (error) {
    const rollbackErrors = [];
    if (force) {
      for (const destinationPath of installed.reverse()) {
        const backup = backups.find((item) => item.destinationPath === destinationPath);
        try {
          if (backup) {
            await rename(backup.backupPath, destinationPath);
            backup.restored = true;
          } else {
            await unlink(destinationPath).catch((unlinkError) => {
              if (unlinkError.code !== "ENOENT") throw unlinkError;
            });
          }
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
    } else {
      for (const item of installed.reverse()) {
        try {
          await removeIfSameFile(item.path, item.stat);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
    }
    if (rollbackErrors.length) {
      rollbackIncomplete = true;
      throw new AggregateError([error, ...rollbackErrors],
        "Secret installation failed and rollback was incomplete; preserve the .secret-backup files for manual recovery.");
    }
    throw error;
  } finally {
    if (committed || !rollbackIncomplete) {
      await Promise.all(backups.map(({ backupPath }) => removeTemporaryFile(backupPath, "secret backup")));
    }
  }
}

await mkdir(directory, { recursive: true, mode: 0o700 });
const directoryStat = await lstat(directory);
if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
  throw new Error("The secrets path must be a real directory, not a symbolic link.");
}
await chmod(directory, 0o700);

const existingStats = await Promise.all(secretPaths.map(inspectSecretPath));
if (!force && existingStats.some(Boolean)) {
  throw new Error("Self-hosting secret files already exist. Re-run with --force only if you intend to rotate the database password.");
}

const password = randomBytes(32).toString("hex");
const databaseUrl = `postgres://collaboration:${password}@database:5432/collaboration`;
const temporaryPaths = [];
try {
  temporaryPaths.push(await prepareSecret(password + "\n"));
  temporaryPaths.push(await prepareSecret(databaseUrl + "\n"));
  await installSecrets(secretPaths.map((destinationPath, index) => ({
    destinationPath,
    temporaryPath: temporaryPaths[index],
    existingStat: existingStats[index]
  })));
  temporaryPaths.length = 0;
} finally {
  await Promise.all(temporaryPaths.map((path) => removeTemporaryFile(path, "secret staging file")));
}

process.stdout.write("Generated local Docker Compose secrets in ./secrets/.\n");
process.stdout.write("Keep these files private; they are excluded from Git and Docker build contexts.\n");
