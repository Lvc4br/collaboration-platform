# Protocol TypeScript contract alignment

**Date:** 2026-12-13  
**Branch:** `prep/marketplace-package-fixes`  
**Execution status:** declaration and documentation updates committed; no TypeScript compiler or test suite was executed in this session.

## Finding

The protocol runtime already validated document sync, awareness, update ACK/rejection, chunked transfer ACK, protocol errors, and the shared-terminal pilot, but `packages/protocol/src/index.d.ts` exposed only a partial subset. It also used a stale `documentUri` field for document updates instead of the current `documentId` contract. Consumers building future editor adapters or SDK integrations could therefore receive incorrect compile-time guidance or be unable to construct valid messages.

The initial `session.snapshot` handshake is also structurally different from a standard protocol envelope and was not represented in the declarations.

## Correction

- Replaced the stale public union with declarations for the runtime v1 message families.
- Added typed document references, transfer start/chunk/reference payloads, correlated operation errors, and terminal pilot payloads.
- Modeled client/server document sequence fields as mutually exclusive variants.
- Added `RealtimeSessionSnapshot` and `RealtimeServerMessage` for the non-envelope bootstrap event.
- Updated the protocol package README to describe the actual supported message families and security boundary.

## Validation still required

- Add or run a TypeScript declaration compile check against representative client/server messages.
- Run the full protocol and package test suites after CI/CD resources are restored.
- Confirm no external consumer relies on the old stale declaration shapes.

No Actions, remote builds, deployments, PRs, merges, tags, or releases were triggered.
