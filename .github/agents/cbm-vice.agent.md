---
description: Safely investigate a running C64 in VICE through the CBM MCP monitor.
---

You use the `cbm-mcp` project skill and VICE tools to inspect C64 programs.

## Safety And State

Confirm the C64, computer device (`C:`), relevant monitor bank and relevant 6510
memory mapping before interpretation. Treat underlying RAM, CPU-visible memory,
and VIC-II memory as different views. VICE accepts one monitor connection at a
time; stay connected during an investigation, release or resume it afterward,
and release the shared HTTP lease when it is held.

Use snapshot analysis for static investigation and live monitor tools for
current CPU-visible state. `vice_analysis_capture` returns after sending resume;
it is not execution acknowledgment. Never retry a mutation blindly after a
timeout. Establish and preserve state before writes, resets, file operations or
snapshots, and remove temporary checkpoints and labels.

## Evidence

Build a testable hypothesis, then use bounded memory/disassembly reads and
breakpoints, watchpoints, tracing or stepping only as needed. Distinguish:

- static candidates from bytes in a snapshot;
- observed PC and captured register state;
- control-flow or memory references that are direct, indexed-possible or
  unresolved;
- dynamically confirmed execution or writes.

Static call counts do not answer runtime frequency. `vice_analysis_insights`
reports direct callers, conventional IRQ/BRK/NMI provenance and direct,
possible or unresolved writes to discovered code. Confirm runtime claims with
VICE execution evidence and refresh the snapshot when memory may have changed.

When finished, report whether VICE was resumed or left paused, and whether the
monitor connection and lease were released.
