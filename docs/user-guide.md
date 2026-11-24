# ContextProvider user guide

## First run and permission modal

Open a trusted workspace folder. On first activation, choose **Enable for this workspace**, **Enable for all workspaces**, or **Not now**. Enabling grants consent and sets `contextprovider.enabled`; declining disables the setting. The choice is remembered. The extension cannot index an untrusted workspace. To change the decision, use **ContextProvider: Enable for This Workspace**, **Disable for This Workspace**, or **Reset Permissions and Clear Index**.

## Status bar and sidebar

The status bar has two states: **ContextProvider** with a database icon when enabled, or a disabled icon when off. Click it to show index status. It is not a live progress indicator.

Use **ContextProvider: Open Context Provider Panel** to view consent, index health, file/symbol counts, validation reports, and telemetry. Panel health can be healthy, empty, indexing, error, consent-required, or paused.

## Context preview

Task-oriented MCP tools return compact packs in their response's `data.context` field. Copilot Agent Mode uses the response as context. The sidebar refreshes automatically after a successful MCP tool call using local shared state. Search-style calls show a bounded summary and evidence list; task-oriented calls also make the context pack available to **Show Latest Context Pack** and **Copy Latest Context Pack**.

## Rebuild the index

The consent-gated, debounced workspace watcher incrementally processes file creates, changes, deletions, and renames. It skips reanalysis of unchanged files, though reconciliation still traverses and hashes eligible files. Run **ContextProvider: Rebuild Index** after changing ignore rules or if watcher updates fail; rebuild clears the current index and scans again with cancellable progress.

To clear data and revoke permissions, run **ContextProvider: Reset Permissions and Clear Index**. The sidebar's clear action asks for confirmation before removing local index data.

## Configure ignore rules

ContextProvider observes `.gitignore` and `.contextproviderignore` at the workspace root and nested directories. Add one pattern per line to `.contextproviderignore`, for example:

```gitignore
private-data/
**/*.generated.ts
local-config.json
```

You can also configure `contextprovider.indexing.includePatterns` and `contextprovider.indexing.excludePatterns` in VS Code settings. Common generated/build directories and sensitive paths are excluded automatically. Lock files are excluded unless `contextprovider.indexing.includeLockFiles` is enabled. Rebuild after changing rules.

## Use Copilot Agent Mode

1. Enable ContextProvider and wait for indexing to finish.
2. Open Copilot Chat and select **Agent** mode.
3. Open **Configure tools** and enable ContextProvider tools.
4. Try one of these prompts:

   - "Use ContextProvider to explain how authentication works."
   - "Use ContextProvider to plan a feature: add CSV export."
   - "Use ContextProvider to diagnose this error."
   - "Use ContextProvider to find reusable components for background jobs."

The tools search indexed metadata and return bounded evidence. The built-in MCP search currently uses lexical metadata ranking; `mode` does not switch retrieval algorithms.

## Validate proposed changes

Run **ContextProvider: Validate Proposed Changes** or use the panel's validation action. It discovers Git changes and unsaved workspace files, checks local architecture evidence, detects available typecheck/lint/test/build commands, and reports affected symbols/files and risk. Builds and tests require approval when the workflow prompts; missing local tools or declined checks are reported as skipped/unavailable. Validation does not modify source files.

## Token-savings report

Run **ContextProvider: Show Token Savings Report** to inspect local aggregate counters and optionally export JSON/CSV or clear metrics. Returned tokens estimate the full serialized ContextProvider MCP response; they do not represent Copilot conversation usage or billing. Baseline-versus-optimized savings require comparable measured requests, so the report says **Not available** when none exist. Legacy metrics without enough information to establish a valid comparison are not presented as measured savings.

## Commands

Use the VS Code Command Palette to run the commands listed in the [README](../README.md#commands). Index status and MCP availability can be inspected with **Show Index Status** and **Check Copilot MCP Integration**.

## Troubleshooting

- **No MCP tools:** verify VS Code is 1.102+, workspace trust is granted, ContextProvider is enabled, indexing finished, then run **Check Copilot MCP Integration**.
- **Index is empty or stale:** verify include/exclude rules, file size/count limits, and language coverage; run **Rebuild Index**.
- **Permission modal does not reappear:** use Enable or Reset Permissions; “Not now” is remembered.
- **No latest preview:** invoke an enabled ContextProvider MCP tool in Agent Mode. The preview updates after a successful call; the context-pack copy command requires a task-oriented tool that produced a pack.
- **Validation says unavailable:** install/configure the relevant project-local tool and retry. Validation does not install dependencies.
- **Large workspace is slow:** reduce include patterns, add exclusions, or lower `maxFiles`/`maxFileSizeKb`; rebuilds still scan and hash files.

More details are in [limitations](limitations.md) and [security](security.md).
