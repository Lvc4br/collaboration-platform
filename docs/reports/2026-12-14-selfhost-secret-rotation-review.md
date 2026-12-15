# Self-host secret installation and rotation review

Date: 2026-12-14

## Finding

The previous initializer inspected secret paths with `lstat`, then wrote directly to those paths. A local process able to mutate the secrets directory between inspection and write could replace a checked path and redirect a write. The preflight checks reduced risk but did not close the time-of-check/time-of-use window.

## Changes

- Secret contents are written to unpredictable same-directory temporary files created with exclusive `wx` opens.
- Each temporary file is synchronized before installation and changed to mode `0444` through its open file handle.
- Initial creation uses hard-link installation, which fails atomically if a destination already exists.
- Forced rotation uses same-directory rename operations, replacing directory entries instead of following a last-moment symbolic link.
- Existing regular files are backed up with hard links before rotation. If a later replacement fails, installed entries are rolled back; if rollback is incomplete, backup files are intentionally preserved for manual recovery.
- Initial creation also rolls back any file it installed if the second destination fails, and only removes a destination if its device/inode still matches the temporary file it installed.
- The deployment guide now states that the two destination replacements are sequential, not one filesystem transaction, and that the server must be stopped during coordinated rotation. The initializer does not alter PostgreSQL's stored role password.

## Validation performed

An isolated local Node.js harness ran against the revised script and passed:

- Syntax check.
- Initial secret creation.
- Directory mode `0700` and secret mode `0444`.
- Forced rotation changes the generated password and keeps the connection URL paired with it.
- Non-forced creation refuses to overwrite existing secrets.
- Symlink and hard-link destinations are rejected without modifying their external targets.
- Temporary files and successful-rotation backup files are cleaned up.

The committed `tests/deployment.test.mjs` regression covers successful creation/rotation and retains symlink/hard-link refusal tests. The complete repository test suite and Windows filesystem behavior have not been executed. This isolated harness is not a substitute for the committed suite or Windows validation.

## Remaining limitations

- The two secret paths cannot be atomically swapped as a pair with ordinary per-file filesystem operations. Stop the server during rotation and coordinate the PostgreSQL role password update.
- If rollback itself fails, preserve the `.secret-backup-*.tmp` files and recover manually; do not delete them.
- Windows rename/permission semantics and Docker bind-mounted secret behavior still require platform testing.
