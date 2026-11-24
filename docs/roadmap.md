# Roadmap

ContextProvider 1.0 provides local indexing, TypeScript/JavaScript and C# structural analysis, local index persistence, retrieval/context packing, MCP tools, consent controls, validation, local metrics, and performance safeguards.

The release intentionally does not include external repository/work-management providers. After consent and workspace trust checks, local filesystem watching queues bounded incremental updates; a separate extension-storage watcher synchronizes sidebar state with the MCP process. Any future integrations or workflow changes require a separate scoped design and privacy review.
