import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, stat, mkdtemp, mkdir, rm, symlink, link, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
  const runtime = await readFile(new URL("../apps/server/src/runtime.js", import.meta.url), "utf8");
  assert.match(runtime, /env\.DATABASE_URL_FILE/);
  assert.match(runtime, /readFile\(env\.DATABASE_URL_FILE, "utf8"\)/);
  assert.match(runtime, /Production deployments must use PostgreSQL persistence/);
});

test("self-host secrets are generated randomly and excluded from source/build contexts", async () => {
  const initializer = await readFile(new URL("../scripts/init-selfhost-secrets.mjs", import.meta.url), "utf8");
  const gitignore = await readFile(new URL("../.gitignore", import.meta.url), "utf8");
  const dockerignore = await readFile(new URL("../.dockerignore", import.meta.url), "utf8");
  assert.match(initializer, /randomBytes\(32\)/);
  assert.match(initializer, /chmod\(directory, 0o700\)/);
  assert.match(initializer, /handle\.chmod\(0o444\)/);
  assert.match(initializer, /open\(path, "wx", 0o600\)/);
  assert.match(initializer, /await rename\(entry\.temporaryPath, entry\.destinationPath\)/);
  assert.match(initializer, /await link\(entry\.temporaryPath, entry\.destinationPath\)/);
  assert.match(initializer, /could not remove \$\{label\}/);
  assert.match(gitignore, /\/secrets\//);
  assert.match(dockerignore, /secrets/);
  assert.match(gitignore, /\/backups\//);
  assert.match(dockerignore, /backups/);
});

test("self-host secret creation and rotation install complete files atomically", async () => {
  const root = await mkdtemp(join(tmpdir(), "collaboration-secret-rotation-"));
  const secrets = join(root, "secrets");
  const initializer = fileURLToPath(new URL("../scripts/init-selfhost-secrets.mjs", import.meta.url));
  const run = (args = []) => spawnSync(process.execPath, [initializer, ...args], {
    cwd: root,
    encoding: "utf8"
  });
  try {
    const created = run();
    assert.equal(created.status, 0, created.stderr);
    const firstPassword = await readFile(join(secrets, "postgres_password"), "utf8");
    const firstUrl = await readFile(join(secrets, "database_url"), "utf8");
    assert.match(firstUrl, new RegExp(firstPassword.trim()));
    assert.equal((await stat(join(secrets, "postgres_password"))).mode & 0o777, 0o444);
    assert.equal((await stat(secrets)).mode & 0o777, 0o700);

    const refused = run();
    assert.notEqual(refused.status, 0, "creation without --force must not overwrite existing secrets");
    assert.equal(await readFile(join(secrets, "postgres_password"), "utf8"), firstPassword);

    const rotated = run(["--force"]);
    assert.equal(rotated.status, 0, rotated.stderr);
    const secondPassword = await readFile(join(secrets, "postgres_password"), "utf8");
    const secondUrl = await readFile(join(secrets, "database_url"), "utf8");
    assert.notEqual(secondPassword, firstPassword);
    assert.match(secondUrl, new RegExp(secondPassword.trim()));
    assert.deepEqual((await readdir(secrets)).sort(), ["database_url", "postgres_password"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("self-host secret rotation refuses symlinked secret files", async () => {
  const root = await mkdtemp(join(tmpdir(), "collaboration-secret-symlink-"));
  const secrets = join(root, "secrets");
  const target = join(root, "outside-secret-target");
  const initializer = fileURLToPath(new URL("../scripts/init-selfhost-secrets.mjs", import.meta.url));
  try {
    await mkdir(secrets, { mode: 0o700 });
    await writeFile(target, "must remain unchanged\\n", { mode: 0o600 });
    await symlink(target, join(secrets, "postgres_password"));

    const result = spawnSync(process.execPath, [initializer, "--force"], {
      cwd: root,
      encoding: "utf8"
    });

    assert.notEqual(result.status, 0, "secret rotation must fail closed on symlinked paths");
    assert.match(result.stderr, /Refusing to use an unsafe secret path/);
    assert.equal(await readFile(target, "utf8"), "must remain unchanged\\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("self-host secret rotation refuses multiply linked secret files", async () => {
  const root = await mkdtemp(join(tmpdir(), "collaboration-secret-hardlink-"));
  const secrets = join(root, "secrets");
  const target = join(root, "outside-secret-target");
  try {
    await mkdir(secrets, { mode: 0o700 });
    await writeFile(target, "must remain unchanged\\n", { mode: 0o600 });
    await link(target, join(secrets, "postgres_password"));

    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL("../scripts/init-selfhost-secrets.mjs", import.meta.url)),
      "--force"
    ], { cwd: root, encoding: "utf8" });

    assert.notEqual(result.status, 0, "secret rotation must fail closed on hard-linked paths");
    assert.match(result.stderr, /Refusing to use an unsafe secret path/);
    assert.equal(await readFile(target, "utf8"), "must remain unchanged\\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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

test("optional Caddy overlay terminates HTTPS and proxies to the private application service", async () => {
  const compose = await readFile(new URL("../compose.proxy.yaml", import.meta.url), "utf8");
  const caddy = await readFile(new URL("../Caddyfile", import.meta.url), "utf8");
  const envExample = await readFile(new URL("../.env.example", import.meta.url), "utf8");
  assert.match(compose, /80:80/);
  assert.match(compose, /443:443/);
  assert.match(compose, /caddy-data/);
  assert.match(compose, /NET_BIND_SERVICE/);
  assert.match(compose, /server:[\s\S]*condition: service_healthy/);
  assert.match(caddy, /reverse_proxy server:4317/);
  assert.match(caddy, /\{\$COLLABORATION_DOMAIN\}/);
  assert.match(envExample, /COLLABORATION_DOMAIN=/);
});


test("backup retention pruner defaults to dry-run and restricts deletion candidates", async () => {
  const pruner = await readFile(new URL("../scripts/selfhost-backup-prune.mjs", import.meta.url), "utf8");
  const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pruner, /--apply/);
  assert.match(pruner, /collaboration-.*\\.dump/);
  assert.match(pruner, /lstat/);
  assert.match(pruner, /3650/);
  assert.equal(packageJson.scripts["selfhost:backup-prune"], "node scripts/selfhost-backup-prune.mjs");
});
