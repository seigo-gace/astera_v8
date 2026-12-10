'use strict';

const crypto = require('node:crypto');

const SEARCH_STATES = Object.freeze({
  NOT_REQUIRED: 'NOT_REQUIRED',
  NOT_EXECUTED: 'NOT_EXECUTED',
  EXECUTED_NO_EVIDENCE: 'EXECUTED_NO_EVIDENCE',
  EXECUTED_WITH_EVIDENCE: 'EXECUTED_WITH_EVIDENCE',
  FOUND: 'FOUND',
  EXTERNAL: 'EXTERNAL',
  PARTIAL: 'PARTIAL',
  FAILED: 'FAILED'
});

function collectProviderErrorCodes(packet = {}) {
  const codes = [];
  const append = item => {
    if (item?.error_code) codes.push(String(item.error_code));
    if (Array.isArray(item?.failure_codes)) codes.push(...item.failure_codes.map(String));
  };
  const providerRuns = [
    ...(Array.isArray(packet.provider_execution?.initial) ? packet.provider_execution.initial : []),
    ...(Array.isArray(packet.provider_execution?.reinforcement) ? packet.provider_execution.reinforcement : [])
  ];
  for (const run of providerRuns) {
    append(run);
    for (const query of run?.query_results || []) append(query);
  }
  const queryRuns = [
    ...(Array.isArray(packet.query_execution?.initial) ? packet.query_execution.initial : []),
    ...(Array.isArray(packet.query_execution?.reinforcement) ? packet.query_execution.reinforcement : [])
  ];
  for (const query of queryRuns) {
    append(query);
    for (const record of query?.provider_records || []) append(record);
  }
  return codes.map((code) => code.toUpperCase());
}

function isExternalAccessFailure(packet = {}) {
  const codes = collectProviderErrorCodes(packet);
  if (!codes.length) return false;
  return codes.every((code) => (
    code === 'SOURCE_HTTP_403'
    || code.endsWith('_HTTP_403')
    || code.includes('HTTP_403')
    || code === 'SOURCE_ACCESS_FORBIDDEN'
  ));
}

function executionSummary(packet = {}) {
  const providerRuns = [
    ...(Array.isArray(packet.provider_execution?.initial) ? packet.provider_execution.initial : []),
    ...(Array.isArray(packet.provider_execution?.reinforcement) ? packet.provider_execution.reinforcement : [])
  ];
  const queryRuns = [
    ...(Array.isArray(packet.query_execution?.initial) ? packet.query_execution.initial : []),
    ...(Array.isArray(packet.query_execution?.reinforcement) ? packet.query_execution.reinforcement : [])
  ];
  const transportFulfilled = item => String(item.status || '').toUpperCase() === 'FULFILLED';
  const retrievalFailed = item => item.retrieval_state === 'RETRIEVAL_FAILED' ||
    (Array.isArray(item.query_results) && item.query_results.length > 0 &&
      item.query_results.every(q => q.retrieval_status === 'RETRIEVAL_FAILED'));
  const retrievalPartial = item => item.retrieval_state === 'PARTIAL' ||
    (item.query_results || []).some(q => q.retrieval_status === 'RETRIEVAL_FAILED' || q.failure_codes?.length);
  const fulfilled = providerRuns.filter(item => transportFulfilled(item) && !retrievalFailed(item)).length;
  const failed = providerRuns.filter(item => !transportFulfilled(item) || retrievalFailed(item) || retrievalPartial(item)).length;
  const found = queryRuns.filter((item) => String(item.status || '').toUpperCase() === 'FOUND').length;
  const notFound = queryRuns.filter((item) => String(item.status || '').toUpperCase() === 'NOT_FOUND').length;
  const queryFailed = queryRuns.filter((item) => String(item.status || '').toUpperCase() === 'RETRIEVAL_FAILED').length;
  const evidenceCount = Array.isArray(packet.evidence) ? packet.evidence.length : 0;
  return Object.freeze({
    provider_attempt_count: providerRuns.length,
    provider_fulfilled_count: fulfilled,
    provider_failed_count: failed,
    query_count: queryRuns.length,
    query_found_count: found,
    query_not_found_count: notFound,
    query_failed_count: queryFailed,
    evidence_count: evidenceCount
  });
}

function deriveSearchState(packet = {}) {
  if (String(packet.status || '').toUpperCase() === 'NOT_REQUIRED') return SEARCH_STATES.NOT_REQUIRED;
  const summary = executionSummary(packet);
  if (summary.provider_attempt_count === 0) return SEARCH_STATES.NOT_EXECUTED;
  if (summary.evidence_count === 0 && isExternalAccessFailure(packet)) return SEARCH_STATES.EXTERNAL;
  if (summary.provider_fulfilled_count === 0) return SEARCH_STATES.FAILED;
  if (summary.evidence_count > 0) {
    if (summary.provider_failed_count || summary.query_failed_count) return SEARCH_STATES.PARTIAL;
    return summary.query_found_count > 0 ? SEARCH_STATES.FOUND : SEARCH_STATES.EXECUTED_WITH_EVIDENCE;
  }
  if (summary.query_count > 0 && summary.query_not_found_count === summary.query_count) {
    return SEARCH_STATES.EXECUTED_NO_EVIDENCE;
  }
  return summary.provider_failed_count || summary.query_failed_count
    ? SEARCH_STATES.PARTIAL
    : SEARCH_STATES.PARTIAL;
}

function failedEvidence(taskId, error, searchState = SEARCH_STATES.FAILED) {
  const notExecuted = searchState === SEARCH_STATES.NOT_EXECUTED;
  const status = notExecuted ? 'REJECTED_SEARCH_NOT_EXECUTED' : 'REJECTED_SEARCH_FAILED';
  return {
    schema_version: 'astera.evidence-search.result.v1',
    status,
    search_state: searchState,
    search_execution: {
      attempted: !notExecuted,
      completed: false,
      error_code: error?.code || (notExecuted ? 'EVIDENCE_SEARCH_NOT_EXECUTED' : 'EVIDENCE_SEARCH_FAILED')
    },
    task_id: taskId,
    evidence: [],
    coverage: { discovery_scope_state: notExecuted ? 'NOT_EXECUTED' : 'UNKNOWN' },
    quality: {
      final: {
        status,
        phase: 'FINAL',
        score_bp: 0,
        blocking_reasons: [notExecuted ? 'SEARCH_NOT_EXECUTED' : 'SEARCH_FAILED']
      }
    },
    provider_execution: {
      initial: notExecuted ? [] : [{
        provider_id: 'task_evidence_search',
        status: 'REJECTED',
        error_code: error?.code || 'EVIDENCE_SEARCH_FAILED'
      }],
      reinforcement: []
    },
    query_execution: { initial: [], reinforcement: [] },
    ai_used: false,
    payment_executed: false
  };
}

function evidenceQuestion(task) {
  const target = String(task.target || task.source_span?.text || task.objective || '').trim();
  // Preserve the verbatim request in evidenceContext; verify the factual target.
  const factualTarget = target.replace(/^(?:verify|validate|check|confirm|investigate|research)\s+(?:that\s+)?/iu, '');
  const withoutMethod = factualTarget.replace(/\s+(?:using|with|against|from)\s+(?:(?:current|latest|official|external|independent|primary|authoritative|trusted)\s+){0,3}(?:evidence|sources?|references?|documentation)\s*[.!?]?$/iu, '').trim();
  return withoutMethod || target;
}

function evidenceContext(task, bodyContext) {
  const values = [
    task.purpose || '',
    task.objective || '',
    ...(task.premises || []),
    ...(task.constraints || []),
    ...(task.prohibitions || []),
    ...(task.preserve || []),
    ...(task.conditions || []),
    ...(task.exceptions || []),
    ...(task.verification || []),
    task.source_span?.text || '',
    bodyContext || ''
  ].map((value) => String(value || '').trim()).filter(Boolean);
  return [...new Set(values)].join('\\n');
}

function isResolvedDomainId(domainId) {
  return /^G(?:0[1-9]|[12][0-9]|3[0-8])$/.test(String(domainId || ''));
}

function isUnresolvedDomainId(domainId) {
  if (domainId === undefined || domainId === null) return true;
  const normalized = String(domainId).trim().toLowerCase();
  return normalized === '' || normalized === 'none';
}

function searchRequestFor(task, input, caller, requestId) {
  const upstreamPlan = task.canonical_plan?.search_plan;
  if (!upstreamPlan || !Array.isArray(upstreamPlan.queries) || !upstreamPlan.queries.length) return null;

  const domain = task.domain || {};
  const domainId = domain.primary?.id;
  if (!isUnresolvedDomainId(domainId) && !isResolvedDomainId(domainId)) {
    const error = new Error('domain_lens.id must be G01-G38');
    error.code = 'INVALID_DOMAIN_LENS';
    throw error;
  }

  const request = {
    question: evidenceQuestion(task),
    context: evidenceContext(task, input.context || ''),
    overlays: (domain.overlays || []).map((overlay) => overlay.id).filter(Boolean).slice(0, 16),
    upstream_search_plan: upstreamPlan,
    preplanned_queries: upstreamPlan.queries,
    search: { free_projection: true, free_current: true },
    paid_search: { enabled: false },
    ...(Array.isArray(input.evidence_search?.provider_allowlist) ? { provider_allowlist: input.evidence_search.provider_allowlist } : {}),
    ...(Array.isArray(input.evidence_search?.provider_denylist) ? { provider_denylist: input.evidence_search.provider_denylist } : {}),
    ...(Number.isInteger(input.evidence_search?.maximum_results) ? { maximum_results: input.evidence_search.maximum_results } : {}),
    ...(Number.isInteger(input.evidence_search?.deadline_ms) ? { deadline_ms: input.evidence_search.deadline_ms } : {}),
    request_id: requestId,
    caller_id: caller.id
  };

  if (isResolvedDomainId(domainId)) {
    request.domain_lens = {
      id: domainId,
      ...(domain.primary?.taxonomy_version ? { taxonomy_version: domain.primary.taxonomy_version } : {})
    };
  }

  return request;
}

function cancellationError() {
  const error = new Error('evidence search cancelled by request boundary');
  error.code = 'EVIDENCE_API_CANCELLED';
  error.status = 499;
  return error;
}

async function resolveTaskEvidence({ client, task, input = {}, caller = { id: 'unknown' }, signal = null }) {
  const upstreamPlan = task.canonical_plan?.search_plan;
  if (!upstreamPlan?.queries?.length) return null;
  if (signal?.aborted) throw cancellationError();

  const requestId = `auto-evidence:${caller.id}:${task.id}:${crypto.randomUUID()}`;
  if (!client || typeof client.search !== 'function') {
    const error = new Error('Evidence Search API client is not configured');
    error.code = 'EVIDENCE_SEARCH_NOT_CONFIGURED';
    return {
      ...failedEvidence(task.id, error, SEARCH_STATES.NOT_EXECUTED),
      planning_authority: 'UPSTREAM_CANONICAL',
      planned_query_roles: upstreamPlan.planned_query_roles || []
    };
  }

  let searchAttempted = false;
  try {
    const payload = searchRequestFor(task, input, caller, requestId);
    searchAttempted = true;
    const packet = await client.search(payload, { requestId, callerId: caller.id, signal });
    const searchState = deriveSearchState(packet);
    const summary = executionSummary(packet);
    return {
      ...packet,
      search_state: searchState,
      search_execution: { attempted: searchState !== SEARCH_STATES.NOT_EXECUTED, completed: ![SEARCH_STATES.NOT_EXECUTED, SEARCH_STATES.FAILED].includes(searchState), ...summary },
      planning_authority: 'UPSTREAM_CANONICAL',
      planned_query_roles: upstreamPlan.planned_query_roles || [],
      query_plan: {
        planning_authority: 'UPSTREAM_CANONICAL',
        planned_query_roles: upstreamPlan.planned_query_roles || [],
        query_ids: upstreamPlan.queries.map((query) => query.query_id)
      }
    };
  } catch (error) {
    if (signal?.aborted || error?.code === 'EVIDENCE_API_CANCELLED') throw error;
    const searchState = searchAttempted ? SEARCH_STATES.FAILED : SEARCH_STATES.NOT_EXECUTED;
    return {
      ...failedEvidence(task.id, error, searchState),
      planning_authority: 'UPSTREAM_CANONICAL',
      planned_query_roles: upstreamPlan.planned_query_roles || []
    };
  }
}

module.exports = {
  SEARCH_STATES,
  deriveSearchState,
  executionSummary,
  isExternalAccessFailure,
  resolveTaskEvidence,
  searchRequestFor,
  failedEvidence,
  evidenceQuestion,
  evidenceContext
};
