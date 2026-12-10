'use strict';

const { secureGet } = require('./secure-http-transport');
const { boundedMap } = require('../utils/bounded-map');

const FORMATS = new Set(['JSON', 'JSONL', 'TEXT']);
const LIVE_SOURCE_CLASSES = new Set(['FREE_OFFICIAL_LIVE', 'FREE_PROJECTION']);
const PLACEHOLDERS = Object.freeze({
  query: (plan) => (plan.query_set || []).map((item) => item.text).join(' '),
  domain: (plan) => plan.domain_lens?.id || '',
  as_of: (plan) => plan.effective_as_of || '',
  request_id: (plan) => plan.request_id || ''
});

function getPath(value, dottedPath) {
  if (!dottedPath) return value;
  return String(dottedPath).split('.').filter(Boolean).reduce(
    (current, key) => current == null ? undefined : current[key],
    value
  );
}

function queryText(plan) {
  return (plan.query_set || []).map((item) => item.text).join(' ');
}

function resolveIetfDocumentName(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const rfcMatch = raw.match(/\bRFC[\s-]*(\d+)\b/i);
  if (rfcMatch) return `rfc${rfcMatch[1]}`;
  if (/^rfc\d+$/i.test(raw)) return raw.toLowerCase();
  const draftMatch = raw.match(/\b(draft-[a-z0-9]+(?:-[a-z0-9]+)*)\b/i);
  if (draftMatch) return draftMatch[1].toLowerCase();
  if (/^draft-[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(raw)) return raw.toLowerCase();
  return null;
}

function isIetfProviderEndpoint(endpoint) {
  const template = String(endpoint?.url_template || '');
  return template.includes('datatracker.ietf.org') || template.includes('rfc-editor.org');
}

function shouldAttemptIetfEndpoint(endpoint, queryTextValue) {
  const route = String(endpoint?.ietf_route || '').toUpperCase();
  if (!route) return true;
  const documentName = resolveIetfDocumentName(queryTextValue);
  if (route === 'DOCUMENT_JSON' || route === 'DOCUMENT_API_EXACT') return Boolean(documentName);
  if (route === 'RFC_EDITOR_JSON') return Boolean(documentName && /^rfc\d+$/.test(documentName));
  if (route === 'DOCUMENT_API_SEARCH') return !documentName;
  return true;
}

function finalizeIetfRecord(record, endpoint, documentName) {
  if (!isIetfProviderEndpoint(endpoint)) return record;
  const name = String(documentName || record.canonical_record_id || '').trim().toLowerCase();
  if (!name) return record;
  if (!record.canonical_record_id) {
    record.canonical_record_id = name;
  } else if (/^RFC\d+$/i.test(String(record.canonical_record_id))) {
    record.canonical_record_id = name;
  }
  if (!record.canonical_url) {
    record.canonical_url = `https://datatracker.ietf.org/doc/${name}/`;
  }
  return record;
}

function normalizeEndpointQuery(query, endpoint) {
  const text = String(query?.text || '');
  if (!isIetfProviderEndpoint(endpoint)) return query;
  const documentName = resolveIetfDocumentName(text);
  const route = String(endpoint?.ietf_route || '').toUpperCase();
  if (documentName && (route === 'DOCUMENT_JSON' || route === 'DOCUMENT_API_EXACT' || route === 'RFC_EDITOR_JSON')) {
    return Object.freeze({ ...query, text: documentName });
  }
  return query;
}

function escapeSparqlLiteral(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
}

function compileQueryTemplate(template, plan) {
  if (!template) return queryText(plan);
  return String(template).replace(/\{([a-z_]+)\}/g, (match, name) => {
    if (name === 'search_term') return escapeSparqlLiteral(queryText(plan));
    const resolver = PLACEHOLDERS[name];
    if (!resolver) {
      const error = new Error(`unsupported query-template placeholder: ${name}`);
      error.code = 'SOURCE_QUERY_TEMPLATE_INVALID';
      throw error;
    }
    return String(resolver(plan));
  });
}

function applyTemplate(template, plan, endpoint = {}) {
  return String(template).replace(/\{([a-z_]+)\}/g, (match, name) => {
    if (name === 'query_payload') {
      return encodeURIComponent(compileQueryTemplate(endpoint.query_template, plan));
    }
    const resolver = PLACEHOLDERS[name];
    if (!resolver) {
      const error = new Error(`unsupported official source URL placeholder: ${name}`);
      error.code = 'SOURCE_TEMPLATE_INVALID';
      throw error;
    }
    return encodeURIComponent(resolver(plan));
  });
}

function mapField(item, specification) {
  if (typeof specification === 'string') return getPath(item, specification);
  if (!specification || typeof specification !== 'object' || Array.isArray(specification)) return specification;
  if (Object.hasOwn(specification, 'value')) return specification.value;
  if (specification.path) {
    const value = getPath(item, specification.path);
    if (value === undefined) return specification.default;
    return specification.stringify ? JSON.stringify(value) : value;
  }
  return Object.fromEntries(Object.entries(specification).map(([key, value]) => [key, mapField(item, value)]));
}

function mapRecord(item, endpoint, provider) {
  const mapped = Object.fromEntries(Object.entries(endpoint.field_map || {}).map(([field, spec]) => [field, mapField(item, spec)]));
  const fixed = endpoint.fixed_fields || {};
  const record = {
    ...fixed,
    ...mapped,
    source_id: mapped.source_id || fixed.source_id || endpoint.endpoint_id,
    source_family_id: mapped.source_family_id || fixed.source_family_id || provider.source_family_id,
    capability_id: mapped.capability_id || fixed.capability_id || endpoint.capability_id || 'current_official',
    source_role: String(mapped.source_role || fixed.source_role || 'OFFICIAL').toUpperCase(),
    authority_id: mapped.authority_id || fixed.authority_id || endpoint.authority_id || provider.provider_id,
    publisher_id: mapped.publisher_id || fixed.publisher_id || endpoint.publisher_id || endpoint.authority_id || provider.provider_id,
    publisher_name: mapped.publisher_name || fixed.publisher_name || endpoint.publisher_name || endpoint.authority_id || provider.provider_id,
    retrieval_trace: {
      ...(fixed.retrieval_trace || {}),
      ...(mapped.retrieval_trace || {}),
      provider_id: provider.provider_id,
      endpoint_id: endpoint.endpoint_id,
      current_pointer_verified: true
    },
    rights: { access: 'public', ...(fixed.rights || {}), ...(mapped.rights || {}) }
  };
  if (record.excerpt != null) record.excerpt = String(record.excerpt).slice(0, endpoint.maximum_excerpt_chars || 32_768);
  if (record.title != null) record.title = String(record.title).slice(0, 2048);
  return record;
}

function parseResponse(response, endpoint, provider) {
  const format = endpoint.response_format;
  const text = response.body.toString(endpoint.encoding || 'utf8');
  if (format === 'TEXT') {
    return [mapRecord({ body: text, url: response.url, title: endpoint.title || endpoint.endpoint_id }, {
      ...endpoint,
      field_map: {
        canonical_url: { value: response.url },
        canonical_record_id: { value: `${endpoint.endpoint_id}:${response.url}` },
        title: 'title', excerpt: 'body', ...(endpoint.field_map || {})
      }
    }, provider)];
  }
  let parsed;
  if (format === 'JSON') parsed = JSON.parse(text);
  else if (format === 'JSONL') parsed = text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  const records = getPath(parsed, endpoint.records_path || '');
  const normalizedRecords = endpoint.records_mode === 'OBJECT_VALUES'
    && records
    && typeof records === 'object'
    && !Array.isArray(records)
    ? Object.values(records)
    : records;
  const items = Array.isArray(normalizedRecords) ? normalizedRecords : normalizedRecords == null ? [] : [normalizedRecords];
  return items.slice(0, endpoint.maximum_records || 128).map((item) => mapRecord(item, endpoint, provider));
}

function normalizeEndpoint(raw, index, allowedHosts) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError(`endpoints[${index}] must be an object`);
  const endpointId = String(raw.endpoint_id || '').trim();
  if (!/^[a-z0-9][a-z0-9._-]{1,126}[a-z0-9]$/i.test(endpointId)) throw new TypeError(`endpoints[${index}].endpoint_id is invalid`);
  const urlTemplate = String(raw.url_template || '').trim();
  if (!urlTemplate) throw new TypeError(`endpoints[${index}].url_template is required`);
  const probeUrl = new URL(urlTemplate.replace(/\{[a-z_]+\}/g, 'probe'));
  if (probeUrl.protocol !== 'https:') throw new TypeError(`endpoints[${index}] must use HTTPS`);
  if (!allowedHosts.has(probeUrl.hostname.toLowerCase())) throw new TypeError(`endpoints[${index}] host is not included in allowed_hosts`);
  const responseFormat = String(raw.response_format || 'JSON').toUpperCase();
  if (!FORMATS.has(responseFormat)) throw new TypeError(`endpoints[${index}].response_format is unsupported`);
  const requestHeaders = raw.request_headers && typeof raw.request_headers === 'object' && !Array.isArray(raw.request_headers)
    ? Object.freeze(Object.fromEntries(Object.entries(raw.request_headers).map(([key, value]) => [String(key), String(value)])))
    : Object.freeze({});
  return Object.freeze({
    endpoint_id: endpointId,
    url_template: urlTemplate,
    ietf_route: raw.ietf_route ? String(raw.ietf_route).toUpperCase() : '',
    query_template: raw.query_template ? String(raw.query_template) : '',
    request_headers: requestHeaders,
    response_format: responseFormat,
    records_path: String(raw.records_path || ''),
    records_mode: String(raw.records_mode || 'ARRAY_OR_SINGLE').toUpperCase(),
    detail_url_field: raw.detail_url_field ? String(raw.detail_url_field) : '',
    detail_identity_field: raw.detail_identity_field ? String(raw.detail_identity_field) : '',
    detail_path_pattern: raw.detail_path_pattern ? new RegExp(String(raw.detail_path_pattern)) : null,
    field_map: Object.freeze({ ...(raw.field_map || {}) }),
    fixed_fields: Object.freeze({ ...(raw.fixed_fields || {}) }),
    authority_id: raw.authority_id ? String(raw.authority_id) : '',
    publisher_id: raw.publisher_id ? String(raw.publisher_id) : '',
    publisher_name: raw.publisher_name ? String(raw.publisher_name) : '',
    capability_id: raw.capability_id ? String(raw.capability_id) : 'current_official',
    title: raw.title ? String(raw.title) : endpointId,
    maximum_records: Math.max(1, Math.min(512, Number(raw.maximum_records || 128))),
    maximum_excerpt_chars: Math.max(256, Math.min(131_072, Number(raw.maximum_excerpt_chars || 32_768))),
    max_response_bytes: Math.max(1024, Math.min(32 * 1024 * 1024, Number(raw.max_response_bytes || 4 * 1024 * 1024))),
    timeout_ms: Math.max(100, Math.min(15_000, Number(raw.timeout_ms || 2500))),
    maximum_attempts: Math.max(1, Math.min(3, Number(raw.maximum_attempts || 1))),
    encoding: String(raw.encoding || 'utf8')
  });
}

function recordIdentity(record) {
  return String(record.canonical_record_id || record.record_id || record.id || record.canonical_url || record.url || '').trim();
}

function createFreeOfficialLiveProvider(options = {}) {
  const providerId = String(options.provider_id || '').trim();
  if (!providerId) throw new TypeError('provider_id is required');
  const allowedHosts = new Set((options.allowed_hosts || []).map((host) => String(host).toLowerCase()));
  if (!allowedHosts.size) throw new TypeError('allowed_hosts must not be empty');
  const sourceFamilyId = String(options.source_family_id || providerId);
  const sourceClass = String(options.source_class || 'FREE_OFFICIAL_LIVE').toUpperCase();
  if (!LIVE_SOURCE_CLASSES.has(sourceClass)) throw new TypeError(`unsupported live source_class: ${sourceClass}`);
  const provider = { provider_id: providerId, source_class: sourceClass, source_family_id: sourceFamilyId };
  const endpoints = (options.endpoints || []).map((endpoint, index) => normalizeEndpoint(endpoint, index, allowedHosts));
  if (!endpoints.length) throw new TypeError('endpoints must not be empty');
  const transport = options.transport || secureGet;
  const queryConcurrency = Math.max(1, Math.min(8, Number(options.query_concurrency || process.env.ASTERA_SEARCH_QUERY_CONCURRENCY || 4)));

  return Object.freeze({
    provider_id: providerId,
    source_class: sourceClass,
    source_family_id: sourceFamilyId,
    priority: Number.isInteger(options.priority) ? options.priority : 100,
    domains: Object.freeze([...(options.domains || [])].map((value) => String(value).toUpperCase())),
    capabilities: Object.freeze([...(options.capabilities || [])].map(String)),
    routing_terms: Object.freeze([...(options.routing_terms || [])].map(String)),
    latency_p50_ms: Math.max(1, Number(options.latency_p50_ms || 500)),
    latency_p95_ms: Math.max(1, Number(options.latency_p95_ms || 1500)),
    maximum_cost_minor: 0,
    certified: options.certified !== false,

    async search(plan, context = {}) {
      let bytes = 0, requests = 0;
      const queries = Array.isArray(plan.query_set) ? plan.query_set : [];
      const executions = await boundedMap(queries, queryConcurrency, async (query) => {
        const queryCandidates = [], queryFailures = [];
        let completedEndpoints = 0;
        for (const endpoint of endpoints) {
          const endpointQuery = normalizeEndpointQuery(query, endpoint);
          if (!shouldAttemptIetfEndpoint(endpoint, endpointQuery.text)) continue;
          const endpointQueryPlan = Object.freeze({ ...plan, query_set: Object.freeze([endpointQuery]) });
          const documentName = resolveIetfDocumentName(endpointQuery.text);
          let endpointError = null;
          for (let attempt = 1; attempt <= endpoint.maximum_attempts; attempt += 1) {
            try {
              const url = applyTemplate(endpoint.url_template, endpointQueryPlan, endpoint);
              const remaining = Number(context.deadline_at || 0) - Date.now();
              if (Number(context.deadline_at || 0) > 0 && remaining <= 0) {
                const error = new Error('official source deadline exhausted before request');
                error.code = 'SOURCE_DEADLINE_EXCEEDED';
                throw error;
              }
              requests += 1;
              const response = await transport(url, {
                allowedHosts: [...allowedHosts],
                maxBytes: endpoint.max_response_bytes,
                timeoutMs: Math.min(endpoint.timeout_ms, remaining > 0 ? Math.max(100, remaining) : endpoint.timeout_ms),
                headers: endpoint.request_headers,
                signal: context.signal
              });
              bytes += response.body.length;
              if (response.status < 200 || response.status >= 300) {
                const error = new Error(`official source returned HTTP ${response.status}`);
                error.code = `SOURCE_HTTP_${response.status}`;
                throw error;
              }
              let mappedRecords;
              if(endpoint.detail_url_field){
                // Search JSON is discovery only. Read the original record through the
                // same registered, pinned HTTPS transport and validate its identity.
                const parsed=JSON.parse(response.body.toString('utf8'));
                const items=getPath(parsed,endpoint.records_path);
                if(!Array.isArray(items))throw Object.assign(new Error('source search response records missing'),{code:'SOURCE_DISCOVERY_SCHEMA_INVALID'});
                mappedRecords=[];
                if(parsed.incomplete_results===true)queryFailures.push(Object.freeze({query_id:query.query_id,endpoint_id:endpoint.endpoint_id,code:'SOURCE_DISCOVERY_INCOMPLETE'}));
                for(const item of items.slice(0,endpoint.maximum_records)){
                  try{
                    const rawUrl=String(getPath(item,endpoint.detail_url_field)||'');
                    const detailUrl=new URL(rawUrl);
                    if(detailUrl.protocol!=='https:'||detailUrl.username||detailUrl.password||detailUrl.port||detailUrl.search||detailUrl.hash||
                       !allowedHosts.has(detailUrl.hostname.toLowerCase())||!endpoint.detail_path_pattern?.test(detailUrl.pathname))throw Object.assign(new Error('unregistered detail locator'),{code:'SOURCE_DETAIL_LOCATOR_INVALID'});
                    const left=getPath(item,endpoint.detail_identity_field);
                    if(left==null||!String(left).trim())throw Object.assign(new Error('missing discovery identity'),{code:'SOURCE_DETAIL_IDENTITY_INVALID'});
                    if(context.signal?.aborted||context.remaining_ms?.()<=1)throw Object.assign(new Error('detail cancelled or deadline reached'),{code:'SOURCE_DEADLINE_EXCEEDED'});
                    requests+=1;
                    const detail=await transport(detailUrl.toString(),{allowedHosts:[...allowedHosts],maximumRedirects:0,maxBytes:endpoint.max_response_bytes,
                      timeoutMs:Math.min(endpoint.timeout_ms,context.remaining_ms?.()||endpoint.timeout_ms),headers:endpoint.request_headers,signal:context.signal});
                    bytes+=detail.body.length;
                    if(detail.status<200||detail.status>=300)throw Object.assign(new Error('detail HTTP failure'),{code:'SOURCE_HTTP_'+detail.status});
                    const original=JSON.parse(detail.body.toString('utf8'));
                    if(detail.url!==detailUrl.toString()||String(getPath(original,endpoint.detail_identity_field))!==String(left)||
                       String(getPath(original,endpoint.detail_url_field))!==rawUrl)throw Object.assign(new Error('detail identity mismatch'),{code:'SOURCE_DETAIL_IDENTITY_MISMATCH'});
                    const record=mapRecord(original,endpoint,provider);
                    if(!recordIdentity(record)||!String(record.title||'').trim()||!String(record.excerpt||'').trim())throw Object.assign(new Error('detail has no usable original body'),{code:'SOURCE_DETAIL_CONTENT_EMPTY'});
                    mappedRecords.push({...record,retrieval_trace:{...record.retrieval_trace,search_used_for_discovery_only:true,detail_identity_verified:true,detail_url:detail.url}});
                  }catch(error){queryFailures.push(Object.freeze({query_id:query.query_id,endpoint_id:endpoint.endpoint_id,code:error.code||'SOURCE_DETAIL_FAILED'}));}
                }
              }else mappedRecords=parseResponse(response,endpoint,provider);
              completedEndpoints += 1;
              const records = mappedRecords.map((record) => finalizeIetfRecord({
                ...record,
                retrieval_trace: { ...(record.retrieval_trace || {}), query_id: query.query_id, query_role: query.role || query.class || null }
              }, endpoint, documentName));
              queryCandidates.push(...records);
              endpointError = null;
              break;
            } catch (error) {
              endpointError = error;
              const code = String(error.code || '');
              const retryable = code === 'SOURCE_TIMEOUT' || /^SOURCE_HTTP_(429|500|502|503|504)$/.test(code);
              if (!retryable || attempt >= endpoint.maximum_attempts) break;
            }
          }
          if (endpointError) {
            queryFailures.push(Object.freeze({
              query_id: query.query_id,
              endpoint_id: endpoint.endpoint_id,
              code: endpointError.code || 'SOURCE_REQUEST_FAILED',
              message: endpointError.message
            }));
          }
        }
        const status = queryCandidates.length ? 'FOUND' : completedEndpoints === 0 || queryFailures.length ? 'RETRIEVAL_FAILED' : 'NOT_FOUND';
        return Object.freeze({
          candidates: Object.freeze(queryCandidates),
          failures: Object.freeze(queryFailures),
          query_result: Object.freeze({
            query_id: String(query.query_id),
            retrieval_status: status,
            candidate_record_ids: Object.freeze([...new Set(queryCandidates.map(recordIdentity).filter(Boolean))].sort()),
            error_code: status === 'RETRIEVAL_FAILED' ? (queryFailures[0]?.code || 'OFFICIAL_SOURCE_ALL_FAILED') : null,
            failure_codes:Object.freeze(queryFailures.map(item=>item.code)),
            endpoint_count: endpoints.length,
            completed_endpoint_count: completedEndpoints
          })
        });
      });

      const candidates = executions.flatMap((item) => item.candidates);
      const failures = executions.flatMap((item) => item.failures);
      const queryResults = executions.map((item) => item.query_result);
      const completeQueries = queryResults.filter((item) => item.retrieval_status !== 'RETRIEVAL_FAILED' && !item.failure_codes.length).length;
      const hasCompletedEndpoint=queryResults.some(item=>item.completed_endpoint_count>0);
      return Object.freeze({
        coverage_state: completeQueries === queryResults.length ? 'COMPLETE_FOR_QUERY_SCOPE' : hasCompletedEndpoint ? 'PARTIAL_FOR_QUERY_SCOPE' : 'UNKNOWN',
        candidates: Object.freeze(candidates),
        query_results: Object.freeze(queryResults),
        current_watermark: Object.freeze({ provider_id: providerId, completed_at: new Date().toISOString(), coverage_state: completeQueries === queryResults.length ? 'COMPLETE' : hasCompletedEndpoint ? 'PARTIAL' : 'UNKNOWN' }),
        usage: Object.freeze({ requests, results: candidates.length, response_bytes: bytes, query_count: queries.length, query_concurrency: Math.min(queryConcurrency, Math.max(1, queries.length)) }),
        failures: Object.freeze(failures)
      });
    }
  });
}

module.exports = {
  applyTemplate,
  compileQueryTemplate,
  createFreeOfficialLiveProvider,
  escapeSparqlLiteral,
  finalizeIetfRecord,
  getPath,
  mapRecord,
  parseResponse,
  resolveIetfDocumentName,
  shouldAttemptIetfEndpoint
};
