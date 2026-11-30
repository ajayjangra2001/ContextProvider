# ContextProvider

ContextProvider is a local-first VS Code extension that indexes workspace metadata and exposes compact, evidence-backed context to GitHub Copilot through VS Code's MCP integration. It is designed to help Copilot find relevant symbols, files, tests, and relationships without sending the repository to a ContextProvider service.

## What it does

- Builds a local index of file metadata and, for TypeScript/JavaScript and C#, structural analysis records.
- Provides bounded MCP search, graph, architecture, test, and task-oriented tools to Copilot Agent Mode.
- Produces compact context packs inside task-oriented MCP responses.
- Offers local index status, validation, token-savings reporting, and synthetic performance benchmarking.

ContextProvider does not include GitHub, Azure DevOps, ServiceNow, or other external data-source integrations. The built-in MCP backend uses lexical matching over indexed metadata; the exposed search `mode` is currently not used to select a different algorithm.

## Requirements and installation

- VS Code `1.102.0` or newer with MCP extension-provider support.
- GitHub Copilot Chat for Copilot Agent Mode integration.

Install the packaged `.vsix` using **Extensions: Install from VSIX...**. The VS Code Marketplace publisher ID is `ajayjangra2001`; Marketplace publication requires that publisher account to be registered and controlled by the release owner.

## First use

1. Open a trusted workspace folder in VS Code.
2. On first activation, choose **Enable for this workspace**, **Enable for all workspaces**, or **Not now** in the permission modal.
3. If enabled, indexing starts and VS Code registers the MCP provider once the index is ready.
4. Open Copilot Chat in **Agent** mode and enable the ContextProvider tools in the tool picker.

Setting `contextprovider.enabled` to `true` alone does not grant consent. See the [user guide](docs/user-guide.md) for the full setup and troubleshooting steps.

## How it works

The extension scans locally, applies ignore and size/count limits, hashes eligible files, and runs its built-in analyzers. The index is stored under VS Code extension storage. MCP tools read that local index and return bounded, redacted metadata and evidence references; they do not return full file contents. Task-oriented tools pack indexed evidence into a compact `data.context` response field.

The VS Code MCP server process is launched on demand. ContextProvider itself has no source-code upload path. Copilot may transmit selected tool results to a model according to the user's Copilot configuration; that behavior is controlled by Copilot, not this extension.

## Commands

| Command | Purpose |
|---|---|
| ContextProvider: Enable for This Workspace | Grant workspace consent and enable indexing/MCP |
| ContextProvider: Disable for This Workspace | Revoke workspace consent and disable MCP |
| ContextProvider: Reset Permissions and Clear Index | Reset consent and clear local index data |
| ContextProvider: Show Index Status | Show consent/index/MCP status |
| ContextProvider: Rebuild Index | Clear and rebuild the workspace index |
| ContextProvider: Open Context Provider Panel | Open the sidebar |
| ContextProvider: Check Copilot MCP Integration | Refresh and display MCP registration/tool status |
| ContextProvider: Show Latest Context Pack | Show a pack if one is available |
| ContextProvider: Copy Latest Context Pack | Copy a pack if one is available |
| ContextProvider: Validate Proposed Changes | Analyze changed files and run available checks |
| ContextProvider: Show Token Savings Report | Display or export local aggregate metrics |
| ContextProvider: Run Performance Benchmark | Run synthetic local benchmark fixtures |

The sidebar refreshes its activity and response preview from local extension-storage files when the separate MCP server records a call. A context pack is available to the show/copy commands after a task-oriented MCP response generates one; search-style responses show bounded summary and evidence metadata in the sidebar instead.

## Settings

| Setting | Default | Description |
|---|---:|---|
| `contextprovider.enabled` | `false` | Enables operation only after consent |
| `contextprovider.logLevel` | `info` | Output-channel log threshold |
| `contextprovider.telemetry.enabled` | `true` | Stores aggregate usage metrics locally; nothing is sent as telemetry |
| `contextprovider.indexing.maxFiles` | `20000` | Maximum files considered (hard cap 100,000) |
| `contextprovider.indexing.maxFileSizeKb` | `512` | Maximum file size considered (hard cap 10,240 KiB) |
| `contextprovider.indexing.includePatterns` | `[]` | Optional include globs |
| `contextprovider.indexing.excludePatterns` | `[]` | Additional exclude globs |
| `contextprovider.indexing.includeLockFiles` | `false` | Allows dependency lock files to be scanned |
| `contextprovider.indexing.analysisConcurrency` | `4` | Maximum concurrent file analyses (hard cap 4) |
| `contextprovider.indexing.maxSymbolsPerFile` | `2000` | Built-in analyzer symbol cap; currently the analyzer cap is fixed at 2,000 |

## Language support

Built-in structural analysis covers TypeScript/JavaScript (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) and C# (`.cs`). Other eligible files may be indexed as metadata, but do not receive equivalent symbol/reference analysis. See [limitations](docs/limitations.md).

## Privacy and security

Indexing requires a trusted workspace and explicit consent. Source text is read locally for hashing and supported-language analysis but is not stored as full files in the index. Sensitive paths and common secret patterns are filtered/redacted; `.gitignore`, `.contextproviderignore`, configured include/exclude globs, and hard limits apply. MCP calls require consent and a ready index.

See the [security model](docs/security.md) for what is stored, returned, and outside ContextProvider's control.

To report a security issue, follow [SECURITY.md](SECURITY.md) and use GitHub's private vulnerability reporting for this repository.

## Limitations

- The built-in MCP search backend currently uses lexical matching over metadata; its `mode` argument does not switch to semantic retrieval.
- After consent and workspace trust checks, a debounced watcher queues create/change/delete/rename updates through the incremental indexer. Unchanged files are not reanalyzed. Use **Rebuild Index** after changing ignore rules or if watcher updates fail.
- Reconciliation still traverses and hashes eligible files to detect changes; large workspaces can take time, especially during a full rebuild.
- MCP response size/token/duration metrics are local estimates of serialized ContextProvider responses, not Copilot usage or billing data. Comparative savings are shown only for explicitly recorded, comparable baseline requests; no savings are reported when those measurements are unavailable.

More detail: [known limitations](docs/limitations.md).

## Development

```sh
npm ci
npm run typecheck
npm test
npm run compile
npm run package
```

`npm run package` compiles and creates a VSIX using `@vscode/vsce`. For local UI testing, open the repository in VS Code and press **F5** to launch an Extension Development Host. No lint script is currently configured. `npm run benchmark` runs synthetic indexing/retrieval fixtures.

Read [architecture](docs/architecture.md), the [user guide](docs/user-guide.md), and [security](docs/security.md) for more.
