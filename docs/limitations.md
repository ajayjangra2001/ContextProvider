# Known limitations

## Language coverage

Structural analysis is implemented for TypeScript/JavaScript and C#. Other file types may be recognized and indexed as file metadata, but do not receive the same symbol/reference analysis. Files outside include patterns, over configured limits, excluded paths, binaries, or files beyond the file-count limit are not indexed.

## Retrieval and semantic search

The repository contains local keyword, symbol, graph, ranking, and hashed-vector components. The built-in MCP backend currently ranks indexed file/symbol metadata lexically; the `search_code.mode` input does not select different retrieval implementations. Hashed n-gram vectors are not pretrained semantic embeddings. Returned evidence is metadata, not source excerpts.

## Graph analysis

Graphs are derived from supported analyzer records and are bounded by graph, traversal-depth, and result limits. Unresolved imports/references and unsupported-language analysis reduce graph completeness. Graph results are evidence, not a proof of every runtime dependency or call path.

## .NET project discovery

Architecture discovery recognizes indexed `.csproj`, `.sln`, and `.slnx` files, direct `ProjectReference` elements, selected SDK/output-type indicators, and bounded C# startup patterns. It does not evaluate MSBuild imports, conditions, generated properties, or every solution format. Top-level statements are inspected for host construction/build/run patterns but are not represented as a complete call graph. A host-construction call alone is a candidate, not a verified startup. The persisted index does not record per-file analyzer completion, excluded paths, or initial-scan truncation, so analyzed-project counts and repository-wide project coverage cannot be asserted. If C# files are indexed without project metadata, discovery reports coverage as unknown; exclusions and unsupported layouts cannot be distinguished without inspecting local workspace settings.

## Large repositories and updates

File count, file size, symbol count, graph size, concurrency, batch size, and token budgets are bounded. With consent, a debounced workspace watcher triggers incremental reconciliation; eligible files are still traversed and hashed to detect changes, while unchanged files avoid analyzer work. Parsing is synchronous in the extension host, so a complex file near the analyzer limit may briefly affect responsiveness.

## MCP tools

MCP requires VS Code 1.102+, trust, consent, and a ready index. Responses are bounded and omit full source files, although task-oriented responses may include bounded excerpts in context packs. The MCP backend reads a single workspace index; multi-root activation currently uses the primary workspace folder. Latest successful response and context-pack previews are available in the sidebar; the named show/copy context-pack commands require a generated pack. MCP search's mode input does not currently change its lexical ranking behavior.

## Project types and automatic updates

ContextProvider is not a project build system and does not provide complete language-server or compiler semantics. Watcher events are coalesced and bounded; a failed watcher-triggered update is logged and may require a manual rebuild. Validation only runs tools detected locally and requires approval for applicable tests/builds.

## Token savings

Token estimates use a deterministic heuristic and are not exact tokenizer or billing measurements. MCP returned-token estimates measure the complete serialized ContextProvider JSON-RPC response. Comparative baseline/optimized savings are recorded only when explicit comparable request metrics are supplied; zero-baseline requests and legacy data without a recoverable comparison are excluded. The extension does not instrument every Copilot conversation.

## External integrations

GitHub, Azure DevOps, ServiceNow, cloud providers, and external embedding services are not implemented. Future work would require a separate consent and privacy review; these are not promised features of this release.
