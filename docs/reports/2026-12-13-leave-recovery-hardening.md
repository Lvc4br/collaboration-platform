# Leave recovery failure hardening

Date: 2026-12-13

## Changes

### Recovery marker write failure

The leave flow already handles a successful server departure followed by a failed local recovery flush by preserving the local document sync manager and switching to offline mode. This change closes a second failure path: VS Code global-state storage itself can fail while persisting the `leaveRecoveryPending` marker.

The marker write is now guarded and realtime shutdown runs in a `finally` block. Therefore, once the server has accepted the departure, the extension always stops its realtime connection and retains the in-memory document sync manager, even if the marker cannot be saved.

The user-facing error now distinguishes whether the marker was persisted. If it was not, the extension explicitly warns that automatic offline recovery after restart cannot be guaranteed, advises keeping the VS Code window open, and points to the local recovery export command.

### Export memory bound

The local recovery export now enforces a 64 MiB aggregate update-payload limit across all journals. Each individual journal remains limited to 16 MiB. This prevents an unbounded collection of journals from being loaded into memory for one export operation.

## Tests added

- Static regression coverage checks that realtime shutdown is in the marker-write `finally` path and that the restart limitation is surfaced.
- Recovery-store test checks the aggregate export limit and enforcement.

Tests are authored but not executed. No GitHub Actions or remote CI was triggered.

## Remaining risks and follow-up

- A failed global-state marker write still means automatic offline recovery after a process restart cannot be guaranteed. The live process is kept offline and the in-memory journal manager remains active; users should export recovery data and keep VS Code open until storage is repaired.
- The complete command-level leave/restart/retry scenario still needs integration coverage.
- Import/replay of exported JSON is not implemented. Export remains a non-destructive backup.
- Disk-full and permission-denied behavior should be exercised in a local test environment once available.

## CI/CD constraint

GitHub Actions, remote builds, deployments, and PR creation remain paused under the user's instruction until CI/CD resources are restored and explicitly confirmed.
