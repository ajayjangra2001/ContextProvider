# Manager summary — ContextProvider token benchmark

**Status: Benchmark pending; no savings claim is supported.**

1. **What ContextProvider does:** It indexes eligible repository metadata
   locally and exposes bounded, evidence-backed code context to Copilot
   through MCP.
2. **What was compared:** No A/B Copilot runs were executed. The planned pilot
   has five repository tasks, with normal Copilot baseline versus
   ContextProvider-enabled Copilot and two repetitions per condition.
3. **Measurement source:** No provider- or client-reported per-task Copilot
   input/output token usage was exposed to this environment. ContextProvider
   can estimate its own serialized MCP response, but that is not total task
   usage.
4. **Task/sample size:** Five tasks specified; 0 of 20 planned runs completed.
5. **Token results:** Not measured. There is no defensible input-token
   savings percentage or paired context-size reduction to report.
6. **Quality/success results:** Not measured; no tasks, tests, retries, or
   duration comparisons were run.
7. **Limitations:** No complete task-level usage telemetry, no cache or
   reasoning-token accounting, and no available Git commit for the current
   workspace snapshot. ContextProvider response estimates use a
   character-based heuristic and exclude the rest of the Copilot task.
8. **Recommended decision:** Do not use token reduction as an adoption or
   financial claim yet. If the product is otherwise useful, run the manual
   matched pilot in [`runbook.md`](runbook.md) after obtaining an approved
   immutable snapshot and a documented per-task usage source.

**Exact manager-facing claim supported by the evidence:**

> No defensible end-to-end Copilot token reduction has been demonstrated.
> No matched benchmark runs or complete task-level Copilot usage measurements
> were available. ContextProvider's local response estimate measures only its
> own MCP output, not total Copilot task usage. No token-savings percentage or
> direct billing-savings claim is supported.
