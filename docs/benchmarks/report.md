# ContextProvider token benchmark report

**Status: Benchmark pending**  
**Prepared:** 2026-11-16

## Executive result

No matched Copilot benchmark runs have been performed. This environment did
not expose provider-reported or client-reported per-task input/output token
usage, and the five planned tasks were not launched in independent A/B
Copilot sessions. Therefore, no end-to-end Copilot token savings, quality
comparison, or duration comparison is available.

ContextProvider has a local estimate for its own serialized MCP response:
exact response bytes plus a deterministic `ceil(Unicode code points / 4)`
token heuristic. It does not measure the complete Copilot prompt, answer,
cached input, reasoning tokens, or all calls in a task. No paired
ContextProvider-versus-baseline context-size comparison was collected either.

## Measurement coverage

| Measure | Status |
|---|---|
| Planned tasks | 5 |
| Planned runs | 20 (2 conditions × 2 repetitions × 5 tasks) |
| Completed A/B runs | 0 |
| Provider/client task input and output tokens | Unavailable |
| Cached/reasoning token accounting | Unavailable |
| ContextProvider-only response measurements | Available in the product, but no benchmark run data collected for this report |
| Task success, tests, duration, retries | Not measured |
| Index cold/warm state and build duration | Not measured |

`results.csv` intentionally contains only its column header. Missing
measurements are not zero and are not imputed.

## Interpretation and limitations

The local token-savings report accepts caller-supplied baseline/optimized
values; it does not independently verify their source. A small MCP response
cannot establish total Copilot savings. Copilot request or entitlement counts
are not token counts. The current workspace also lacks Git metadata, so an
exact benchmark starting commit was not available.

No percentage, statistical conclusion, or billing savings claim is supported.
See [`methodology.md`](methodology.md), [`tasks.md`](tasks.md), and
[`runbook.md`](runbook.md) for the measurement rules and manual pilot.

## Decision

**Do not claim that ContextProvider reduces total Copilot token usage based
on the evidence currently available.** Run the matched pilot only after an
approved immutable snapshot and a documented per-task usage source are
available. If those usage fields cannot be obtained, report the result as
unmeasured rather than substituting ContextProvider response estimates.
