# Ticket 10 baseline profile summary

Status: exploratory; the unprofiled budget run is still required.

## Run record

- **VERIFIED** The JSON run record at `baseline-chaos-seed-10.json` contains seed 10, 200 runs, and all seven scheduled fault classes.
- **VERIFIED** Its terminal states are 144 `done`, 28 `cancelled`, and 28 `timed_out`; the harness only emits the record after checking terminal snapshots, terminal-log uniqueness (allowing the injected disk-fault runs to lose the log write), and no supervisor orphans.
- **VERIFIED** Per-run load averages ranged from 0.70 to 2.92 and MemAvailable from 5,748,320 to 7,358,624 kB, so the recorded samples meet the stated resource gates.
- **ASSUMED** The run held `/tmp/pi-subagents-heavy-1.lock`. The raw output does not include lock ownership evidence. The implementor's queued full-verify command was blocked on that lock while these artifacts appeared, which is consistent with the profile run holding it but does not establish that fact.

## CPU profile

- **VERIFIED** Raw file: `CPU.20261130.165541.3.0.001.cpuprofile`; it contains 770,671 samples spanning 875,881.893 ms of sample deltas.
- **VERIFIED** The largest sampled buckets are `(idle)` 857,860.066 ms; `(program)` 6,395.435 ms; `spawn` 3,210.087 ms; `spawnSync` 1,808.957 ms; garbage collection 536.593 ms; `drive-run.ts` snapshot 244.371 ms; `structuredClone` 203.160 ms; and `read-records.ts` 167.452 ms.
- **ASSUMED** These CPU timings are profiler-run observations, not budget measurements. Profile overhead and unverified lock ownership prevent using them to set limits.

## Heap profile

- **VERIFIED** Raw file: `Heap.20261130.165541.3.0.002.heapprofile`; it contains 16 allocation samples.
- **VERIFIED** Largest aggregated sampled allocation sites are `compileSourceTextModule` 2,642,928 bytes; `compileForInternalLoader` 1,575,520 bytes; `#cachedDefaultResolve` 524,608 bytes; and several sites near 524,400 bytes (`undici`, URL hash, `Map`, `ModuleJob`, `charCodeAt`, `WeakRef`, and TypeBox `from_type`).
- **ASSUMED** These are sampled allocations rather than proof of retained heap growth or per-run RSS.

## Provisional profile-run measurements

These values are retained as observations only. They are not proposed limits because they came from a profiled run and lock ownership is unverified.

- **VERIFIED** Supervisor CPU per 1,000 child activity events: 162,904.297 ms.
- **VERIFIED** Parent event-loop delay p99: 11.559 ms.
- **VERIFIED** Peak RSS: 171,565,056 bytes.
- **VERIFIED** Spawn latency p99: 25.116 ms.
- **VERIFIED** RSS mean difference between runs 101–200 and runs 1–100: +24,873,984 bytes.

The unprofiled `chaos-seed-10.json` is empty. Run the locked, gated unprofiled command in `REPORT.md` to produce budget evidence, then write shared limits and tests that read those limits from one place.

## Coordinator addendum (2026-11-30)

- The profiled run did hold `/tmp/pi-subagents-heavy-1.lock` (coordinator ran it under `flock -w 3000`, gate MemAvailable 7,430,572 kB, load1 1.47).
- Unprofiled run `chaos-seed-10.json` (gate MemAvailable 7,471,388 kB, load1 0.99): all 200 runs reached their expected terminal state. Parent CPU per run p99 ≤ 207 ms in every scenario; spawn latency p99 19.8 ms; event-loop delay p99 11.5 ms; peak RSS 126 MB; RSS growth between halves 4.9 MB.
- The profiled run's high hang-scenario CPU (1.6 s) and +25 MB RSS growth were profiler overhead; they do not appear unprofiled.
- `supervisorCpuMsPer1000ChildActivityEvents` divides total parent CPU by ~6 activity events per run, so it reflects fixed per-run cost (spawn, copy, check), not per-event cost. It is not used as a budget.
