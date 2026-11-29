import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("self-host Docker Compose keeps the database private and app port loopback-bound", async () => {
  const compose = await readFile(new URL("../compose.yaml", import.meta.url), "utf8");
  assert.match(compose, /127\.0\.0\.1:4317:4317/);
  assert.match(compose, /POSTGRES_PASSWORD_FILE: \/run\/secrets\/db_password/);
  assert.match(compose, /DATABASE_URL_FILE: \/run\/secrets\/database_url/);
  assert.match(compose, /condition: service_healthy/);
  assert.doesNotMatch(compose, /5432:5432/);
  assert.match(compose, /read_only: true/);
  assert.match(compose, /cap_drop:[\s\S]*- ALL/);
  assert.match(compose, /no-new-privileges:true/);
});

test("server can read its PostgreSQL connection string from a mounted secret", async () => {
  const main = await readFile(new URL("../apps/server/src/main.js", import.meta.url), "utf8");
  assert.match(main, /process\.env\.DATABASE_URL_FILE/);
  assert.match(main, /readFile\(process\.env\.DATABASE_URL_FILE, "utf8"\)/);
  assert.match(main, /Production deployments must use PostgreSQL persistence/);
});

test("self-host secrets are generated randomly and excluded from source/build contexts", async () => {
  const initializer = await readFile(new URL("../scripts/init-selfhost-secrets.mjs", import.meta.url), "utf8");
  const gitignore = await readFile(new URL("../.gitignore", import.meta.url), "utf8");
  const dockerignore = await readFile(new URL("../.dockerignore", import.meta.url), "utf8");
  const gitignore = await readFile(new URL("../.gitignore", import.meta.url), "utf8");
  assert.match(initializer, /randomBytes\(32\)/);
  assert.match(initializer, /chmod\(directory, 0o700\)/);
  assert.equal([...initializer.matchAll(/mode: 0o444/g)].length, 2);
  assert.match(initializer, /chmod\(passwordPath, 0o444\)/);
  assert.match(initializer, /chmod\(databaseUrlPath, 0o444\)/);
  assert.match(gitignore, /\/secrets\//);
  assert.match(dockerignore, /secrets/);
  assert.match(gitignore, /\/backups\//);
  assert.match(dockerignore, /backups/);
});

test("self-host backup and restore commands use custom format and require destructive restore acknowledgements", async () => {
  const backup = await readFile(new URL("../scripts/selfhost-backup.mjs", import.meta.url), "utf8");
  const restore = await readFile(new URL("../scripts/selfhost-restore.mjs", import.meta.url), "utf8");
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(backup, /pg_dump", "-Fc"/);
  assert.match(backup, /open\(output, "wx", 0o600\)/);
  assert.match(backup, /handle\.createWriteStream/);
  assert.match(backup, /unlink\(output\)/);
  assert.match(restore, /--confirm-replace/);
  assert.match(restore, /--server-stopped/);
  assert.match(restore, /--single-transaction/);
  assert.match(restore, /pg_restore/);
  assert.equal(packageJson.scripts["selfhost:backup"], "node scripts/selfhost-backup.mjs");
  assert.equal(packageJson.scripts["selfhost:restore"], "node scripts/selfhost-restore.mjs");
});
