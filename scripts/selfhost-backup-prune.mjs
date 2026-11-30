import { readdir, lstat, unlink } from "node:fs/promises";
import { resolve, basename } from "node:path";

const args = process.argv.slice(2);
const directory = resolve(args.find((a) => !a.startsWith("--")) ?? "./backups");
const apply = args.includes("--apply");
const daysArg = args.find((a) => a.startsWith("--days="));
const days = daysArg ? Number(daysArg.slice(7)) : 30;
if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
  console.error("Retention days must be an integer from 1 to 3650.");
  process.exit(2);
}
const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
const entries = await readdir(directory, { withFileTypes: true });
let candidates = 0;
for (const entry of entries) {
  if (!entry.isFile() || !/^collaboration-.*\.dump$/.test(entry.name)) continue;
  const path = resolve(directory, entry.name);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs >= cutoff) continue;
  candidates++;
  console.log(`${apply ? "DELETE" : "DRY-RUN"} ${basename(path)} (modified ${stat.mtime.toISOString()})`);
  if (apply) await unlink(path);
}
console.log(`${candidates} candidate backup(s) older than ${days} days. ${apply ? "Deletion applied." : "No files deleted; rerun with --apply to delete."}`);
