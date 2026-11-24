# ContextProvider architecture

## Boundaries and responsibilities

- `src/extension.ts`, `src/activation/`: VS Code activation, workspace trust, consent, MCP provider registration, and index lifecycle.
- `src/commands/`: registers the contributed commands and delegates to activation/UI services.
- `src/indexing/`: scans eligible files, hashes content, reconciles changed/deleted files, and persists the local JSON index.
- `src/analysis/`: TypeScript/JavaScript and C# structural analyzers, import resolution, symbol extraction, and dependency/call graphs.
- `src/retrieval/`: local keyword/symbol/semantic primitives, relevance ranking, token budgets, and context-pack formatting. Not every primitive is wired into the built-in MCP backend.
- `src/mcp/`: stdio JSON-RPC server, input/output schemas, local index backend, bounded .NET project discovery, and ten fixed tool handlers.
- `src/ui/` and `resources/webview/`: accessible sidebar status, activity, evidence navigation, validation report, and response/context-pack previews.
- `src/validation/`: changed-file discovery, architecture checks, local typecheck/lint/test/build detection, and command execution with explicit approval for tests and builds.
- `src/telemetry/`: aggregate local metrics and token-savings report.
- `src/performance/`: bounded synthetic local benchmark workloads.

Domain contracts are in `src/types.ts`. VS Code-facing code is concentrated in activation and UI; analyzers and retrieval logic consume typed domain records.

## End-to-end data flow

1. VS Code checks workspace trust and obtains workspace/global consent.
2. The scanner traverses the primary workspace folder, applying built-in exclusions, `.gitignore`, `.contextproviderignore`, user globs, file-count/size limits, binary checks, and path safety checks.
3. Eligible content is hashed locally. Supported analyzers read source text transiently and produce symbols, references, imports/exports, and graph records.
4. `IncrementalUpdater` compares path/hash/mtime against the current index, analyzes changed files with bounded concurrency, removes deleted records, and commits batches atomically. After consent, the activation connects the existing debounced workspace watcher to this updater; bursts are coalesced, and watcher-triggered updates do not show a progress notification for every save.
5. After indexing is ready, VS Code registers the MCP definition provider. The MCP subprocess reads the local index when Copilot calls a tool.
6. Inputs are validated; consent, index readiness, timeout, cancellation, and concurrency limits are checked. Tool responses are redacted and schema/size validated.
7. Task-oriented handlers convert returned evidence references to a compact context pack and include it in their MCP response.

The activation watches its extension-storage directory to refresh sidebar status from shared local files written by the MCP subprocess. A separate workspace watcher is active only while consent, workspace trust, and the extension setting permit indexing. It queues bounded create/change/delete/rename batches and runs the existing incremental scan; unchanged files are hashed for reconciliation but are not reanalyzed. Manual rebuild remains available.

## Index schema and persistence

The versioned `index.json` snapshot contains `metadata` and tables for:

- `files`: workspace and absolute paths, file name/extension/language, content hash, size, timestamps, and generated-file flag.
- `symbols`: names, locations, language/kind, signatures/documentation summaries, export/access metadata, and dependencies.
- `references`, `imports`, `exports`.
- `dependencyEdges`, `callEdges`.
- `architectureRules`, `testRecords`, `documentation`, and `gitHistory`.

The scanner does not persist full source files. Index writes use bounded batches and atomic replacement. Deserialization applies schema, size, table-count, and key checks; corrupt snapshots can be quarantined and rebuilt. The index is stored in VS Code extension storage, not inside the repository.

`understand_project` inspects indexed `.csproj`, `.sln`, and `.slnx` metadata locally. It distinguishes project paths discovered from solutions, indexed project metadata, solution membership, and verified versus candidate startup observations. Analyzer completion per file is not persisted, so analyzed-project counts remain unknown; indexed C# files or symbols are reported only as evidence. Bounded startup patterns identify observed web, health-endpoint, worker, and executable evidence with narrow line references. The existing `health-endpoint-host` role means that only health routes were recognized in the inspected startup source; it does not establish that no other routes are registered elsewhere. Primary-host selection is not assessed, so no host is selected based on project count or bounded source evidence. Project references and observed host construction/build/run, route, service, and persistence registrations cite bounded metadata or source lines. This is syntactic evidence, not MSBuild evaluation. Unsupported metadata present in the index is listed; excluded paths and initial-scan truncation are not persisted, so repository-wide project coverage remains unknown. If C# is indexed without project metadata, the response does not claim zero projects and recommends checking exclusions and rebuilding.

## Language analyzer model

The built-in activation dispatches TypeScript/JavaScript files to `TypeScriptAnalyzer` and `.cs` files to `CSharpAnalyzer`. Both parse locally and retain structural records rather than complete source text; each has a 2,000-symbol cap per file and a source-size bound. The scanner recognizes additional file extensions for metadata, but that does not imply structural analysis for those languages.

## Retrieval and context packs

The repository includes lexical, symbol, graph, local hashed-vector, ranking, budget, and packing components. The default MCP backend currently ranks indexed symbol/file metadata lexically; it does not connect the `search_code.mode` field to separate hybrid/semantic implementations. Task tools combine bounded evidence and constraints and pack that evidence locally.

Context-pack rendering includes task, intent, architecture summary, reusable components, relevant symbols, constraints, relevant tests, plan/diagnosis, evidence excerpts, and next actions. The packer enforces candidate and token limits. The task-oriented MCP tools return pack text in the response's `data.context` field. A successful response writes a bounded local preview; context-pack previews retain the pack content, while general tool-response previews contain only summary and evidence metadata. Activity, metrics, and previews correlate by a unique opaque execution ID and index revision; the protocol request ID is a separate hashed metric field, and legacy records without these fields remain unknown. Pack-token estimates, full serialized-response byte/token measurements, and filtered preview-excerpt token estimates are distinct. The panel chooses the newer preview and refreshes from the shared files without an in-memory cross-process singleton.

Architecture briefs keep documentation-described claims separate from code-observed evidence, use explicit unknowns for unresolved relationships, and label file-path-derived symbol/dependency groups as technical diagnostics rather than domain modules. Symbol ranges are reported as locations; narrow project-reference and host-registration lines are used when they directly support a relationship. Evidence order prioritizes host and project-reference claims before documentation and technical groupings.

## MCP contracts

The fixed tool names are `search_code`, `get_symbol_graph`, `get_architecture_rules`, `find_reusable_components`, `find_similar_implementations`, `find_test_evidence`, `understand_project`, `plan_feature`, `diagnose_bug`, and `get_change_impact`.

Inputs are validated with bounded Zod schemas. The response envelope has `summary`, `evidence`, `constraints`, `nextBestActions`, and `data`; it is capped at 256 KiB. JSON-RPC frames are also bounded. Responses are measured after budgeting as complete serialized JSON-RPC objects (excluding the stdio newline). Metrics keep a unique opaque execution ID, a hashed protocol request ID, a random server-session ID, workspace identity, tool/status/timing, response size and token estimates, result count, index revision, and truncation state; prompts and response content are not included. The sidebar correlates previews to activity by execution ID, labels legacy correlation as unknown, and writes newer preview timestamps monotonically so a late response cannot replace a newer one. Evidence is grouped and initially bounded; detailed identities and estimator metadata are collapsed diagnostics. Tool names, schemas, and envelope fields are stable contracts; this release does not add provider integrations.

## Future extension seams

Existing local seams include `IndexStore`, `LanguageAnalyzer`/`AnalyzerFactory`, `McpToolBackend`, and `EmbeddingProvider`. These are implementation boundaries, not shipped external integrations. Any future provider would require a separately reviewed consent, privacy, and data-flow design; no GitHub, Azure DevOps, or ServiceNow provider is implemented.

## Testing strategy

Vitest covers consent/activation, scanners and incremental updates, analyzer outputs, graph behavior, MCP schemas/server/handlers, retrieval and packing, telemetry, UI, and validation. Synthetic performance fixtures cover 100/1,000/5,000 files, large and many-small-file cases, deep graphs, rapid watcher changes, retrieval/packing timings, and unchanged incremental updates.
