# Security and privacy

## Local-first data flow

ContextProvider requires VS Code workspace trust and stored consent before indexing and MCP registration. Scanning, hashing, parsing, index persistence, retrieval, and metrics run locally. ContextProvider contains no source-code upload path or external provider implementation.

When Copilot invokes an MCP tool, selected metadata/evidence is returned to VS Code and may then be used by Copilot according to the user's Copilot configuration. ContextProvider cannot control or promise what the Copilot service does with context it receives.

## What is indexed and stored

`index.json` in VS Code extension storage stores eligible file metadata (including workspace-relative and absolute paths), hashes, and supported-language structural records: symbol names/locations, redacted signatures/documentation, references, imports/exports, and graph/index metadata. Full source files are not retained by the scanner or index store. TypeScript/JavaScript and C# have structural analyzers; other detected file types may have metadata only.

Local extension storage also holds consent/index-completion state, aggregate metrics, and bounded latest-response artifacts. Metrics include counters, durations, index size, tool names/status, opaque execution/session identifiers, a hashed protocol request ID and workspace identifier, serialized response size/token estimates, result counts, index revision, and truncation state. The metrics event model has no fields for source text, prompts, or file paths. General MCP response previews store only a bounded summary and evidence references; context-pack previews additionally store the bounded, redacted context-pack content locally. The MCP process currently does not configure the optional retrieval cache.

## What Copilot can receive

MCP tools return bounded metadata, paths/line references, and task-oriented context packs made from those evidence references. They do not read and return full source files. Tool inputs and outputs are validated, results are redacted, and response size is capped. Tool contracts are listed in [architecture](architecture.md).

## What ContextProvider does not upload

ContextProvider itself does not upload source code, index files, prompts, secrets, or telemetry. Git metadata uses a local fixed-argument `git` process. The default semantic embedding provider is local; no cloud embedding or external repository provider is shipped. These statements do not cover the separate Copilot service after it receives MCP results.

## Redaction and exclusions

The scanner applies root and nested `.gitignore` and `.contextproviderignore` rules, configured include/exclude patterns, built-in excluded directories, sensitive-path filters, binary detection, file-count and size caps, and lock-file exclusion by default. It rejects unsafe paths/symlinks and paths resolving outside the workspace.

Redaction heuristics target common credential assignments, bearer tokens, JWTs, private-key blocks, and known key formats before selected metadata/results are persisted or returned. Redaction is not a guarantee: unusual, encoded, or custom secrets may evade detection. Add custom sensitive paths to `.contextproviderignore` or the exclude setting.

## Consent and MCP permission model

- `contextprovider.enabled` defaults to false. Setting it true does not replace consent.
- Consent may be granted for the workspace or all workspaces. “Not now” is remembered for that workspace; use Enable or Reset Permissions to change the choice.
- Untrusted workspaces cannot be indexed or served.
- The MCP provider is registered only after consent and index readiness; the child server also checks a local consent marker.
- Tools are read-only with respect to workspace files and do not provide shell/command execution or arbitrary file reads.
- Validation can run local project commands only after the user approves applicable build/test prompts.

## Threat model and limitations

Protected assets are source code, secrets, workspace paths, local index data, and usage metrics. Workspace files and tool messages are treated as untrusted; paths, message sizes, schemas, result sizes, traversal depth, concurrency, and timeouts are bounded. The design assumes the VS Code host and operating-system account are trusted. A compromised host/account, malicious peer extension, and secrets that evade heuristics are outside the guarantee.

The index contains absolute paths locally. MCP output uses workspace evidence and bounded context-pack content, not complete source files. Existing indexes created before changed exclusions/redaction may need a rebuild. After consent and workspace trust checks, the debounced workspace watcher queues bounded create/change/delete/rename updates through the incremental updater; unchanged files are not reanalyzed. Extension-storage watching separately refreshes sidebar state from MCP subprocess artifacts. Copilot-side model transmission is outside ContextProvider's control.
