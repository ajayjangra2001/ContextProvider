(() => {
  const vscode = acquireVsCodeApi();
  const byId = (id) => document.getElementById(id);
  const send = (message) => vscode.postMessage(message);
  const filterNames = ['architecture', 'dependencies', 'tests', 'documentation', 'gitHistory'];
  let lastActivityKey = '';
  let lastEvidenceKey = '';
  let currentEvidence = [];
  let evidenceExpanded = false;
  let lastGoodMetrics = undefined;

  document.querySelectorAll('[data-action]').forEach((button) => button.addEventListener('click', () => {
    const action = button.getAttribute('data-action');
    if (action) send({ type: 'action', action });
  }));
  byId('evidence-list').addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest('[data-evidence-index]');
    if (!button) return;
    const evidenceIndex = Number(button.getAttribute('data-evidence-index'));
    if (Number.isInteger(evidenceIndex) && evidenceIndex >= 0 && evidenceIndex < 100) send({ type: 'openEvidence', evidenceIndex });
  });
  byId('evidence-more').addEventListener('click', () => {
    evidenceExpanded = !evidenceExpanded;
    renderEvidence();
  });
  document.querySelectorAll('[data-filter]').forEach((input) => input.addEventListener('change', () => {
    const filters = {};
    for (const name of filterNames) filters[name] = document.querySelector(`[data-filter="${name}"]`).checked;
    send({ type: 'filters', filters });
  }));

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || message.type !== 'state' || !message.state) return;
    render(message.state);
  });

  function render(state) {
    byId('consent').textContent = state.consent === 'workspace' || state.consent === 'global' ? `Consent: ${state.consent}` : 'Consent is required to index this workspace.';
    byId('index-status').textContent = state.index && state.index.state || 'unknown';
    byId('file-count').textContent = String(state.fileCount ?? 0);
    byId('symbol-count').textContent = String(state.symbolCount ?? 0);
    byId('last-indexed').textContent = state.lastIndexedAt ? new Date(state.lastIndexedAt).toLocaleString() : 'Not indexed';
    byId('health').textContent = state.health || 'unknown';
    byId('toggle-enabled').textContent = state.enabled ? 'Disable for workspace' : 'Enable for workspace';
    const consented = state.consent === 'workspace' || state.consent === 'global';
    const canIndex = Boolean(state.enabled && consented && !state.paused && state.index?.state !== 'indexing');
    byId('primary-action').disabled = !canIndex;
    byId('primary-action').textContent = state.index?.state === 'not-initialized' || state.index?.indexedFiles === 0 ? 'Build local index' : 'Rebuild local index';
    byId('pause-action').hidden = Boolean(state.paused);
    byId('pause-action').disabled = !state.enabled || !consented;
    byId('resume-action').hidden = !state.paused;
    byId('resume-action').disabled = !state.enabled || !consented;
    document.querySelector('[data-action="clear"]').disabled = !state.fileCount;
    renderCopilotSetup(state.setupStatus);
    renderActivity(state);
    const report = state.validationReport;
    byId('validation-empty').hidden = Boolean(report);
    byId('validation-report').hidden = !report;
    if (report) byId('validation-report').textContent = formatValidationReport(report);
    const metrics = state.telemetryReport;
    renderMetrics(metrics, state.benchmarkComparison);
    const preview = state.preview;
    byId('preview-empty').hidden = Boolean(preview);
    byId('preview-details').hidden = !preview;
    if (!preview) return;
    byId('preview-summary').textContent = preview.summary || '';
    if (preview.kind === 'tool-response') {
      const correlation = preview.activityCorrelation === 'same-execution' ? 'same execution as latest activity'
        : preview.activityCorrelation === 'different-execution' ? 'different execution from latest activity' : 'execution correlation unknown';
      const revision = preview.indexRevisionCorrelation === 'same-revision' ? 'same index revision'
        : preview.indexRevisionCorrelation === 'different-revision' ? 'different index revisions' : 'index revision comparison unknown';
      const responseBytes = preview.responseBytes === undefined ? 'response bytes not measured' : `${preview.responseBytes} response bytes`;
      const returnedTokens = preview.estimatedTokens === undefined ? 'full-response tokens not measured' : `~${preview.estimatedTokens} full-response tokens`;
      const excerptTokens = preview.previewExcerptTokens === undefined ? 'preview excerpt tokens not measured' : `~${preview.previewExcerptTokens} preview excerpt tokens`;
      byId('preview-meta').textContent = `${preview.toolName || 'MCP tool'} · ${preview.resultCount ?? 0} results · ${responseBytes} · ${returnedTokens} · ${excerptTokens} · ${correlation} · ${revision} · ${preview.freshness || 'freshness unknown'}${preview.truncated ? ' · response truncated' : ''}`;
    } else {
      const packTokens = preview.estimatedTokens === undefined ? 'context-pack tokens not measured' : `context-pack ~${preview.estimatedTokens} tokens`;
      const returnedTokens = preview.returnedTokens === undefined ? 'full-response tokens not measured' : `full response ~${preview.returnedTokens} tokens`;
      const responseBytes = preview.responseBytes === undefined ? 'response bytes not measured' : `${preview.responseBytes} response bytes`;
      const correlation = preview.activityCorrelation === 'same-execution' ? 'same execution as latest activity'
        : preview.activityCorrelation === 'different-execution' ? 'different execution from latest activity' : 'execution correlation unknown';
      const revision = preview.indexRevisionCorrelation === 'same-revision' ? 'same index revision'
        : preview.indexRevisionCorrelation === 'different-revision' ? 'different index revisions' : 'index revision comparison unknown';
      byId('preview-meta').textContent = `Intent: ${preview.intent || 'unknown'} · ${packTokens} · preview excerpt ~${preview.previewExcerptTokens ?? 'Not measured'} tokens · ${returnedTokens} · ${responseBytes} · ${correlation} · ${revision}`;
    }
    byId('preview-execution-id').textContent = preview.executionId || 'Unknown (legacy record or unavailable)';
    byId('preview-protocol-request-id').textContent = preview.protocolRequestId || preview.requestId || 'Unknown (legacy record or unavailable)';
    byId('preview-session-id').textContent = preview.serverSessionId || 'Unknown (legacy record or unavailable)';
    byId('preview-index-revision').textContent = preview.indexRevision || 'Unknown (legacy record or unavailable)';
    byId('preview-estimator').textContent = preview.estimator || 'Unknown (legacy record or unavailable)';
    const previewContent = byId('preview-content');
    const previewScrollTop = previewContent.scrollTop;
    previewContent.textContent = preview.content || '';
    previewContent.scrollTop = previewScrollTop;
    byId('copy-latest').textContent = preview.kind === 'tool-response' ? 'Copy response summary' : 'Copy context pack';
    const evidence = Array.isArray(preview.evidence) ? preview.evidence : [];
    const evidenceKey = JSON.stringify(evidence);
    if (evidenceKey !== lastEvidenceKey) {
      currentEvidence = evidence;
      renderEvidence();
      lastEvidenceKey = evidenceKey;
    }
  }

  function renderEvidence() {
    const list = byId('evidence-list');
    const focusedEvidenceKey = document.activeElement instanceof Element
      ? document.activeElement.getAttribute('data-evidence-key') : null;
    const visibleCount = evidenceExpanded ? currentEvidence.length : Math.min(5, currentEvidence.length);
    const groups = new Map();
    currentEvidence.slice(0, visibleCount).forEach((item, index) => {
      const group = groups.get(item.evidenceType) || [];
      group.push({ item, index });
      groups.set(item.evidenceType, group);
    });
    list.replaceChildren();
    for (const [type, items] of groups) {
      const groupItem = document.createElement('li');
      const heading = document.createElement('h4');
      heading.textContent = `${evidenceLabel(type)} (${items.length})`;
      groupItem.appendChild(heading);
      const nested = document.createElement('ul');
      items.forEach(({ item, index }) => {
        const li = document.createElement('li');
        const button = document.createElement('button');
        const location = item.startLine ? `:${item.startLine}${item.endLine && item.endLine !== item.startLine ? `-${item.endLine}` : ''}` : '';
        button.type = 'button';
        button.setAttribute('data-evidence-index', String(index));
        button.setAttribute('data-evidence-key', evidenceKeyFor(item));
        button.textContent = `${item.path}${location}`;
        button.setAttribute('aria-label', `Open evidence ${item.path}${location}, ${evidenceLabel(type)}`);
        li.appendChild(button);
        nested.appendChild(li);
      });
      groupItem.appendChild(nested);
      list.appendChild(groupItem);
    }
    const more = byId('evidence-more');
    more.hidden = currentEvidence.length <= 5;
    more.setAttribute('aria-expanded', String(evidenceExpanded));
    more.textContent = evidenceExpanded ? 'Show fewer evidence references' : `Show ${currentEvidence.length - 5} more evidence references`;
    if (focusedEvidenceKey !== null) {
      const replacement = Array.from(list.querySelectorAll('[data-evidence-key]'))
        .find((element) => element.getAttribute('data-evidence-key') === focusedEvidenceKey);
      if (replacement instanceof HTMLElement) replacement.focus({ preventScroll: true });
    }
  }

  function renderMetrics(report, benchmark) {
    if (report && !report.error) lastGoodMetrics = report;
    const display = report?.error && lastGoodMetrics ? lastGoodMetrics : report;
    const stale = Boolean(report?.error && lastGoodMetrics);
    const status = report?.error
      ? stale ? `Metrics status: Stale — ${report.error}` : `Metrics status: Error — ${report.error}`
      : display ? 'Metrics status: OK' : 'Metrics status: Loading';
    byId('metric-error').textContent = status;
    byId('metric-error').dataset.state = report?.error ? stale ? 'stale' : 'error' : 'ok';
    byId('metric-total-requests').textContent = display && !display.error ? String(display.totalRequests) : 'Not available';
    byId('metric-tool-calls').textContent = display && !display.error ? String(display.toolCalls) : 'Not measured';
    byId('metric-returned-tokens').textContent = display && !display.error && display.estimatedReturnedTokens !== undefined
      ? `~${display.estimatedReturnedTokens}${display.measuredResponses !== undefined ? ` (${display.measuredResponses} measured responses)` : ''}`
      : 'Not measured';
    byId('metric-response-time').textContent = display && !display.error && display.averageResponseDurationMs !== undefined
      ? `${(display.averageResponseDurationMs / 1000).toFixed(2)} s` : 'Not measured';
    byId('metric-duration-coverage').textContent = display && !display.error
      ? `${display.measuredDurationCount}/${display.durationCoverageTotal} invocations measured`
      : 'Not measured';
    byId('metric-updated').textContent = display?.lastUpdatedAt ? new Date(display.lastUpdatedAt).toLocaleString() : 'Not measured';
    byId('metric-cache').textContent = display && display.cacheHits + display.cacheMisses > 0
      ? `${(display.cacheHitRate * 100).toFixed(1)}%` : 'Not applicable (no cache instrumentation)';

    // --- Benchmark comparison ---
    const bc = benchmark && typeof benchmark === 'object' && benchmark.schemaVersion === 1 && benchmark.compatiblePairCount > 0 ? benchmark : null;
    const benchmarkEmpty = !bc;
    const benchmarkEmptyHint = byId('benchmark-empty-hint');
    if (benchmarkEmptyHint) benchmarkEmptyHint.hidden = !benchmarkEmpty;
    byId('metric-benchmark-status').textContent = bc
      ? `Imported comparison (${bc.compatiblePairCount} pair${bc.compatiblePairCount !== 1 ? 's' : ''})`
      : benchmark === null ? 'No benchmark imported'
      : benchmark && benchmark.compatiblePairCount === 0 && benchmark.totalRuns > 0 ? 'Benchmark imported — no compatible pairs'
      : 'Not collected';
    byId('metric-baselines').textContent = bc
      ? `${bc.compatiblePairCount} comparable pair${bc.compatiblePairCount !== 1 ? 's' : ''} (${bc.totalRuns} total run${bc.totalRuns !== 1 ? 's' : ''})`
      : 'No benchmark imported';

    if (bc && bc.aggregateInputTokensSaved !== null && bc.sumBaselineInputTokens !== null) {
      // Full A/B token comparison
      const saved = bc.aggregateInputTokensSaved;
      const pct = bc.aggregateInputTokenReductionPercent !== null ? bc.aggregateInputTokenReductionPercent : null;
      const direction = saved >= 0 ? 'reduction' : 'increase';
      const pctText = pct !== null ? ` (${Math.abs(pct).toFixed(1)}% ${direction})` : '';
      byId('metric-savings').textContent = saved >= 0
        ? `${saved} tokens saved${pctText}`
        : `${Math.abs(saved)} additional tokens${pctText}`;
    } else if (bc && bc.cpOnlyInputTokens !== null && !bc.baselineOnlyInputTokens) {
      // Only ContextProvider side has token data
      byId('metric-savings').textContent = `~${bc.cpOnlyInputTokens} tokens (ContextProvider response). Run baseline to compare.`;
    } else if (bc && bc.baselineOnlyInputTokens !== null && !bc.cpOnlyInputTokens) {
      // Only baseline side has token data
      byId('metric-savings').textContent = `Baseline: ${bc.baselineOnlyInputTokens} tokens. Add ContextProvider input tokens to compare.`;
    } else {
      byId('metric-savings').textContent = bc ? 'Add Copilot input token counts to both runs to calculate.' : 'Not measured';
    }

    if (bc && bc.avgBaselineDurationMs !== null && bc.avgContextProviderDurationMs !== null) {
      // Full A/B timing comparison
      const savedMs = bc.avgBaselineDurationMs - bc.avgContextProviderDurationMs;
      const pct = bc.avgBaselineDurationMs > 0 ? (savedMs / bc.avgBaselineDurationMs * 100) : null;
      const pctText = pct !== null ? ` (${Math.abs(pct).toFixed(1)}% ${savedMs >= 0 ? 'reduction' : 'increase'})` : '';
      byId('metric-task-time').textContent = savedMs >= 0
        ? `${(savedMs / 1000).toFixed(1)} s faster${pctText}`
        : `${(Math.abs(savedMs) / 1000).toFixed(1)} s slower${pctText}`;
    } else if (bc && bc.cpOnlyDurationMs !== null && !bc.baselineOnlyDurationMs) {
      // Only ContextProvider timing available
      byId('metric-task-time').textContent = `ContextProvider: ${(bc.cpOnlyDurationMs / 1000).toFixed(0)} s. Add baseline duration to compare.`;
    } else if (bc && bc.baselineOnlyDurationMs !== null && !bc.cpOnlyDurationMs) {
      // Only baseline timing available
      byId('metric-task-time').textContent = `Baseline: ${(bc.baselineOnlyDurationMs / 1000).toFixed(0)} s. Add ContextProvider duration to compare.`;
    } else if (bc && bc.cpOnlyDurationMs !== null && bc.baselineOnlyDurationMs !== null) {
      // Both partial but no flagged comparison — compute it directly
      const savedMs = bc.baselineOnlyDurationMs - bc.cpOnlyDurationMs;
      const pct = bc.baselineOnlyDurationMs > 0 ? (savedMs / bc.baselineOnlyDurationMs * 100) : null;
      const pctText = pct !== null ? ` (${Math.abs(pct).toFixed(1)}% ${savedMs >= 0 ? 'faster' : 'slower'})` : '';
      byId('metric-task-time').textContent = `Baseline: ${(bc.baselineOnlyDurationMs / 1000).toFixed(0)} s, ContextProvider: ${(bc.cpOnlyDurationMs / 1000).toFixed(0)} s${pctText}`;
    } else {
      byId('metric-task-time').textContent = bc ? 'Add end-to-end duration to both runs to compare.' : 'Not measured';
    }

    if (bc) {
      const totalPairs = bc.compatiblePairCount;
      const passed = bc.passedPairsCount;
      const failed = bc.failedOrTimedOutCount;
      const unreviewed = bc.notReviewedCount;
      byId('metric-success').textContent = unreviewed > 0
        ? `${passed}/${totalPairs} passed (${unreviewed} not reviewed)`
        : `${passed}/${totalPairs} passed, ${failed} failed/timed out`;
    } else {
      byId('metric-success').textContent = 'Not measured';
    }

    // Benchmark details section
    const detailsEl = byId('benchmark-details');
    if (bc) {
      detailsEl.hidden = false;
      byId('metric-benchmark-id').textContent = bc.benchmarkId || '—';
      byId('metric-benchmark-assistant').textContent = bc.assistant || '—';
      byId('metric-benchmark-model').textContent = bc.model || '—';
      byId('metric-benchmark-repo').textContent = bc.repositoryId || '—';
      byId('metric-baseline-tokens').textContent = bc.sumBaselineInputTokens !== null ? String(bc.sumBaselineInputTokens)
        : bc.baselineOnlyInputTokens !== null ? `${bc.baselineOnlyInputTokens} (partial)` : 'Not measured';
      byId('metric-cp-tokens').textContent = bc.sumContextProviderInputTokens !== null ? String(bc.sumContextProviderInputTokens)
        : bc.cpOnlyInputTokens !== null ? `~${bc.cpOnlyInputTokens} (ContextProvider response tokens)` : 'Not measured';
      byId('metric-pair-count').textContent = String(bc.compatiblePairCount);
      byId('metric-both-passed').textContent = `${bc.passedPairsCount}/${bc.compatiblePairCount}`;
      // Measurement source from first pair if available
      const firstPair = bc.pairs && bc.pairs[0];
      byId('metric-benchmark-source').textContent = firstPair
        ? `${firstPair.baseline.measurementSource} (${firstPair.baseline.measurementKind})`
        : '—';
      byId('metric-benchmark-imported').textContent = bc.lastImportedAt ? new Date(bc.lastImportedAt).toLocaleString() : '—';

      // Excluded reasons
      const excludedEl = byId('metric-benchmark-excluded');
      if (bc.excludedReasons && bc.excludedReasons.length > 0) {
        excludedEl.hidden = false;
        excludedEl.textContent = `Excluded/flagged: ${bc.excludedReasons.join(' | ')}`;
      } else {
        excludedEl.hidden = true;
      }

      // Cautions
      const cautions = [];
      if (bc.hasEstimatedUsage) cautions.push('⚠ Contains estimated or manually entered usage (not automatically captured telemetry).');
      if (bc.hasPartialUsage) cautions.push('⚠ Partial usage coverage — totals may not represent complete task usage.');
      if (bc.hasUnreviewedQuality) cautions.push('⚠ Quality not reviewed — outcomes marked "notReviewed".');
      if (bc.isSinglePair) cautions.push('ⓘ Single-task comparison; not general evidence of overall savings.');
      const cautionsEl = byId('metric-benchmark-cautions');
      if (cautions.length > 0) {
        cautionsEl.hidden = false;
        cautionsEl.textContent = cautions.join(' ');
      } else {
        cautionsEl.hidden = true;
      }

      byId('clear-benchmark').hidden = false;
    } else {
      detailsEl.hidden = true;
      byId('clear-benchmark').hidden = true;
    }
  }

  function renderCopilotSetup(status) {
    const setup = status || { state: 'blocked', message: 'MCP unavailable or blocked; setup status is unavailable.' };
    byId('copilot-setup-status').textContent = `${setup.state}: ${setup.message}`;
    byId('copilot-setup-target').textContent = setup.target ? `Target: ${setup.target}` : '';
    byId('configure-instructions').hidden = setup.action !== 'configure';
    byId('remove-instructions').hidden = setup.action !== 'remove';
  }

  function renderActivity(state) {
    const executions = Array.isArray(state.telemetryReport?.recentExecutions) ? state.telemetryReport.recentExecutions : [];
    byId('activity-empty').hidden = executions.length > 0;
    const key = JSON.stringify(executions);
    if (key === lastActivityKey) return;
    const list = byId('activity-list');
    const diagnostics = byId('activity-diagnostics');
    const scrollTop = list.scrollTop;
    const focusedExecutionId = document.activeElement instanceof Element
      ? document.activeElement.getAttribute('data-execution-id') : null;
    list.replaceChildren();
    diagnostics.replaceChildren();
    for (const item of executions) {
      const li = document.createElement('li');
      const status = item.status === 'running' ? 'Running' : item.status === 'success' ? 'Completed' : item.status === 'cancelled' ? 'Cancelled' : item.status === 'failed' ? 'Failed' : 'Recorded';
      const time = item.startedAt && !Number.isNaN(Date.parse(item.startedAt)) ? new Date(item.startedAt).toLocaleString() : 'Time unavailable';
      const details = [];
      if (item.durationMs !== undefined) details.push(formatDuration(item.durationMs));
      if (item.estimatedTokens !== undefined) details.push(`~${item.estimatedTokens} returned tokens`);
      if (item.resultCount !== undefined) details.push(`${item.resultCount} results`);
      if (item.truncated) details.push('truncated');
      const freshness = item.indexRevision && state.index?.lastUpdatedAt
        ? item.indexRevision === state.index.lastUpdatedAt ? 'current index' : 'older index'
        : 'index revision unknown';
      li.textContent = `${time} · ${item.toolName} · ${status}${details.length ? ` · ${details.join(' · ')}` : ''} · ${freshness}`;
      list.appendChild(li);
      const diagnostic = document.createElement('li');
      const identity = item.executionId ? `Execution ${item.executionId}` : 'Execution ID unknown (legacy record)';
      const protocol = item.protocolRequestId || item.requestId;
      diagnostic.textContent = `${identity} · protocol request ${protocol || 'unknown'} · server session ${item.serverSessionId || 'unknown'} · index revision ${item.indexRevision || 'unknown'}`;
      diagnostic.setAttribute('data-execution-id', item.executionId || '');
      diagnostics.appendChild(diagnostic);
    }

    list.scrollTop = scrollTop;
    if (focusedExecutionId !== null) {
      const replacement = Array.from(diagnostics.children)
        .find((element) => element.getAttribute('data-execution-id') === focusedExecutionId);
      if (replacement instanceof HTMLElement) replacement.focus({ preventScroll: true });
    }
    lastActivityKey = key;
  }

  function formatDuration(milliseconds) {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) return 'Duration unavailable';
    return milliseconds < 1_000 ? `${Math.round(milliseconds)} ms` : `${(milliseconds / 1_000).toFixed(2)} s`;
  }

  function evidenceLabel(type) {
    return type === 'source' ? 'Source' : type === 'test' ? 'Tests' : type === 'documentation' ? 'Documentation'
      : type === 'architecture' ? 'Architecture' : type === 'dependency' ? 'Dependencies' : type === 'history' ? 'Git history' : 'Other';
  }
  function evidenceKeyFor(item) {
    return JSON.stringify([item.path, item.startLine, item.endLine, item.evidenceType]);
  }

  function formatValidationReport(report) {
    const lines = [
      'VALIDATION REPORT', `- Compile: ${report.compile}`, `- Lint: ${report.lint}`, `- Architecture: ${report.architecture}`,
      `- Risk: ${report.riskLevel}`, `- Affected symbols: ${report.affectedSymbols}`, `- Required tests: ${report.requiredTests.length}`, 'Issues:'
    ];
    if (!report.issues.length) lines.push('  - None.');
    for (const issue of report.issues) lines.push(`  - ${issue.description}${issue.file ? ` | ${issue.file}${issue.line ? `:${issue.line}` : ''}` : ''} | ${issue.severity} | Recommended: ${issue.recommendedAction}`);
    return lines.join('\n');
  }

  send({ type: 'ready' });
})();
