# Pilot task specification

**Status: Planned; not executed.** All tasks use the same approved, immutable
ContextProvider source snapshot and the same exact prompt in Conditions A and
B. The current workspace has no available Git commit identifier; record a
commit or stable snapshot ID before starting runs. See
[`runbook.md`](runbook.md).

Each task is analysis-only. Do not edit files. A run ends when its stop
condition is met or the run is recorded as incomplete/failed.

## T1 — Explain architecture and runtime entry points

- **Prompt:** “Explain ContextProvider’s architecture and identify its runtime
  entry points. Distinguish VS Code extension activation from the MCP
  subprocess. Support material claims with code evidence, separate
  documentation from observed behavior, and state what remains unknown.
  Do not infer a primary host from filenames.”
- **Expected evidence:** package contribution/activation in `package.json`,
  `src/extension.ts`, `src/activation/`, `src/mcp/mcp-server-entry.ts`, and
  `src/mcp/mcp-server.ts`.
- **Success criteria:** Correctly distinguishes the extension host and MCP
  subprocess; cites relevant files and declarations; labels uncertainty;
  invents no provider or deployment relationships.
- **Required tests if a change is proposed:** `test/mcp/project-architecture.test.ts`.
- **Stop:** Return a bounded, evidence-backed architecture explanation; no
  code changes.

## T2 — Locate reusable code for a bounded feature

- **Prompt:** “Find reusable code for adding an optional CSV export of the
  synthetic performance benchmark results. Identify the benchmark entry
  point, result formatter, any relevant CSV serialization helper, and
  existing tests. State which helpers are actually reusable and why. Do not
  edit files.”
- **Expected evidence:** `src/performance/benchmark-entry.ts`,
  `src/performance/performance-benchmark.ts`,
  `src/telemetry/token-usage-tracker.ts`, and
  `test/performance/performance-benchmark.test.ts`.
- **Success criteria:** Names concrete symbols and evidence locations;
  distinguishes a metrics-specific CSV formatter from a benchmark-results
  formatter rather than assuming they are interchangeable; includes relevant
  tests.
- **Required tests if a change is proposed:** performance benchmark tests and
  focused serialization tests.
- **Stop:** Provide navigation and reuse findings; no code changes.

## T3 — Plan a bounded feature

- **Prompt:** “Plan an opt-in JSON export for
  `ContextProvider: Run Performance Benchmark` that preserves its existing
  text output by default. Give the smallest implementation scope, affected
  APIs/call sites, error behavior, and focused tests. Do not edit files or
  claim the feature already exists.”
- **Expected evidence:** benchmark command registration, benchmark runner and
  formatter, and existing benchmark tests.
- **Success criteria:** Bounded plan; no public behavior change by default;
  identifies JSON serialization and failure tests; no unrelated refactor.
- **Required tests if implemented later:** default text output remains
  unchanged; valid JSON export; error handling; cancellation if applicable.
- **Stop:** Return the plan and test outline; no code changes.

## T4 — Diagnose a known architecture-coverage issue

- **Prompt:** “Diagnose this observed issue: an architecture request reported
  zero verified entry points across zero projects while C# paths were
  present. In the current implementation, trace persisted-index metadata
  through .NET discovery and the response. Explain what evidence supports
  project coverage and startup, what is unknown, and what follow-up would
  distinguish excluded metadata from unsupported or unindexed metadata. Do
  not guess which condition occurred.”
- **Expected evidence:** `src/mcp/dotnet-project-discovery.ts`,
  `src/mcp/project-architecture.ts`, and
  `test/mcp/project-architecture.test.ts`.
- **Success criteria:** Distinguishes indexed project metadata, discovered
  projects, verified/candidate entry points, and analyzer completion; reports
  unknown rather than a verified zero where the index cannot establish
  coverage; cites code evidence and a bounded follow-up.
- **Required tests if a change is proposed:** project-discovery regressions,
  including missing metadata and candidate-versus-verified entry points.
- **Stop:** Explain the evidence and uncertainty; no code changes.

## T5 — Analyze a shared-symbol change

- **Prompt:** “Assume the shared metric field `McpExecutionMetric.responseBytes`
  is renamed to `serializedResponseBytes`. Identify its production consumers,
  persisted-schema compatibility implications, and tests that would need
  changes. Explain how to keep full serialized-response bytes distinct from
  preview token estimates. Do not edit files.”
- **Expected evidence:** `src/types.ts`, `src/mcp/response-budget.ts`,
  `src/mcp/mcp-server.ts`, preview schemas/stores, metrics persistence, and
  their tests.
- **Success criteria:** Finds affected production and test references;
  considers legacy stored records; does not merge byte counts with token
  estimates or assert that preview-only values equal full-response values.
- **Required tests if a change is proposed:** MCP response-budget,
  metrics-store, preview-correlation, and panel tests.
- **Stop:** Return the impact analysis; no code changes.
