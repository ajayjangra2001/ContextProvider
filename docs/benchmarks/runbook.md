# Copilot benchmark runbook

**No benchmark runs have been executed.** Do not run these steps in the
mutable user workspace.

## 1. Prepare an isolated snapshot

1. Obtain approval to use a copy of the current ContextProvider source. Preserve
   the original tree and all uncommitted work.
2. Record the exact Git commit if the source is checked out from Git. This
   workspace currently does not expose Git repository metadata. If using a
   copy instead, record a stable snapshot ID (for example, a SHA-256 manifest
   of the included source files) and the copy procedure. Do not create or
   publish commits for this benchmark without approval.
3. Use the identical source snapshot for every A/B run. Do not include
   credentials, local metrics, raw chat logs, or unrelated user files.
4. Record the model, Agent mode, visible relevant settings, VS Code/Copilot
   version, and approval policy. If the selected model changes, treat it as a
   separate pilot.

## 2. Configure conditions

Keep the existing project engineering/security instructions, task wording,
attachments, built-in search/read tools, and settings constant.

- **A — Normal baseline:** disable ContextProvider MCP tools and do not add a
  ContextProvider-first workflow instruction.
- **B — ContextProvider:** enable the same ContextProvider tools and use this
  separate run instruction, without changing the task prompt:

  > Prefer ContextProvider tools for repository discovery, architecture,
  > search, planning, diagnosis, and impact analysis. Treat their output as
  > evidence, cite paths and locations, and use built-in tools for targeted
  > source verification. State uncertainty rather than guessing. Do not edit
  > files unless the task explicitly asks.

Use fresh chat sessions for every run. Do not assume that a new chat clears
provider-side caches. Record cache state as unknown unless the provider
reports it.

## 3. Run order and index state

Run each task twice per condition where feasible. Alternate order to reduce
order bias:

| Task | Repetition 1 | Repetition 2 |
|---|---|---|
| T1 | A then B | B then A |
| T2 | B then A | A then B |
| T3 | A then B | B then A |
| T4 | B then A | A then B |
| T5 | A then B | B then A |

For B, record whether the index was cold or warm. Measure index-build time
separately from task duration. Reuse of a warm index across tasks is allowed
only when the source snapshot and index revision are identical; disclose that
reuse. Do not treat index time as model time.

For every run, continue through the task's stop condition and include all
model calls, tool calls, retries, and corrections. Record failed and
incomplete runs; do not omit unfavorable attempts.

## 4. Usage collection

Before starting, determine whether the selected Copilot/model configuration
exposes an official per-call usage report or export with a documented
accounting definition. This environment exposed no such provider/client
fields. If a future run has one:

1. Record only aggregate token fields and their measurement source/definition;
   do not save prompts, source text, full tool output, or raw logs.
2. For each task run, sum the reported input and output totals over every
   model call through the stop condition.
3. Keep cached input and reasoning fields separate. Follow the provider's
   documented subset/overlap semantics; never add a cached-input subset to
   total input or reasoning tokens to output without explicit confirmation.
4. If the export lacks per-task attribution or any usage field, record that
   field as unavailable. Never substitute zero or ContextProvider estimates.
5. Keep ContextProvider response bytes/estimated tokens in a separate
   ContextProvider-only measurement. Do not use them as complete Copilot
   task usage.

GitHub request/entitlement counts, where available for a plan, are not token
counts. A request count cannot fill the CSV token columns.

## 5. Score outcomes

Score each run against its task's success criteria as success, partial, failed,
or incomplete. Record tests only when the task or a later approved
implementation actually runs them. Record retry/correction counts and
duration separately. If one condition does not complete equivalent work,
show that difference and do not present its lower token count as an
equivalent success.

Use [`results.csv`](results.csv) for aggregate run records. Store no raw chat
transcripts, source snippets, credentials, or full tool responses there.
Keep any externally produced raw usage export local and outside version
control; transfer only approved aggregate fields.

## 6. Analyze and report

Use the formulas and missing-data rules in
[`methodology.md`](methodology.md). Report input, output, duration, and
success separately; include per-task matched comparisons, summed aggregate
input savings, task-level mean/median and repeated-run variation, and every
missing/failed run. Do not claim statistical significance or direct billing
savings from this pilot.

If provider/client token totals remain unavailable, leave token comparisons
unavailable. A context-size estimate requires paired A/B payloads measured
with the same tokenizer and scope; a ContextProvider-only response size is
not enough.
