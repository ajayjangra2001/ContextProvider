# Copilot token benchmark methodology

**Status: Benchmark pending.** No matched Copilot task runs or end-to-end
usage measurements have been collected as of 2026-11-16.

## Measurement-source assessment

| Class | Source and fields available here | Limitations |
|---|---|---|
| A. Provider-reported usage | None exposed to this workspace for Copilot task calls. No provider input, output, cached-input, or reasoning-token records were available. | Provider-reported per-call and complete task totals are unavailable. Do not infer them from request counts. |
| B. Client-reported usage | No supported per-task Copilot Chat usage export or client telemetry with input/output token fields was exposed to this session. | The environment cannot attribute token usage to all model calls, retries, or follow-ups in a task. No private logs were read. |
| C. Tokenizer or character estimate | ContextProvider's local `estimateTokens` uses `ceil(Unicode code points / 4)`, identified as `unicode-codepoints-div-4/v1`. | This is a deterministic heuristic, not a model tokenizer. It is not a measurement of a Copilot prompt or completion. |
| D. ContextProvider-only measurement | The MCP server records exact serialized JSON-RPC response bytes and an estimated token count for that complete response. Pack and preview measurements may have narrower scopes. | These are measurements of ContextProvider output only, not the complete Copilot conversation, model input, output, cache, or reasoning usage. |

The local savings report accepts caller-supplied baseline and optimized
numbers. That mechanism does not establish where those numbers came from or
whether they represent provider usage. It is not independent evidence of
Copilot token savings.

Relevant implementation: [`response-budget.ts`](../../src/mcp/response-budget.ts),
[`tokens.ts`](../../src/utils/tokens.ts),
[`token-usage-tracker.ts`](../../src/telemetry/token-usage-tracker.ts), and
[`types.ts`](../../src/types.ts). ContextProvider metrics have no provider
input/output, cached-token, reasoning-token, or model-call-total fields.

### Accounting rules

- Never add cached input to an input total unless the provider explicitly
  defines it as a disjoint component. In common usage reports, cached input
  can be a subset of input tokens.
- Keep reasoning tokens separate unless the provider defines whether they
  are already included in output tokens.
- Use the provider's documented total fields; do not sum overlapping fields.
- A blank or unavailable value is **unknown**, never zero.
- Sum every model call in a task through its stop condition, including calls
  involved in failed attempts, corrections, and retries.
- Keep ContextProvider response bytes and heuristic token estimates in
  separate fields from end-to-end Copilot usage.

GitHub Copilot billing/usage pages can report request or entitlement usage
depending on plan; request counts are not token counts. See the [GitHub
Copilot request documentation](https://docs.github.com/en/copilot/reference/copilot-billing/request-based-billing-legacy/copilot-requests).
No applicable per-task token source was available in this environment.

## Pilot design

The planned pilot has five repository-specific tasks, two conditions, and two
repetitions: 20 runs total. Use the same model, Agent mode, repository state,
task wording, attachments, approval policy, and built-in tools in both
conditions. Alternate which condition runs first. Start each run in a fresh
chat, but record that provider-side prompt/cache state may persist.

Condition A disables ContextProvider tools and adds no ContextProvider-first
workflow instruction. Retain the same existing project engineering
instructions used in Condition B.

Condition B enables ContextProvider tools and adds the runbook's temporary
ContextProvider-first workflow instruction. Keep built-in search/read tools
available for targeted source verification.

Do not run the benchmark on the user's mutable working tree. This workspace
does not expose Git repository metadata, so its starting commit is unknown.
Before any pilot run, obtain approval to use an isolated copy and record a
commit ID or a stable snapshot identifier for that exact copy. Preserve the
original working tree and its uncommitted files.

## Analysis

For each matched task/repetition with complete usage values:

```text
input_tokens_saved = baseline_input_tokens - contextprovider_input_tokens
input_savings_percent = input_tokens_saved / baseline_input_tokens * 100
```

If either measurement is missing or the baseline is zero, mark the comparison
unavailable. Aggregate input savings uses summed input tokens, not the mean
of per-task percentages. Report output tokens, duration, and success
separately. Also report per-task results, task-level mean and median, repeated
run range, failure/correction counts, and missing runs.

Do not call fewer tokens a quality-equivalent result when one condition failed
or stopped before meeting the task criteria. Include all attempts; explain
success-rate differences. This five-task pilot cannot establish statistical
significance. Do not convert token differences to money without verified
applicable billing and cache accounting.

If end-to-end usage remains unavailable, an estimated context-size
comparison may be reported only when both conditions' comparable task
context payloads can be captured with the same tokenizer and scope. No such
paired context-size measurements have been collected. ContextProvider's MCP
response estimate alone is not a comparison.
