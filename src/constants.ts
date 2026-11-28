export const EXTENSION_ID = 'contextprovider';
export const CONSENT_KEY = 'contextprovider.consent';
export const SESSION_PROMPTED_KEY = 'contextprovider.promptedThisSession';
export const ENABLED_SETTING = 'contextprovider.enabled';
export const LOG_LEVEL_SETTING = 'contextprovider.logLevel';
export const TELEMETRY_ENABLED_SETTING = 'contextprovider.telemetry.enabled';
export const MCP_SERVER_PROVIDER_ID = 'contextprovider.mcp';
export const MCP_SERVER_LABEL = 'contextprovider.mcp';
export const MCP_SERVER_VERSION = '1.0.0';
export const MCP_CONSENT_FILE = 'mcp-consent.json';
export const DEFAULT_TOKEN_BUDGET = 4_000;
export const INTENT_TOKEN_BUDGETS = {
  understand_project: 4_000,
  plan_feature: 6_000,
  implement_feature: 6_000,
  diagnose_bug: 5_000,
  refactor: 5_000,
  write_tests: 3_000,
  review_change: 5_000,
  general_question: 3_000
} as const;
export const MAX_FILE_SIZE_BYTES = 1_000_000;
export const INDEX_DIRECTORY_NAME = '.contextprovider';
export const INDEX_SCHEMA_VERSION = 1;
export const DEFAULT_MAX_INDEX_FILES = 20_000;
export const DEFAULT_MAX_FILE_SIZE_KB = 512;
export const MAX_INDEX_FILES = 100_000;
export const MAX_INDEX_FILE_SIZE_KB = 10_240;
export const MAX_SYMBOLS_PER_FILE = 2_000;
export const MAX_GRAPH_DEPTH = 64;
export const MAX_RETRIEVAL_RESULTS = 100;
export const MAX_CONTEXT_PACK_TOKENS = 6_000;
export const MAX_CONCURRENT_ANALYSIS = 4;
export const MAX_INDEX_WRITE_BATCH = 64;
export const DEFAULT_SCAN_BATCH_SIZE = 64;
export const DEFAULT_WATCH_DEBOUNCE_MS = 150;
export const DEFAULT_EXCLUDED_DIRECTORIES = [
  'node_modules', 'dist', 'build', 'out', '.git', 'bin', 'obj', 'coverage',
  '.venv', 'venv', 'target', '.next', '.nuxt', 'vendor'
] as const;
export const DEFAULT_EXCLUDED_PATTERNS = ['**/*.min.js', '**/*.map'] as const;

export const COMMANDS = {
  enable: `${EXTENSION_ID}.enableWorkspace`,
  disable: `${EXTENSION_ID}.disableWorkspace`,
  reset: `${EXTENSION_ID}.resetPermissions`,
  status: `${EXTENSION_ID}.showIndexStatus`,
  rebuild: `${EXTENSION_ID}.rebuildIndex`,
  panel: `${EXTENSION_ID}.openPanel`,
  mcpStatus: `${EXTENSION_ID}.checkMcpIntegration`,
  showLatest: `${EXTENSION_ID}.showLatestContextPack`,
  copyLatest: `${EXTENSION_ID}.copyLatestContextPack`,
  validate: `${EXTENSION_ID}.validateProposedChanges`,
  tokenSavings: `${EXTENSION_ID}.showTokenSavingsReport`,
  performanceBenchmark: `${EXTENSION_ID}.runPerformanceBenchmark`,
  importBenchmark: `${EXTENSION_ID}.importBenchmark`,
} as const;
