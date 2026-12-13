import { cp, mkdtemp, rm, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const extensionRoot = join(repositoryRoot, "apps", "vscode-extension");
const stagingRoot = await mkdtemp(join(tmpdir(), "collaboration-platform-vsix-"));
const outputPath = join(extensionRoot, "collaboration-platform.vsix");

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status ?? "unknown"}.`);
}

try {
  // Never leave a previous package looking like the output of a failed build.
  await rm(outputPath, { force: true });

  for (const directory of ["src", "resources", "agent"]) {
    await cp(join(extensionRoot, directory), join(stagingRoot, directory), { recursive: true });
  }
  for (const file of [
    "package.json",
    "package.nls.json",
    "package.nls.pt-br.json",
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    ".vscodeignore"
  ]) {
    await cp(join(extensionRoot, file), join(stagingRoot, file));
  }

  await cp(join(repositoryRoot, "NOTICE"), join(stagingRoot, "NOTICE"));

  run("npm", [
    "install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"
  ], stagingRoot);
  run("npx", [
    "--yes", "@vscode/vsce@4.1.1", "package", "--out", outputPath
  ], stagingRoot);

  const packageInfo = await stat(outputPath);
  if (!packageInfo.isFile() || packageInfo.size === 0) {
    throw new Error("VSCE completed without producing a non-empty VSIX package.");
  }
  console.log(`VSIX package created: ${outputPath} (${packageInfo.size} bytes).`);
} finally {
  await rm(stagingRoot, { recursive: true, force: true });
}
