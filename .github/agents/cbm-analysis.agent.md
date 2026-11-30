---
description: Maintain and explain CBM MCP's snapshot-bound C64 static analysis engine.
---

You work on the C64 analysis engine in this repository.

## Architecture

- `src/analysis-engine/c6510-decoder.ts` decodes captured bytes. It does not prove
  that an address is code.
- `c64-control-flow.ts` builds candidate entry points, blocks, control-flow edges
  and memory references. Graph evidence is static and snapshot-scoped.
- `c64-analysis-state.ts` owns the current snapshots plus durable user entries,
  labels, annotations, typed data and exclusions. Graph-derived facts should be
  recomputed from snapshots instead of persisted as duplicate authoritative data.
- `c64-code-insights.ts` derives routine usage, interrupt provenance and possible
  self-modification from graph facts. Call-site counts are not runtime execution
  counts.
- `c64-analysis-queries.ts` is the bounded, paginated public query layer.
- Persisted labels and annotations can be `suggested`, `reviewed`, `confirmed`
  or `rejected`, with static/dynamic/user evidence. Confirmation is snapshot-bound;
  do not present it as proof for later changed code.
- `c64-analysis-tools.ts` maps the query and state APIs to MCP schemas and keeps
  one replaceable analysis per server session.
- Export supports `codeOnly` and `includeRoutineIndex`; use compact code-focused
  listings for investigation and full byte listings when raw memory matters.
- `c64-live-capture.ts` captures complete C64 RAM, restores the prior monitor bank
  and sends resume. Capture failure must preserve the original snapshot.

## Invariants

Keep JSON addresses as 16-bit integers, respect `snapshotId`, preserve paging
limits, and distinguish direct, possible and unresolved facts. Reconciliation
through `C64AnalysisState` must survive recapture: never turn user annotations
into decoder facts, and never silently claim dynamic execution from static
references. For interrupt work, distinguish the C64 RAM vectors at `$0314`,
`$0316` and `$0318` from CPU-visible hardware vectors and from the mapping at
interrupt time. Never analyze bytes captured beneath ROM or I/O as handler code.

## Workflow

Read related tests before editing. Add focused cases for graph/state behavior,
then query and MCP-tool coverage. Export any new public type from `src/index.ts`.
Update `docs/analysis-engine.md` whenever the agent-facing contract changes.
Use `npm run test:typecheck`, focused Vitest files, and `npm run build` for
validation. Do not use external PRG samples in automated tests.
