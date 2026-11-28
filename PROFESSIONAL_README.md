# ContextProvider — Professional Reference Document

**Version 1.0.0 · Local-First Codebase Context for GitHub Copilot**

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Product Overview](#2-product-overview)
3. [Architecture](#3-architecture)
   - 3.1 [High-Level Architecture Diagram](#31-high-level-architecture-diagram)
   - 3.2 [Component Responsibilities](#32-component-responsibilities)
   - 3.3 [End-to-End Data Flow](#33-end-to-end-data-flow)
   - 3.4 [Process Boundary Diagram](#34-process-boundary-diagram)
   - 3.5 [Index Schema](#35-index-schema)
   - 3.6 [MCP Tool Contracts](#36-mcp-tool-contracts)
4. [Why MCP Was Selected](#4-why-mcp-was-selected)
   - 4.1 [The Integration Problem MCP Solves](#41-the-integration-problem-mcp-solves)
   - 4.2 [Reasons MCP Fits ContextProvider](#42-reasons-mcp-fits-contextprovider)
   - 4.3 [Why the Alternatives Were Not a Complete Substitute](#43-why-the-alternatives-were-not-a-complete-substitute)
   - 4.4 [The Strongest Alternative](#44-the-strongest-alternative)
   - 4.5 [What We Should Not Claim About MCP](#45-what-we-should-not-claim-about-mcp)
   - 4.6 [How to Explain the Decision to Your Manager or Security Team](#46-how-to-explain-the-decision-to-your-manager-or-security-team)
5. [Installation and Setup](#5-installation-and-setup)
6. [Commands Reference](#6-commands-reference)
7. [Configuration Reference](#7-configuration-reference)
8. [Benchmark and Metrics System](#8-benchmark-and-metrics-system)
   - 8.1 [Operational Metrics](#81-operational-metrics)
   - 8.2 [Benchmark Comparison Pipeline](#82-benchmark-comparison-pipeline)
   - 8.3 [Partial-Data Display](#83-partial-data-display)
   - 8.4 [Collecting the First Comparison](#84-collecting-the-first-comparison)
9. [Security and Privacy](#9-security-and-privacy)
10. [Language and Platform Support](#10-language-and-platform-support)
11. [Known Limitations](#11-known-limitations)
12. [Development Guide](#12-development-guide)
13. [Frequently Asked Questions](#13-frequently-asked-questions)
    - 13.1 [Manager / Leadership Questions](#131-manager--leadership-questions)
    - 13.2 [Engineering Questions](#132-engineering-questions)
    - 13.3 [Security and Compliance Questions](#133-security-and-compliance-questions)
    - 13.4 [Operations and Support Questions](#134-operations-and-support-questions)
14. [Appendix — File Map](#14-appendix--file-map)

---

## 1. Executive Summary

ContextProvider is a VS Code extension that builds a **local index of workspace metadata** and exposes that index to GitHub Copilot through VS Code's Model Context Protocol (MCP) integration. When a developer asks Copilot a question about the codebase, ContextProvider intercepts the tool call, queries its local index, and returns a compact, evidence-backed context pack — symbols, file locations, architecture relationships, test coverage, and plans — without transmitting source code to any external service.

**Key properties:**

| Property | Value |
|---|---|
| Data residency | Local machine only (VS Code extension storage) |
| External upload | None — ContextProvider does not upload code |
| Consent model | Explicit per-workspace or global consent required |
| Integration | MCP (stdio subprocess) registered with VS Code |
| Supported assistants | GitHub Copilot Agent Mode |
| Structural analysis | TypeScript / JavaScript, C# |
| Token measurement | Heuristic estimate of MCP response size; not Copilot billing data |
| Benchmark collection | Manual entry or JSON file import; partial-data display supported |

---

## 2. Product Overview

### What problem does it solve?

When GitHub Copilot answers a question about a large codebase, it has limited visibility of repository structure, symbol relationships, architecture rules, and test coverage unless the developer manually attaches files. ContextProvider automates that context delivery: it pre-indexes the workspace locally, and when Copilot's Agent Mode calls a ContextProvider MCP tool, it returns structured, bounded evidence without requiring the developer to find and attach the right files.

### What it is not

- It is **not** a code search service or cloud repository indexer.
- It is **not** an AI model or provider — it feeds context to Copilot; it does not replace it.
- It does **not** upload source code, symbols, or indexes to any server.
- It does **not** measure end-to-end Copilot token usage. Its token estimates cover only the size of its own MCP response.
- It does **not** include GitHub, Azure DevOps, ServiceNow, or any external data-source integration in this release.

---

## 3. Architecture

### 3.1 High-Level Architecture Diagram

```
┌─────────────────────────────────────────────────────────────────────────┐
│                         Developer Machine                               │
│                                                                         │
│  ┌──────────────────────────────────────────────────────────────────┐  │
│  │                      VS Code Host Process                         │  │
│  │                                                                    │  │
│  │  ┌────────────────────────────────────────────────────────────┐  │  │
│  │  │                 ContextProvider Extension                   │  │  │
│  │  │                                                              │  │  │
│  │  │  ┌──────────────┐  ┌──────────────┐  ┌──────────────────┐ │  │  │
│  │  │  │  Activation  │  │   Indexing   │  │   UI / Sidebar   │ │  │  │
│  │  │  │  & Consent   │  │   Pipeline   │  │   (Webview)      │ │  │  │
│  │  │  └──────┬───────┘  └──────┬───────┘  └────────┬─────────┘ │  │  │
│  │  │         │                 │                    │           │  │  │
│  │  │  ┌──────▼─────────────────▼──────────────────▼──────────┐ │  │  │
│  │  │  │               Extension Storage (Local FS)            │ │  │  │
│  │  │  │  index.json │ local-metrics.json │ benchmark-runs.json │ │  │  │
│  │  │  │  latest-preview.json │ mcp-consent.json               │ │  │  │
│  │  │  └────────────────────────────┬──────────────────────────┘ │  │  │
│  │  │                               │  (file watch / read)       │  │  │
│  │  │  ┌────────────────────────────▼──────────────────────────┐ │  │  │
│  │  │  │          MCP Server Definition Provider               │ │  │  │
│  │  │  │       (registers stdio server with VS Code)           │ │  │  │
│  │  │  └────────────────────────────┬──────────────────────────┘ │  │  │
│  │  └───────────────────────────────│────────────────────────────┘  │  │
│  │                                  │  (spawns on demand)           │  │
│  │  ┌───────────────────────────────▼────────────────────────────┐  │  │
│  │  │               MCP Server Subprocess (stdio)                 │  │  │
│  │  │                                                              │  │  │
│  │  │  JSON-RPC over newline-delimited stdio                      │  │  │
│  │  │                                                              │  │  │
│  │  │  ┌───────────────┐  ┌───────────────┐  ┌────────────────┐  │  │  │
│  │  │  │  Tool Router  │  │  Index Reader │  │ Metrics Writer │  │  │  │
│  │  │  └───────┬───────┘  └───────┬───────┘  └───────┬────────┘  │  │  │
│  │  │          │                  │                   │           │  │  │
│  │  │  ┌───────▼──────────────────▼─────────────────▼──────────┐ │  │  │
│  │  │  │               10 MCP Tool Handlers                     │ │  │  │
│  │  │  │  search_code │ get_symbol_graph │ understand_project   │ │  │  │
│  │  │  │  plan_feature │ diagnose_bug │ get_change_impact       │ │  │  │
│  │  │  │  find_reusable_components │ find_similar_implementations│ │  │  │
│  │  │  │  find_test_evidence │ get_architecture_rules           │ │  │  │
│  │  │  └────────────────────────────────────────────────────────┘ │  │  │
│  │  └────────────────────────────────────────────────────────────┘  │  │
│  │                                                                    │  │
│  │  ┌────────────────────────────────────────────────────────────┐  │  │
│  │  │               GitHub Copilot Extension                      │  │  │
│  │  │  Agent Mode → invokes MCP tools → receives bounded context  │  │  │
│  │  └────────────────────────────────────────────────────────────┘  │  │
│  └──────────────────────────────────────────────────────────────────┘  │
│                                                                         │
│                    Workspace Files (read-only during indexing)          │
└─────────────────────────────────────────────────────────────────────────┘
                              │
                              │ Copilot sends selected MCP results
                              │ to model (outside ContextProvider control)
                              ▼
                    ┌──────────────────────┐
                    │   GitHub Copilot     │
                    │   Model / Service    │
                    │   (external, cloud)  │
                    └──────────────────────┘
```

### 3.2 Component Responsibilities

```
src/
├── extension.ts                    Main activation: consent, lifecycle, wiring
├── constants.ts                    Stable string constants and limits
├── types.ts                        Domain contracts (no VS Code dependency)
│
├── activation/
│   ├── activation.ts               ActivationManager: consent→index→MCP state machine
│   ├── consent.ts                  Read/write workspace and global consent state
│   ├── copilot-instructions.ts     Managed .github/copilot-instructions.md workflow block
│   ├── mcp-activation.ts           MCP provider registration and subprocess management
│   └── status-bar.ts               Status bar item (enabled / disabled)
│
├── commands/
│   └── command-registry.ts         Registers all 13 contributed commands
│
├── indexing/
│   ├── workspace-scanner.ts        File traversal: gitignore, limits, binary detection
│   ├── incremental-updater.ts      Hash-based change detection, batched index writes
│   ├── index-store.ts              JsonIndexStore: atomic JSON persistence, schema checks
│   ├── index-serializer.ts         Serialization helpers
│   ├── file-watcher.ts             Debounced VS Code watcher → incremental updates
│   └── workspace-update-queue.ts   Bounded change queue
│
├── analysis/
│   ├── typescript-analyzer.ts      Symbols, imports, exports, calls for TS/JS
│   ├── csharp-analyzer.ts          Symbols, references for C#
│   ├── dependency-graph.ts         Bounded BFS/DFS traversal, cycle detection
│   ├── call-graph.ts               Caller/callee edges
│   ├── import-resolver.ts          Relative and alias import resolution
│   ├── symbol-extractor.ts         Common symbol record construction
│   ├── architecture-rules.ts       Local architecture rule definitions
│   └── analyzer-factory.ts         Dispatches files to the right analyzer
│
├── retrieval/
│   ├── keyword-search.ts           Lexical search over indexed metadata
│   ├── symbol-search.ts            Symbol-name, kind, path, layer filters
│   ├── graph-search.ts             Graph-traversal-based retrieval
│   ├── hybrid-search.ts            Combining search modes
│   ├── semantic-search.ts          Hashed n-gram vector search (local)
│   ├── intent-classifier.ts        Maps query text → IntentType
│   ├── relevance-ranker.ts         Scoring and ranking of candidates
│   ├── token-budgeter.ts           Fits candidates within token budgets
│   ├── context-packer.ts           Formats evidence → context pack text
│   └── context-cache.ts            In-process retrieval cache
│
├── mcp/
│   ├── mcp-server-entry.ts         Subprocess entry: stdio JSON-RPC, consent check
│   ├── mcp-server.ts               Request routing, timeout, cancellation, redaction
│   ├── mcp-tool-registry.ts        Tool name → handler dispatch
│   ├── tool-schemas.ts             Zod input schemas for all 10 tools
│   ├── response-budget.ts          Response size measurement and capping (256 KiB)
│   ├── project-architecture.ts     .NET project/solution discovery and briefs
│   ├── dotnet-project-discovery.ts .csproj/.sln/.slnx metadata extraction
│   ├── latest-context-preview.ts   Preview persistence (tool responses)
│   ├── latest-preview-store.ts     Context-pack preview persistence
│   └── tool-handlers/              One file per tool handler (10 handlers)
│
├── ui/
│   ├── context-provider-panel.ts   WebviewViewProvider, state aggregation
│   ├── index-status-view.ts        PanelState type, createContextPreview
│   ├── webview-html.ts             HTML template rendering with CSP nonces
│   ├── webview-message-handler.ts  Zod-validated inbound message routing
│   └── evidence-navigation.ts      Evidence → workspace file open
│
├── telemetry/
│   ├── local-metrics-store.ts      File-locked JSON metrics persistence
│   ├── telemetry-service.ts        Opt-out facade over the store
│   └── token-usage-tracker.ts      Report calculation and CSV/JSON export
│
├── benchmark/
│   └── benchmark-store.ts          BenchmarkRun schema, pair matching, partial-data
│                                   fields, comparison calculation
│
├── performance/
│   ├── performance-benchmark.ts    Synthetic local workload fixtures
│   └── benchmark-entry.ts          Node.js standalone entry for npm run benchmark
│
└── validation/
    ├── validation-workflow.ts      Git-diff, architecture check, typecheck/lint/test
    ├── architecture-validator.ts   Layer boundary violation detection
    ├── command-runner.ts           Safe subprocess execution with approval
    ├── compile-check.ts            tsc / dotnet build detection
    ├── lint-check.ts               eslint / dotnet format detection
    └── test-runner.ts              npm test / dotnet test detection
```

### 3.3 End-to-End Data Flow

```
 Developer opens trusted workspace
          │
          ▼
 Activation reads consent state
          │
   ┌──────┴──────────┐
   │ No consent       │ Consent granted
   │                  ▼
   │       Start WorkspaceScanner
   │          Traverse workspace files
   │          Apply gitignore / contextproviderignore
   │          Apply include/exclude patterns
   │          Apply file-count / file-size limits
   │          Reject binaries and unsafe paths
   │                  │
   │                  ▼
   │       IncrementalUpdater
   │          Hash each eligible file
   │          Compare hash/mtime with stored index
   │          Analyze changed files (TS/JS, C#)
   │          Extract: symbols, refs, imports, graph edges
   │          Batch-write to index.json (atomic)
   │                  │
   │                  ▼
   │       Register MCP Definition Provider
   │       VS Code spawns mcp-server-entry.js on demand
   │                  │
   │                  ▼
   │    GitHub Copilot (Agent Mode) calls MCP tool
   │          JSON-RPC over stdio
   │          Server validates consent + index ready
   │          Routes to tool handler
   │          Handler queries index (keyword/symbol/graph)
   │          Packs evidence into bounded context pack
   │          Measures response size (bytes + heuristic tokens)
   │          Redacts secrets from output
   │          Caps response at 256 KiB
   │          Writes execution metrics → local-metrics.json
   │          Writes preview → latest-tool-response-preview.json
   │          Returns JSON-RPC response to VS Code
   │                  │
   │                  ▼
   │    Extension host watches extension-storage directory
   │       Reads new metrics → updates sidebar state
   │       Reads new preview → updates sidebar preview panel
   │                  │
   │                  ▼
   │    Copilot transmits selected results to model
   │    (outside ContextProvider's control)
   └──────────────────────────────────────────
```

### 3.4 Process Boundary Diagram

```
┌───────────────────────────────────────────────────────────────────┐
│  VS Code Extension Host Process (Node.js)                         │
│                                                                   │
│  ContextProvider Extension                                        │
│  ┌─────────────────────────────────────────────────────────────┐ │
│  │  Activation  │  Indexing  │  UI  │  Telemetry  │  Commands  │ │
│  └─────────────────────────────────────────────────────────────┘ │
│                   │ reads/writes              ▲                  │
│                   ▼                           │ file-watch       │
│       ┌───────────────────────────────────┐   │                  │
│       │  Extension Storage (local FS)     │───┘                  │
│       │                                   │                      │
│       │  index.json          (index data) │                      │
│       │  local-metrics.json  (metrics)    │◄──────────┐          │
│       │  benchmark-runs.json (benchmarks) │           │          │
│       │  latest-*.json       (previews)   │◄────┐     │          │
│       │  mcp-consent.json    (consent)    │     │     │          │
│       └───────────────────────────────────┘     │     │          │
│                   │                             │     │          │
│                   │ spawn (on demand)           │     │          │
└───────────────────│─────────────────────────────│─────│──────────┘
                    │                             │     │
                    ▼                             │     │
┌───────────────────────────────────────────────────────────────────┐
│  MCP Server Subprocess (Node.js, mcp-server-entry.js)             │
│                                                                   │
│  stdio JSON-RPC ◄──────────────────────────────► VS Code MCP API  │
│                                                                   │
│  Checks mcp-consent.json ──────────────────────────────────────┐ │
│  Reads index.json ──────────────────────────────────────────────┘ │
│  Writes local-metrics.json ────────────────────────────────────┐  │
│  Writes latest-*.json ─────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────────────┘
```

**Key process-boundary rules:**
- The extension host and MCP subprocess share state only through local files in extension storage, never through in-process events.
- The extension host watches extension storage to refresh the sidebar after MCP writes.
- Neither process can communicate across the boundary without going through the file system.

### 3.5 Index Schema

The index is stored as a single versioned JSON file (`index.json`) in VS Code extension storage. It contains the following tables:

| Table | Contents |
|---|---|
| `metadata` | Schema version, workspace identity, last-updated timestamp |
| `files` | Workspace-relative path, absolute path, file name, extension, language ID, content hash, size bytes, modified/indexed timestamps, `isGenerated` flag |
| `symbols` | Unique ID, file path, name, qualified name, kind, language, source location, container ID, signature, exported flag, documentation summary, decorators, dependencies, test relationships, access modifier, async/partial flags |
| `references` | Source path, target name, location, reference kind, resolved symbol ID |
| `imports` | Source path, specifier, imported names, bindings, type-only flag, location, resolved path, form |
| `exports` | Source path, exported name, local name, default flag, location |
| `dependencyEdges` | From/to path, kind, symbol names |
| `callEdges` | Caller/callee symbol IDs, callee name, location, resolved flag |
| `architectureRules` | Rule ID/name/description, severity, source, evidence references |
| `testRecords` | File path, framework, test name, target symbol IDs, location |
| `documentation` | Path, title, section, summary, location |
| `gitHistory` | Commit hash, timestamp, author, subject, changed paths |

Full source files are never stored. All writes use atomic rename with bounded batch sizes.

### 3.6 MCP Tool Contracts

All 10 tool names are stable. Inputs are validated with bounded Zod schemas. Responses are capped at 256 KiB. The response envelope always contains:

```json
{
  "summary": "...",
  "evidence": [ { "path": "...", "startLine": n, "evidenceType": "..." } ],
  "constraints": [ "..." ],
  "nextBestActions": [ "..." ],
  "data": { "context": "..." }
}
```

| Tool | Purpose |
|---|---|
| `search_code` | Lexical search over indexed file/symbol metadata |
| `get_symbol_graph` | Bounded dependency or caller/callee graph traversal |
| `get_architecture_rules` | Returns local architecture rules and violations |
| `find_reusable_components` | Surfaces reusable symbols and their evidence |
| `find_similar_implementations` | Finds structurally similar code patterns |
| `find_test_evidence` | Locates tests related to a symbol or file |
| `understand_project` | Architecture brief: entry points, composition roots, .NET projects |
| `plan_feature` | Evidence-backed implementation plan for a described feature |
| `diagnose_bug` | Traces error evidence through call/dependency graphs |
| `get_change_impact` | Symbol-level impact analysis for a proposed change |

---

## 4. Why MCP Was Selected

### 4.1 The Integration Problem MCP Solves

ContextProvider needed a standard way to make its repository-analysis capabilities callable by Copilot during a conversation — not just display results in a sidebar. MCP was the chosen integration route. That was a reasonable choice, but it was not the only option. With organization-level restrictions now known, **native VS Code tools** may be a better deployment choice if separately approved. VS Code supports both MCP tools and extension-contributed tools.

The intended workflow MCP enables:

```
User asks a repository question
              ↓
Copilot requests relevant context
              ↓
ContextProvider retrieves indexed evidence
              ↓
Copilot uses the evidence and verifies source as needed
```

MCP supplies the connection between the assistant and the retrieval service. VS Code explicitly supports adding MCP servers when Copilot needs tools or data that are not already available.

### 4.2 Reasons MCP Fits ContextProvider

**Direct, on-demand access to retrieval operations.**
ContextProvider exposes distinct operations for different question types:

```
understand_project       → architecture overview, entry points
find_reusable_components → symbol reuse candidates
diagnose_bug             → call-graph and dependency evidence
get_change_impact        → affected symbols and risk
```

MCP makes those operations available as tools Copilot can invoke under the session's availability and approval policies. The advantage is not that MCP understands the repository — the indexer and retrieval engine do that work. MCP delivers requests and results.

**A standard interface instead of a custom protocol.**
MCP is an open standard for connecting agents to tools and data. Using it avoids designing a proprietary assistant-to-ContextProvider protocol. Compatible hosts can potentially reuse the server, though each host still needs configuration, compatibility checks, and approval.

**Separation between repository intelligence and the assistant.**
The intended architecture separates core intelligence from the integration adapter:

```
Core:
  Indexing → graph → retrieval → evidence formatting

Adapter:
  MCP request → core operation → MCP result
```

This keeps the repository-analysis service conceptually independent of Copilot's UI and provides a migration path: replace the adapter without rebuilding the analysis engine. Whether the current implementation fully maintains that separation requires source inspection.

### 4.3 Why the Alternatives Were Not a Complete Substitute

| Technique | Where it fits | Why it was not a complete substitute |
|---|---|---|
| Copilot instruction files | Describe project rules and preferred workflows | Instructions alone do not expose callable operations |
| Static architecture / context documents | Provide reviewed, reusable explanations | Do not perform task-specific retrieval; require manual maintenance |
| Manual copy or attachment | Let users review exactly what they share | Adds a manual step in place of an assistant-callable workflow |
| Built-in search / read tools | Inspect current source and verify findings | Do not automatically use ContextProvider's custom index |
| Native VS Code tools | Expose ContextProvider through the extension host | A strong alternative; tied to the VS Code extension surface |
| Custom HTTP service or CLI | Expose retrieval through a custom interface | Still requires an assistant integration and an approved execution path |

VS Code distinguishes built-in tools, MCP tools, and extension-contributed tools. MCP is one integration route, not the only route.

### 4.4 The Strongest Alternative

Because ContextProvider is already a VS Code extension, **native extension tools** deserve serious consideration. They integrate with the editor through the Language Model Tools API and do not require a separate MCP subprocess.

| Priority | Better-fitting direction |
|---|---|
| Standard tool service reusable across compatible hosts | MCP |
| Deep integration within the VS Code extension, no subprocess | Native extension tools |
| No approved automatic assistant integration | Local preview and explicitly approved manual sharing |

Neither MCP nor native tools removes the need to review source access, command execution, storage, and what content reaches the assistant.

### 4.5 What We Should Not Claim About MCP

MCP was not selected because it:

- Guarantees token savings.
- Guarantees faster answers.
- Forces Copilot to use ContextProvider.
- Makes retrieved source safe to share.
- Keeps the entire AI interaction local.

MCP servers can be local or remote, and Copilot invokes their tools subject to session policies. Those facts do not establish efficiency or security for a particular implementation. The savings claim must come from the benchmark — not the transport choice.

### 4.6 How to Explain the Decision to Your Manager or Security Team

> "We selected MCP as a standard interface for exposing ContextProvider's repository-analysis operations to the coding assistant. It supports on-demand retrieval and keeps the repository-intelligence service separate from the assistant integration.
>
> MCP was not selected as a security boundary or as proof of token savings. Native VS Code tools are a viable alternative for an editor-specific deployment. Given our organization's restrictions, we will use only an approved integration and retain the same core indexing and retrieval capabilities."

MCP was a reasonable choice for interoperability and tool access. It is not an indispensable requirement for ContextProvider. Your organization's approval constraints should guide the adapter you deploy.

---

## 5. Installation and Setup

### Requirements

| Requirement | Version |
|---|---|
| VS Code | 1.102.0 or newer |
| GitHub Copilot | Current release with Agent Mode and MCP support |
| Node.js (dev only) | 20+ |

### Install

1. Package the VSIX (see §12) or obtain a pre-built `contextprovider-1.0.0.vsix`.
2. In VS Code: **Extensions → ⋯ → Install from VSIX…** → select the file.
3. Open a trusted workspace folder.
4. On first activation, respond to the consent modal: **Enable for this workspace**, **Enable for all workspaces**, or **Not now**.
5. Indexing starts automatically after consent. Wait for the status bar to show the database icon.
6. Open Copilot Chat → **Agent mode** → **Configure tools** → enable ContextProvider tools.

### Managed workflow instructions (optional)

ContextProvider can add a managed block to `.github/copilot-instructions.md` that instructs Copilot to prefer ContextProvider tools. The sidebar shows an **Approve workflow instructions** button when setup is available. Only the managed block is modified; existing instructions are preserved.

---

## 6. Commands Reference

| Command | Palette Title | Description |
|---|---|---|
| `contextprovider.enableWorkspace` | ContextProvider: Enable for This Workspace | Grants workspace consent and starts indexing |
| `contextprovider.disableWorkspace` | ContextProvider: Disable for This Workspace | Revokes consent, stops indexing, unregisters MCP |
| `contextprovider.resetPermissions` | ContextProvider: Reset Permissions and Clear Index | Clears consent and local index data |
| `contextprovider.showIndexStatus` | ContextProvider: Show Index Status | Shows index state, file/symbol counts, last update |
| `contextprovider.rebuildIndex` | ContextProvider: Rebuild Index | Clears and re-scans the workspace |
| `contextprovider.openPanel` | ContextProvider: Open Context Provider Panel | Opens the sidebar panel |
| `contextprovider.checkMcpIntegration` | ContextProvider: Check Copilot MCP Integration | Refreshes and displays MCP registration status |
| `contextprovider.showLatestContextPack` | ContextProvider: Show Latest Context Pack | Shows the most recent context pack in the panel |
| `contextprovider.copyLatestContextPack` | ContextProvider: Copy Latest Context Pack | Copies the most recent context pack to clipboard |
| `contextprovider.validateProposedChanges` | ContextProvider: Validate Proposed Changes | Runs local architecture + typecheck/lint/test checks |
| `contextprovider.showTokenSavingsReport` | ContextProvider: Show Token Savings Report | Displays local aggregate metrics; offers JSON/CSV export |
| `contextprovider.runPerformanceBenchmark` | ContextProvider: Run Performance Benchmark | Runs synthetic local indexing/retrieval fixtures |
| `contextprovider.importBenchmark` | ContextProvider: Import Benchmark Data | Imports or manually enters A/B benchmark run data |

---

## 7. Configuration Reference

All settings are under the `contextprovider` namespace in VS Code settings.

| Setting | Type | Default | Description |
|---|---|---|---|
| `contextprovider.enabled` | boolean | `false` | Enables operation after consent. Setting this alone does not replace consent. |
| `contextprovider.logLevel` | enum | `info` | Output-channel log threshold: `error`, `warn`, `info`, `debug` |
| `contextprovider.telemetry.enabled` | boolean | `true` | Stores aggregate local usage metrics. Nothing is sent to external services. |
| `contextprovider.indexing.maxFiles` | integer | `20000` | Maximum files indexed. Hard cap: 100,000. |
| `contextprovider.indexing.maxFileSizeKb` | integer | `512` | Maximum file size to index (KiB). Hard cap: 10,240 KiB. |
| `contextprovider.indexing.includePatterns` | string[] | `[]` | Optional glob patterns that limit eligible files. |
| `contextprovider.indexing.excludePatterns` | string[] | `[]` | Additional glob patterns excluded from indexing. |
| `contextprovider.indexing.includeLockFiles` | boolean | `false` | Includes dependency lock files (e.g. `package-lock.json`). |
| `contextprovider.indexing.analysisConcurrency` | integer | `4` | Maximum concurrent file analyses. Hard cap: 4. |
| `contextprovider.indexing.maxSymbolsPerFile` | integer | `2000` | Symbol cap per file. The analyzer enforces 2,000 regardless. |

### Ignore files

ContextProvider respects `.gitignore` and `.contextproviderignore` at the workspace root and in nested directories. `.contextproviderignore` uses the same gitignore syntax:

```gitignore
# Example .contextproviderignore
private-data/
secrets/
**/*.generated.ts
local-only-config.json
```

After changing ignore rules, run **Rebuild Index**.

---

## 8. Benchmark and Metrics System

### 8.1 Operational Metrics

The sidebar **Usage summary → Retrieval activity** section shows measurements ContextProvider collects automatically from its own MCP operations:

| Metric | Source | Limitation |
|---|---|---|
| Recent MCP invocations | Count of identifiable execution records (last 200) | Only records with both `executionId` and `serverSessionId` are counted |
| Estimated returned context | Sum of `ceil(response bytes / 4)` heuristic tokens | Measures ContextProvider's JSON-RPC response only, not Copilot's total usage |
| Average retrieval time | Average `durationMs` across measured executions | Only executions with a completed duration are included |
| Timing coverage | Measured / total identifiable executions | Shows what fraction of calls have timing data |

**These metrics are not Copilot token usage.** They measure the size of ContextProvider's MCP responses, not the complete Copilot conversation, model input, reasoning, or billing data.

### 8.2 Benchmark Comparison Pipeline

The benchmark system compares GitHub Copilot usage with and without ContextProvider on matched tasks. The full pipeline:

```
Measurement source (manual entry or JSON file import)
       │
       ▼
Validated BenchmarkRun records  ──► Rejected records with reasons
       │
       ▼
Pair matching by pairId
       │
       ▼
Compatibility checks
  (assistant, model, repositoryId, taskId must match;
   different commits are flagged but not excluded)
       │
       ▼
computePairResult()
  inputTokensSaved = baseline.inputTokens − cp.inputTokens
  inputTokenReductionPercent = inputTokensSaved / baseline.inputTokens × 100
  taskTimeSavedMs = baseline.endToEndDurationMs − cp.endToEndDurationMs
       │
       ├──► Full A/B comparison (both sides measured)
       │        → savings percentage, timing delta
       │
       └──► Partial data (one side measured)
                → cpOnlyInputTokens, baselineOnlyInputTokens
                → cpOnlyDurationMs, baselineOnlyDurationMs
       │
       ▼
Aggregate across compatible pairs
  aggregateInputTokenReductionPercent =
    (Σ baseline.inputTokens − Σ cp.inputTokens)
    ─────────────────────────────────────────── × 100
              Σ baseline.inputTokens
       │
       ▼
BenchmarkComparison stored in benchmark-runs.json
       │
       ▼
Sidebar state via getBenchmarkComparison()
       │
       ▼
renderMetrics() in main.js → sidebar display
```

**BenchmarkRun record structure:**

Each record carries full identity, usage, timing, quality, and evidence fields. Required fields:

```json
{
  "schemaVersion": 1,
  "benchmarkId": "bench-1",
  "taskId": "explain-architecture",
  "pairId": "pair-1",
  "runId": "baseline-pair-1",
  "condition": "baseline",
  "assistant": "github-copilot",
  "repositoryId": "owner/repo",
  "repositoryCommit": "abc123",
  "model": "gpt-4o",
  "configurationId": null,
  "extensionVersion": null,
  "integration": "mcp-stdio",
  "timestamp": "2026-01-15T10:00:00.000Z",
  "inputTokens": 24500,
  "outputTokens": null,
  "cachedInputTokens": null,
  "tokenAccountingSemantics": null,
  "measurementSource": "User-entered measured usage",
  "measurementKind": "manual",
  "usageCoverage": "unknown",
  "endToEndDurationMs": null,
  "approvalWaitMs": null,
  "contextProviderRetrievalDurationMs": null,
  "indexState": "unknown",
  "outcome": "notReviewed",
  "acceptanceCriteria": null,
  "reviewerReference": null,
  "sourceReference": null,
  "limitations": "Manually entered; not automatically captured telemetry.",
  "collectionMethod": "manual"
}
```

### 8.3 Partial-Data Display

When a full A/B comparison is not yet possible — for example, when only the ContextProvider run has been recorded but no baseline exists yet — the sidebar displays whatever has been measured rather than "Not measured". This was implemented in response to real usage: the ContextProvider side has real measurements from MCP execution records while the baseline awaits a manual run.

**Input-token reduction display logic:**

| Data available | Sidebar shows |
|---|---|
| Both sides with `inputTokens > 0` | `N tokens saved (X% reduction)` or `N additional tokens (X% increase)` |
| ContextProvider side only | `~N tokens (ContextProvider response). Run baseline to compare.` |
| Baseline side only | `Baseline: N tokens. Add ContextProvider input tokens to compare.` |
| Neither side | `Add Copilot input token counts to both runs to calculate.` |

**Task completion time display logic:**

| Data available | Sidebar shows |
|---|---|
| Both sides with `endToEndDurationMs` | `N s faster (X% reduction)` or `N s slower (X% increase)` |
| ContextProvider side only | `ContextProvider: N s. Add baseline duration to compare.` |
| Baseline side only | `Baseline: N s. Add ContextProvider duration to compare.` |
| Neither side | `Add end-to-end duration to both runs to compare.` |

**Live MarketingHub benchmark state (session 2026-11-24):**

The ContextProvider run from execution `9996100c-969d-4dd0-b09f-85d675e8e9e0` produced these real measurements:

```
Benchmark               Imported comparison (1 pair)
Compared task/run count 1 comparable pair (2 total runs)
Input-token reduction   ~2473 tokens (ContextProvider response). Run baseline to compare.
Task completion time    ContextProvider: 66 s. Add baseline duration to compare.
Task success            0/1 passed (1 not reviewed)
```

The 2,473 tokens is the real measured ContextProvider MCP response size for the `understand_project` call on the MarketingHub 37-project .NET solution. The 66 seconds is the wall-clock task time observed in the session. Neither is a complete Copilot input-token count — that figure requires a real baseline run.

### 8.4 Collecting the First Comparison

#### Measurement gap

GitHub Copilot does not expose a supported per-task input/output token API to VS Code extensions or MCP servers. Manual entry is the reliable collection method available today.

#### Step-by-step procedure

**Run A — Baseline (without ContextProvider)**

1. Open a fresh Copilot Chat conversation. Do not reuse a previous session.
2. Disable ContextProvider MCP tools in the tool picker, or run `ContextProvider: Disable for This Workspace`.
3. Remove any ContextProvider workflow instruction from `.github/copilot-instructions.md` for this run.
4. Record the model and configuration you are using.
5. Send the task prompt. Continue through any follow-up exchanges required to complete the task.
6. At the end of the task, record:
   - Total input tokens (from Copilot's usage view if visible; otherwise record as unavailable)
   - End-to-end wall-clock time from first message to final answer
   - Outcome: did the response correctly address the task?
7. If token counts are unavailable, record `null` — do not substitute zero.

**Run B — ContextProvider**

1. Open a **new** fresh Copilot Chat conversation.
2. Enable ContextProvider and wait for indexing to finish.
3. Enable ContextProvider tools in the tool picker.
4. Use the **same task prompt** and the **same model** as Run A.
5. Record the same fields as Run A.
6. Also note: index state (warm/cold), ContextProvider retrieval duration from the sidebar.

**Import the results:**

1. Open Command Palette → **ContextProvider: Import Benchmark Data**
2. Select **Enter two summary values manually**
3. The workflow shows the most recent ContextProvider execution data before prompting, so you can see what was already measured.
4. Enter: baseline input tokens (from Run A), ContextProvider input tokens (from Run B), task name, assistant, model.
5. The sidebar updates immediately. Results persist to `benchmark-runs.json` and survive VS Code reload.

**For a JSON file import** (supports full schema including timing, outcome, and provenance):

1. Run **ContextProvider: Import Benchmark Data** → **Copy blank run template to clipboard**
2. Fill in both runs (baseline and contextprovider), save as `.json`
3. Run **Import Benchmark Data** → **Import benchmark JSON file** → select the file

**Single-pair result caution:**
> "Single-task comparison; not general evidence of overall savings."

This caution is shown automatically whenever only one pair is present.

---

## 9. Security and Privacy

### Data residency

| Data | Location | Leaves the machine? |
|---|---|---|
| Source files | Workspace (read transiently during indexing) | No — ContextProvider does not upload |
| Index (file metadata, symbols) | VS Code extension storage | No |
| Local metrics (aggregate counters) | VS Code extension storage | No |
| Benchmark run records | VS Code extension storage | No |
| Response previews | VS Code extension storage | No |
| Consent state | VS Code extension storage | No |
| MCP response content | Sent to VS Code, then to Copilot | Copilot controls this — outside ContextProvider |

### Consent model

```
contextprovider.enabled = false  (default)
         │
         ▼ First activation
   ┌──────────────────────────────────────┐
   │ Enable for this workspace            │ → workspace consent stored
   │ Enable for all workspaces            │ → global consent stored
   │ Not now (remembered for workspace)   │ → no indexing, no MCP
   └──────────────────────────────────────┘

Workspace trust required in all cases.
MCP server also verifies consent from local mcp-consent.json.
```

### What is stored in the index

- File metadata: workspace-relative and absolute paths, hashes, sizes, timestamps
- Structural records: symbol names, locations, signatures (redacted), import/export relationships
- Architecture rule definitions

**Not stored:** full source file contents, prompts, model outputs, Copilot conversation text.

### Redaction

Before any metadata or evidence is returned by an MCP tool:

- Common credential assignment patterns (`password =`, `api_key =`, etc.) are filtered
- Bearer tokens and JWTs are filtered
- Private key blocks (`-----BEGIN PRIVATE KEY-----`) are filtered
- Known API key formats are filtered

Redaction is heuristic and not a guarantee. Add sensitive paths to `.contextproviderignore` for hard exclusion.

### MCP tool security properties

- Tools are **read-only** with respect to workspace files.
- Tools do **not** provide shell execution or arbitrary file reads.
- All tool inputs are validated with bounded Zod schemas.
- All outputs are size-capped at 256 KiB.
- Path traversal is rejected; paths outside the workspace root are denied.
- Concurrency, timeout, and depth limits are enforced.

---

## 10. Language and Platform Support

### Structural analysis

| Language | Extensions | Symbols | References | Imports | Graph edges |
|---|---|---|---|---|---|
| TypeScript | `.ts`, `.tsx`, `.mts`, `.cts` | ✅ | ✅ | ✅ | ✅ |
| JavaScript | `.js`, `.jsx`, `.mjs`, `.cjs` | ✅ | ✅ | ✅ | ✅ |
| C# | `.cs` | ✅ | ✅ | — | ✅ |
| Other | Various | File metadata only | — | — | — |

### .NET project discovery

ContextProvider inspects indexed `.csproj`, `.sln`, and `.slnx` files for:
- Project references
- SDK type and output type indicators
- Bounded C# startup patterns (host construction, `Build()`, `Run()`, service registrations, route registrations)

This is syntactic metadata evidence, not MSBuild evaluation. Analyzed project counts and repository-wide coverage remain unknown unless all relevant files are indexed.

### Operating systems

ContextProvider runs on any OS supported by VS Code 1.102+ and Node.js. All file paths are normalized; path separators are handled cross-platform.

---

## 11. Known Limitations

| Area | Limitation |
|---|---|
| Retrieval | Built-in MCP backend uses lexical metadata ranking; `search_code.mode` does not select semantic retrieval |
| Language coverage | Full structural analysis for TypeScript/JavaScript and C# only |
| .NET discovery | No MSBuild evaluation; analyzed-project count unknown; unsupported .NET formats not distinguished from excluded paths |
| Multi-root workspaces | MCP activation uses the primary workspace folder only |
| Token measurements | Heuristic (`ceil(codepoints / 4)`); not a model tokenizer; not Copilot billing data |
| Benchmark collection | No supported per-task Copilot token export available; manual entry required |
| Benchmark comparison | Partial-data display available when only one side is measured; full percentage requires both sides |
| Graph completeness | Bounded by traversal depth and result limits; unresolved imports reduce coverage |
| Index freshness | Watcher-triggered incremental updates may fail silently; rebuild manually after ignore-rule changes |
| Large workspaces | Reconciliation still traverses and hashes all eligible files, even for unchanged files |
| Parsing performance | Synchronous parsing in extension host; a very complex file near the analyzer limit may briefly affect responsiveness |
| Semantic search | Local hashed n-gram vectors are not pretrained semantic embeddings |
| External integrations | GitHub, Azure DevOps, ServiceNow, cloud providers: not implemented in this release |
| MCP restrictions | Organization Copilot policies can block MCP tool registration; ContextProvider cannot override them |

---

## 12. Development Guide

### Prerequisites

- Node.js 20+
- VS Code 1.102+ (for the Extension Development Host)

### Setup

```sh
npm ci
```

### Available scripts

| Command | What it does |
|---|---|
| `npm run typecheck` | TypeScript type check (no emit) |
| `npm run compile` | Typecheck + esbuild bundle → `dist/` |
| `npm run watch` | Incremental esbuild watch |
| `npm test` | Vitest unit tests (all 230 tests) |
| `npm run test:watch` | Vitest in watch mode |
| `npm run benchmark` | Synthetic performance fixtures via Node.js |
| `npm run package` | Compile + `vsce package` → `.vsix` |

### Running locally

Press **F5** in VS Code to launch the Extension Development Host. The extension activates in the new window; use the Command Palette as normal.

### Project conventions

- **No VS Code imports in domain code:** `src/types.ts` has zero VS Code dependency. Analyzers, retrieval, telemetry, and benchmark modules import only Node.js built-ins and domain types.
- **Process boundaries via files:** the MCP subprocess communicates with the extension host only through extension-storage files. No in-process singleton crosses the boundary.
- **Atomic writes:** all persistence uses a write-to-temp + rename pattern.
- **Bounded everything:** file counts, symbol counts, response sizes, graph depth, concurrency, and timeouts all have hard caps.
- **No external telemetry:** `telemetry.enabled` controls local aggregate counters only.

### Test structure

```
test/
├── activation/          Consent, MCP lifecycle, managed instructions
├── analysis/            TypeScript/JavaScript/C# analyzers, graphs
├── benchmark/           BenchmarkStore, pair matching, partial-data fields (44 tests)
├── indexing/            Scanner, incremental updater, index store, file watcher
├── mcp/                 Server, tool handlers, response budget, previews
├── performance/         Synthetic performance fixtures
├── retrieval/           Keyword/symbol search, packer, intent classifier, budgeter
├── telemetry/           Metrics store, usage tracker
├── ui/                  Panel, message handler, evidence navigation
├── validation/          Validation workflow
├── extension.test.ts    Command constants, activation lifecycle
└── utilities.test.ts    Token estimation, errors, paths, redaction, hashing
```

All 230 tests are deterministic and synthetic. No live VS Code host, network, or real Copilot session is required.

---

## 13. Frequently Asked Questions

### 13.1 Manager / Leadership Questions

---

**Q: What does ContextProvider actually do for my team?**

A: It pre-indexes your codebase locally and feeds relevant, evidence-backed context to GitHub Copilot's Agent Mode automatically. Instead of developers manually attaching files or rephrasing questions until Copilot finds the right code, ContextProvider intercepts the tool call and returns the right symbols, architecture relationships, test coverage, and plans from the local index. The intent is to reduce the number of model calls needed to answer codebase-specific questions and improve answer accuracy.

---

**Q: Why was MCP chosen as the integration method?**

A: MCP is an open standard that lets Copilot call ContextProvider's retrieval operations on demand during a conversation. The alternative would have been designing a proprietary protocol or exposing ContextProvider only through the sidebar. MCP makes the capabilities callable rather than just visible.

That said, MCP was not the only option. VS Code also supports native extension-contributed tools through the Language Model Tools API, which would not require a separate subprocess. Given any organization-level restrictions on MCP, native tools are a viable alternative that reuses the same indexing and retrieval engine. See §4 for the full reasoning.

---

**Q: What evidence do we have that it actually saves tokens or improves productivity?**

A: Real ContextProvider measurements exist from the MarketingHub workspace: the `understand_project` tool delivered ~2,473 response tokens in 7.5 seconds during an 11-step, 1-minute-6-second Copilot session. That is the ContextProvider contribution to one task. A full comparison requires a matched baseline run (same task, same model, ContextProvider disabled) to calculate a percentage difference. That baseline has not been collected yet. See §8.4 for the exact procedure.

---

**Q: Can we quantify the ROI?**

A: Not yet from first principles. Token measurements from GitHub Copilot are not currently exposed as a per-task API. Even when manual measurements are available, do not convert token differences to money without verified, applicable billing rates and cache-token accounting. The benchmark methodology explicitly prohibits that claim. The savings claim must come from the benchmark, not from MCP transport choice or response-size estimates.

---

**Q: What is the deployment model? Does it require infrastructure?**

A: No infrastructure. ContextProvider is a VS Code extension installed per developer. There is no server, no cloud component, and no data pipeline. The only requirement is VS Code 1.102+ with Copilot and the installed `.vsix`.

---

**Q: Is consent required for every developer?**

A: Yes. Each developer must explicitly consent in their own VS Code instance (per-workspace or globally). `contextprovider.enabled = false` by default. Setting the config key alone does not replace consent; the permission modal must be accepted.

---

**Q: What happens if a developer declines consent?**

A: Nothing is indexed. The MCP server is not registered. Copilot operates without ContextProvider context. The developer can re-enable at any time using the Enable command.

---

**Q: Can organization policy prevent it from working?**

A: Yes. GitHub Copilot organization policies can restrict which MCP tools are available in Agent Mode. ContextProvider cannot override those policies. The sidebar shows the registration state and any policy-related block reason. If MCP is blocked organization-wide, native VS Code extension tools are the alternative path.

---

**Q: Does it support mono-repos or multi-root workspaces?**

A: MCP activation uses the primary workspace folder in a multi-root workspace. Other roots are not indexed. This is a known limitation of the current release.

---

**Q: What languages does it support?**

A: Full structural analysis (symbols, references, import graphs, call graphs) for TypeScript, JavaScript, and C#. Other file types are indexed as metadata (file name, path, hash, size) but do not receive symbol or relationship analysis.

---

**Q: What is the performance impact on the developer's machine?**

A: Synthetic benchmark results for this repository (run with `npm run benchmark`):

| Scenario | Initial index (ms) | Incremental (ms) | Retrieval (ms) | Pack generation (ms) |
|---|---|---|---|---|
| 100 files | <100 | <20 | <5 | <5 |
| 1,000 files | ~200 | ~50 | <5 | <5 |
| 5,000 files | ~1,000 | ~200 | <5 | <5 |

Indexing runs in the background. Concurrency is capped at 4 analyzers. The extension enforces file count (20,000 default), file size (512 KiB default), and symbol (2,000 per file) limits. Real repository performance depends on file count, file sizes, and language mix.

---

**Q: Does the benchmark system compare ContextProvider vs. Kiro?**

A: No. Each benchmark record carries an `assistant` field that identifies the target AI assistant. Kiro is the tool used to implement and maintain this extension; it is not a benchmark subject. Any benchmark comparing GitHub Copilot must use real GitHub Copilot sessions. Never combine different assistants into one comparison.

---

**Q: What does the sidebar show before a baseline run is collected?**

A: It shows whatever has been measured. With real ContextProvider execution data but no baseline yet, you see: `~2473 tokens (ContextProvider response). Run baseline to compare.` and `ContextProvider: 66 s. Add baseline duration to compare.` rather than "Not measured". The partial measurements are real; the comparison requires the baseline to complete.

---

### 13.2 Engineering Questions

---

**Q: How does the sidebar get updated after an MCP tool call?**

A: The MCP server subprocess writes metrics and preview artifacts to extension-storage files. The extension host watches that directory. When new files appear, it reads them and posts updated state to the webview. There is no in-process event crossing the process boundary — only file I/O.

---

**Q: Why is there a separate subprocess for the MCP server?**

A: VS Code's MCP definition provider model requires a separate server process that communicates with VS Code over stdio JSON-RPC. The extension host registers the subprocess definition; VS Code spawns it on demand when Copilot needs to call a tool. The two processes share state only through files in extension storage.

---

**Q: What prevents the MCP server from being called without user consent?**

A: Two independent consent checks: (1) the extension host only registers the MCP provider after consent is confirmed; (2) the MCP subprocess independently reads `mcp-consent.json` from extension storage and denies all tool calls if consent is absent.

---

**Q: What do the `cpOnlyInputTokens` and `cpOnlyDurationMs` fields in `BenchmarkComparison` represent?**

A: These fields surface partial measurements when only one side of a pair has data, so the sidebar can show something useful instead of "Not measured". `cpOnlyInputTokens` holds the sum of `inputTokens` across ContextProvider runs that have that field set, regardless of whether the matching baseline also has it. `cpOnlyDurationMs` holds the average `endToEndDurationMs` for ContextProvider runs. These values enable the partial-data display described in §8.3. When both sides have data, the full comparison takes precedence and these fields are supplementary.

---

**Q: Why does the benchmark use `null` instead of `0` for missing values?**

A: Per the measurement rules: "A blank or unavailable value is unknown, never zero." A missing token count means no measurement was taken; fabricating zero would make an incomplete run appear to have zero usage, which is misleading in both directions.

---

**Q: How does pair matching work?**

A: Pairs are matched by `pairId`. For a valid pair, both a `baseline` and a `contextprovider` run must share the same `pairId`, `taskId`, `assistant`, `model`, and `repositoryId`. Different repository commits are flagged but not excluded. Different assistants or models produce separate, incompatible groups.

---

**Q: What happens if I import data with a duplicate `runId`?**

A: The first occurrence is kept; subsequent duplicates are excluded and the reason is recorded in `excludedReasons`. The comparison is recalculated over the deduplicated set.

---

**Q: Can I replace a previous benchmark import?**

A: Yes. Import again with corrected data. The entire stored set is replaced when at least one valid run is accepted. If all runs are rejected, the previous valid data is preserved.

---

**Q: How do I add a new MCP tool?**

A: Add a handler file to `src/mcp/tool-handlers/`, register it in `src/mcp/mcp-tool-registry.ts`, add its Zod schema to `src/mcp/tool-schemas.ts`, and add the tool name to the `TOOL_NAMES` set in `src/telemetry/local-metrics-store.ts`. The tool name string is a stable external contract — changing it is a breaking change.

---

**Q: How do I add support for a new language?**

A: Implement a class that conforms to the `LanguageAnalyzer` interface, register it in `src/analysis/analyzer-factory.ts`, and add tests. The indexing pipeline calls the factory per file; no other changes are required for basic analysis.

---

### 13.3 Security and Compliance Questions

---

**Q: What data leaves the developer's machine?**

A: ContextProvider itself sends no data externally. When Copilot Agent Mode calls a tool, VS Code passes the MCP response (bounded metadata and evidence) to the Copilot service. What the Copilot service does with that data is governed by GitHub's Copilot privacy policy, not ContextProvider.

---

**Q: Does it log source code or file contents?**

A: No. The metrics event model has no fields for source text, prompts, or file paths. The local metrics file stores only counters, durations, and opaque identifiers. Response preview files store bounded summary text and evidence references; context-pack previews store bounded, redacted pack content.

---

**Q: What secrets protection does it provide?**

A: Heuristic redaction before persisting or returning any metadata/evidence (credential assignments, bearer tokens, JWTs, private-key blocks, known API key patterns). `.gitignore` and `.contextproviderignore` provide hard file-level exclusions. The scanner also rejects unsafe paths and symlinks pointing outside the workspace.

---

**Q: Can it access files outside the workspace?**

A: No. The scanner enforces that all traversed paths resolve within the workspace root. Symlinks outside the workspace are rejected. The MCP server enforces the same constraint on evidence paths.

---

**Q: Does it store absolute paths?**

A: Yes, locally in the index (required for opening files). Absolute paths are not included in MCP responses; evidence references use workspace-relative paths. Benchmark records use a `repositoryId` field (e.g. `MarketingHub`) rather than absolute paths.

---

**Q: Is there an audit trail of consent decisions?**

A: Consent state is persisted in VS Code's workspace and global state storage. Changes are logged to the ContextProvider output channel at `info` level. There is no external audit log.

---

**Q: What is the threat model?**

A: Protected assets: source code, secrets, workspace paths, local index data, usage metrics. Assumed trusted: the VS Code host process and the operating-system account. Outside the guarantee: a compromised host/account, malicious peer extension that can read extension storage, secrets that evade heuristic redaction. See `docs/security.md` for details.

---

**Q: Is it compliant with organization-managed GitHub Copilot policies?**

A: ContextProvider cannot override Copilot organization policies. If policy blocks MCP tool registration, the sidebar shows the block reason. No attempt is made to circumvent restrictions. If MCP is restricted, native VS Code extension tools (§4.4) are the approved alternative path.

---

### 13.4 Operations and Support Questions

---

**Q: The index is empty or not updating — what do I check?**

1. Verify workspace trust is granted.
2. Verify ContextProvider is enabled (`contextprovider.enabled = true` and consent granted).
3. Check include/exclude patterns and file size/count limits in settings.
4. Check `.gitignore` and `.contextproviderignore` for unintentional exclusions.
5. Run **ContextProvider: Rebuild Index**.
6. Check the ContextProvider output channel (View → Output → ContextProvider) for errors.

---

**Q: Copilot says no MCP tools are available — what do I check?**

1. Verify VS Code is 1.102+.
2. Verify indexing completed (sidebar shows a file count > 0).
3. Run **ContextProvider: Check Copilot MCP Integration** — it shows the registration state and any error.
4. Check whether organization policy is blocking MCP providers. If it is, see §4.4 for the native tools alternative.
5. Reload the VS Code window and try again.

---

**Q: The permission modal does not appear — how do I re-enable?**

A: "Not now" is remembered per workspace. Run **ContextProvider: Enable for This Workspace** from the Command Palette, or use **Reset Permissions and Clear Index** to start fresh.

---

**Q: The benchmark section shows partial values instead of a comparison — is something broken?**

A: No. Partial values are correct behavior. `~2473 tokens (ContextProvider response). Run baseline to compare.` means the ContextProvider side has been measured from real execution data, and the baseline (same task without ContextProvider) has not yet been run. Run the baseline task, then use **ContextProvider: Import Benchmark Data → Enter two summary values manually** to complete the pair.

---

**Q: Validation reports "unavailable" for every check — why?**

A: Validation detects tools that are installed locally (tsc, eslint, dotnet). If none are found, all checks are skipped/unavailable. Install the relevant project tools and retry. Validation does not install dependencies.

---

**Q: The token savings report shows "Not available" — is something broken?**

A: No. "Not available" means no comparable A/B benchmark data has been imported. The operational metrics (MCP invocations, estimated returned context, retrieval time) are collected automatically. Benchmark comparisons require a separate import step — see §8.4 and **ContextProvider: Import Benchmark Data**.

---

**Q: How do I export metrics for a report?**

A: Run **ContextProvider: Show Token Savings Report**. After the report appears in the output channel, choose **Export as JSON** or **Export as CSV** in the Quick Pick. The file contains only aggregate counters; it does not include source text, prompts, or file paths.

---

**Q: How do I completely remove all stored data?**

A: Run **ContextProvider: Reset Permissions and Clear Index**. This clears the index and resets consent. Benchmark data can be cleared separately via **ContextProvider: Import Benchmark Data → Clear stored benchmark data**, or by deleting `benchmark-runs.json` from VS Code extension storage.

---

**Q: How do I find the extension storage directory?**

A: The path is OS-dependent:
- **Windows:** `%APPDATA%\Code\User\workspaceStorage\<hash>\your-publisher-id.contextprovider\`
- **macOS:** `~/Library/Application Support/Code/User/workspaceStorage/<hash>/…`
- **Linux:** `~/.config/Code/User/workspaceStorage/<hash>/…`

The hash corresponds to the workspace. Use **Show Index Status** to identify the active workspace, then find the matching folder.

---

**Q: What does "Single-task comparison; not general evidence of overall savings" mean?**

A: One A/B task pair verifies that the import → calculation → display pipeline works, but it cannot establish that ContextProvider generally reduces token usage across all tasks or repositories. The methodology requires multiple independent tasks, repeated runs, and consistent conditions. See `docs/benchmarks/methodology.md`.

---

## 14. Appendix — File Map

```
ContextProvider/
│
├── PROFESSIONAL_README.md          This document
├── README.md                       Original quick-start README
├── package.json                    Extension manifest, 13 commands, settings, scripts
├── tsconfig.json                   TypeScript configuration
├── esbuild.js                      Bundle script (extension + MCP server + benchmark)
│
├── src/
│   ├── extension.ts                VS Code activation entry point
│   ├── constants.ts                All string constants and numeric limits
│   ├── types.ts                    Domain types (no VS Code dependency)
│   ├── activation/                 Consent, MCP lifecycle, status bar, instructions
│   ├── analysis/                   TypeScript/JavaScript/C# analyzers, graphs
│   ├── benchmark/
│   │   └── benchmark-store.ts      A/B benchmark schema, storage, pair matching,
│   │                               partial-data fields (cpOnly/baselineOnly),
│   │                               comparison calculation
│   ├── commands/
│   │   └── command-registry.ts     13 contributed commands including importBenchmark
│   ├── indexing/                   Scanner, incremental updater, index store, watcher
│   ├── mcp/                        MCP subprocess, 10 tool handlers, response budget
│   ├── performance/                Synthetic benchmark fixtures
│   ├── retrieval/                  Keyword/symbol/graph/semantic search, packer, ranker
│   ├── telemetry/                  Local metrics store, usage tracker, opt-out facade
│   ├── ui/                         Panel, webview HTML, message handler, evidence nav
│   ├── utils/                      Tokens, paths, logger, errors, hash, redaction
│   └── validation/                 Git diff, architecture check, typecheck/lint/test
│
├── resources/
│   └── webview/
│       ├── index.html              Sidebar HTML (CSP, nonces, benchmark hint text)
│       ├── main.js                 Sidebar JS: render, benchmark partial-data display,
│       │                           activity, full/partial token and timing branches
│       └── styles.css              VS Code theme-variable styles
│
├── test/
│   ├── benchmark/
│   │   └── benchmark-store.test.ts 44 tests: pair matching, calculations, partial-data
│   │                               fields, validation, negative savings, all edge cases
│   ├── telemetry/                  Metrics store and usage tracker tests
│   ├── ui/                         Panel and message handler tests
│   └── ...                         (all other test modules)
│
├── docs/
│   ├── architecture.md             Architecture narrative
│   ├── user-guide.md               End-user instructions
│   ├── security.md                 Security and privacy model
│   ├── limitations.md              Known limitations
│   ├── roadmap.md                  Planned future work
│   └── benchmarks/
│       ├── methodology.md          Measurement rules and accounting
│       ├── runbook.md              Step-by-step benchmark collection procedure
│       ├── tasks.md                Five pilot task specifications
│       ├── results.csv             A/B run record store
│       ├── report.md               Summary report template
│       ├── manager-summary.md      Manager-facing summary template
│       └── marketinghub-benchmark-runs.json
│                                   Real ContextProvider measurements from the
│                                   MarketingHub session (2026-11-24); baseline pending
│
└── dist/
    ├── extension.js                Bundled extension host code (~4.1 MB)
    ├── mcp-server-entry.js         Bundled MCP subprocess
    └── performance-benchmark.js    Bundled standalone benchmark
```

---

*Document reflects ContextProvider v1.0.0 as of 2026-11-25. All architecture descriptions are derived from the actual implementation. Benchmark values from the MarketingHub session are real measurements; the comparison is pending a baseline run. For questions about this document, refer to the source modules cited in each section.*
