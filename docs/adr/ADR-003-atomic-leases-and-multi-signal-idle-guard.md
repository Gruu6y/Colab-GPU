# ADR-003: Atomic Leases & Multi-Signal Idle-Burn Watchdog

## Status
Accepted (`v1.0.0`)

## Context
Concurrent subagents can call `colab_claim_card` and `colab_task_update` simultaneously while UI polling reads runtime telemetry. Conversely, simple "GPU util < 5%" rules trigger false idle alarms during dataset downloads, tokenization, or cold starts, while GPU probe failures can create silent monitoring blindspots.

## Decision
1. **Domain-Locked `PluginStore` (`src/server/state/store.ts`)**: Serialize mutations per state domain (`leases`, `tasks`, `config`, `accounts`, `ledger`) via async locks; make `claimReadyCard` strictly atomic (`ready -> in_use`).
2. **Mandatory Agent ETA & Heartbeat Contract (`colab_task_create` / `colab_task_update`)**: Require positive `estimatedMinutes`, enforce `assignedEndpoint` binding, and treat active tasks updated within `< 10 minutes` as actively managed.
3. **Multi-Signal Telemetry (`dashboard-cache.ts`, `runtime.ts`)**: Combine GPU util, VRAM delta, host RAM/disk growth, keepalive Python sleep signatures, cold-start grace, `ready_timeout`, and persisted per-endpoint `snoozeUntil`, backed by a 2-sample transient error buffer.

## Consequences
- Subagent races fail loudly with conflict errors instead of double-allocating the same GPU.
- Genuine silent waste is surfaced reliably without interrupting valid CPU-heavy pipeline phases.
