'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createJsonProjectionProvider } = require('./json-projection-provider');
const { createFreeOfficialLiveProvider } = require('./free-official-live-provider');
const { createSearchDetailHtmlProvider } = require('./search-detail-html-provider');
const { createSearchDetailJsonProvider } = require('./search-detail-json-provider');
const { createStaticJsonFilterProvider } = require('./static-json-filter-provider');
const { createPostJsonProvider } = require('./post-json-provider');
const { createBsddLiveProvider } = require('./bsdd-live-provider');
const { secureGet } = require('./secure-http-transport');
const { createPacedTransport, createQuotaBoundTransport } = require('./paced-transport');
const { loadEvidenceSourceCatalog, validateCatalogProviderCoverage } = require('./source-catalog');
const { PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS, ROUTING_OVERRIDES } = require('./public-specialist-provider-definitions');
const { PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_ALL_DOMAIN, ROUTING_OVERRIDES_ALL_DOMAIN } = require('./public-specialist-provider-definitions-all-domain');
const { PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_SPECIALIST_EXPANSION, ROUTING_OVERRIDES_SPECIALIST_EXPANSION } = require('./public-specialist-provider-definitions-specialist-expansion');
const { PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_WORLD_KB, ROUTING_OVERRIDES_WORLD_KB } = require('./public-specialist-provider-definitions-world-kb');
const { PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_JURISDICTION_WAVE2, ROUTING_OVERRIDES_JURISDICTION_WAVE2 } = require('./public-specialist-provider-definitions-jurisdiction-wave2');
const { PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_PREVERIFIED_WAVE3, ROUTING_OVERRIDES_PREVERIFIED_WAVE3 } = require('./public-specialist-provider-definitions-preverified-wave3');
const { PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_RUNTIME_WAVE4, ROUTING_OVERRIDES_RUNTIME_WAVE4 } = require('./public-specialist-provider-definitions-runtime-wave4');
const { PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_RUNTIME_WAVE5, ROUTING_OVERRIDES_RUNTIME_WAVE5 } = require('./public-specialist-provider-definitions-runtime-wave5');

const FREE_SOURCE_CLASSES = new Set(['FREE_PROJECTION', 'FREE_OFFICIAL_LIVE']);
const RESERVED_PLACEHOLDER_BASE_HOSTS = Object.freeze(['example.com', 'example.net', 'example.org']);
const RESERVED_PLACEHOLDER_TLDS = Object.freeze(['example', 'invalid', 'localhost', 'test']);
const BLOCKED_PUBLIC_PROVIDER_IDS = new Set(['cpsc-recalls-search', 'swift-package-index-search']);
const RUNTIME_QUARANTINED_PROVIDER_IDS = new Set(['cpsc-recalls-api-verified']);
const REPLACED_BASE_PROVIDER_IDS = new Set(['data-gov-datasets']);
const REPLACED_PUBLIC_SPECIALIST_PROVIDER_IDS = new Set(['open-library-search']);
const REPLACED_SPECIALIST_PROVIDER_IDS = new Set(['nominatim-search', 'un-digital-library-search', 'go-packages-search', 'metacpan-search', 'met-museum-search']);
const REPLACED_WORLD_PROVIDER_IDS = new Set(['ecolex-search', 'pubmed-search']);
const WAVE5_REPLACED_PROVIDER_IDS = new Set(['huggingface-model-search']);
const PUBLIC_PROVIDER_RUNTIME_POLICIES = Object.freeze({
  'crossref-works': Object.freeze({ minimum_interval_ms: 1100, latency_p95_ms: 4000 })
});
const ACTIVE_PUBLIC_SPECIALIST = Object.freeze(PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS.filter((provider) => !REPLACED_PUBLIC_SPECIALIST_PROVIDER_IDS.has(provider.provider_id)));
const ACTIVE_SPECIALIST_EXPANSION = Object.freeze(PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_SPECIALIST_EXPANSION.filter((provider) => !BLOCKED_PUBLIC_PROVIDER_IDS.has(provider.provider_id) && !REPLACED_SPECIALIST_PROVIDER_IDS.has(provider.provider_id)));
const ACTIVE_WORLD_KB = Object.freeze(PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_WORLD_KB.filter((provider) => !REPLACED_WORLD_PROVIDER_IDS.has(provider.provider_id)));
const ACTIVE_PREVERIFIED_WAVE3 = Object.freeze(PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_PREVERIFIED_WAVE3.filter((provider) => !RUNTIME_QUARANTINED_PROVIDER_IDS.has(provider.provider_id)));
const PUBLIC_ROUTING_OVERRIDES = Object.freeze({
  ...ROUTING_OVERRIDES,
  ...ROUTING_OVERRIDES_ALL_DOMAIN,
  ...ROUTING_OVERRIDES_SPECIALIST_EXPANSION,
  ...ROUTING_OVERRIDES_WORLD_KB,
  ...ROUTING_OVERRIDES_JURISDICTION_WAVE2,
  ...ROUTING_OVERRIDES_PREVERIFIED_WAVE3,
  ...ROUTING_OVERRIDES_RUNTIME_WAVE4,
  ...ROUTING_OVERRIDES_RUNTIME_WAVE5
});

function configError(message, code = 'EVIDENCE_PROVIDER_CONFIG_INVALID') { const error = new Error(message); error.code = code; return error; }
function normalizeConfiguredHost(value) { return String(value || '').trim().toLowerCase().replace(/\.$/, ''); }
function isReservedPlaceholderHost(value) {
  const host = normalizeConfiguredHost(value); if (!host) return false;
  if (RESERVED_PLACEHOLDER_TLDS.some((tld) => host === tld || host.endsWith(`.${tld}`))) return true;
  return RESERVED_PLACEHOLDER_BASE_HOSTS.some((base) => host === base || host.endsWith(`.${base}`));
}
function assertNoPlaceholderOfficialHosts(raw, index) {
  const allowedHosts = Array.isArray(raw.allowed_hosts) ? raw.allowed_hosts : [];
  for (const host of allowedHosts) if (isReservedPlaceholderHost(host)) throw configError(`providers[${index}] placeholder host is forbidden for an enabled runtime provider: ${host}`, 'EVIDENCE_PROVIDER_PLACEHOLDER_HOST_FORBIDDEN');
  const templates = [raw.dictionary_url, raw.class_search_url, raw.endpoint?.url, raw.endpoint?.url_template, raw.search?.url_template, raw.detail?.url_template, ...(Array.isArray(raw.endpoints) ? raw.endpoints.map((endpoint) => endpoint?.url_template) : [])];
  for (const templateRaw of templates) {
    const template = String(templateRaw || '').trim(); if (!template) continue;
    let hostname; try { hostname = new URL(template.replace(/\{[a-z_]+\}/g, 'probe')).hostname; } catch { continue; }
    if (isReservedPlaceholderHost(hostname)) throw configError(`providers[${index}] placeholder host is forbidden for an enabled runtime provider: ${hostname}`, 'EVIDENCE_PROVIDER_PLACEHOLDER_HOST_FORBIDDEN');
  }
}
function readConfig(filePath) {
  const absolute = path.resolve(filePath); const base = JSON.parse(fs.readFileSync(absolute, 'utf8'));
  if (!base || typeof base !== 'object' || Array.isArray(base)) throw configError('evidence provider configuration must be an object');
  if (base.schema_version !== 'astera.evidence-providers.v1') throw configError('unsupported evidence provider configuration schema', 'EVIDENCE_PROVIDER_CONFIG_SCHEMA_UNSUPPORTED');
  if (!Array.isArray(base.providers)) throw configError('evidence provider configuration providers must be an array');
  const publicCatalog = String(base.source_catalog || '') === './evidence-source-catalog.public.json';
  const activeBaseProviders = base.providers.filter((provider) => !REPLACED_BASE_PROVIDER_IDS.has(provider?.provider_id));
  const assembledProviders = publicCatalog
    ? [
        ...activeBaseProviders,
        ...ACTIVE_PUBLIC_SPECIALIST,
        ...PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_ALL_DOMAIN,
        ...ACTIVE_SPECIALIST_EXPANSION,
        ...ACTIVE_WORLD_KB,
        ...PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_JURISDICTION_WAVE2,
        ...ACTIVE_PREVERIFIED_WAVE3,
        ...PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_RUNTIME_WAVE4,
        ...PUBLIC_SPECIALIST_PROVIDER_DEFINITIONS_RUNTIME_WAVE5
      ]
    : [...base.providers];
  const providers = publicCatalog ? assembledProviders.filter((provider) => !WAVE5_REPLACED_PROVIDER_IDS.has(provider?.provider_id)) : assembledProviders;
  const ids = new Set();
  for (const provider of providers) { const id = String(provider?.provider_id || ''); if (!id) continue; if (ids.has(id)) throw configError(`duplicate configured provider_id: ${id}`, 'EVIDENCE_PROVIDER_DUPLICATE'); ids.add(id); }
  return { absolute, parsed: { ...base, providers } };
}
function safeProviderId(value, index) { const id = String(value || '').trim(); if (!/^[a-z0-9][a-z0-9._-]{1,126}[a-z0-9]$/i.test(id)) throw configError(`providers[${index}].provider_id is invalid`); return id; }
function resolveDataFile(configFile, value, index) { if (typeof value !== 'string' || !value.trim()) throw configError(`providers[${index}].file_path is required`); const filePath = path.resolve(path.dirname(configFile), value); const stat = fs.statSync(filePath); if (!stat.isFile()) throw configError(`providers[${index}].file_path must reference a file`); return filePath; }
function sharedProviderFields(raw, index) { return { provider_id: safeProviderId(raw.provider_id, index), source_family_id: String(raw.source_family_id || raw.provider_id), priority: Number.isInteger(raw.priority) ? raw.priority : 100, domains: Array.isArray(raw.domains) ? raw.domains : [], capabilities: Array.isArray(raw.capabilities) ? raw.capabilities : [], routing_terms: Array.isArray(raw.routing_terms) ? raw.routing_terms : (PUBLIC_ROUTING_OVERRIDES[raw.provider_id] || []), latency_p50_ms: Number.isFinite(Number(raw.latency_p50_ms)) ? Math.max(1, Math.floor(Number(raw.latency_p50_ms))) : undefined, latency_p95_ms: Number.isFinite(Number(raw.latency_p95_ms)) ? Math.max(1, Math.floor(Number(raw.latency_p95_ms))) : undefined, certified: raw.certified !== false }; }
function runtimePolicy(raw) { return PUBLIC_PROVIDER_RUNTIME_POLICIES[raw.provider_id] || null; }
function runtimeTransport(raw) {
  if(raw.provider_id==='github-public-repositories')return createQuotaBoundTransport({transport:secureGet,limits:{search:{maximum:8,window_ms:60000},detail:{maximum:40,window_ms:3600000}}});
  const policy = runtimePolicy(raw);
  if (!policy?.minimum_interval_ms) return undefined;
  return createPacedTransport({ transport: secureGet, minimumIntervalMs: policy.minimum_interval_ms });
}
function buildProvider(configFile, raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw configError(`providers[${index}] must be an object`);
  const type = String(raw.type || 'JSON_PROJECTION').toUpperCase(); const common = sharedProviderFields(raw, index);
  if (type === 'JSON_PROJECTION') { const sourceClass = String(raw.source_class || 'FREE_PROJECTION').toUpperCase(); if (!FREE_SOURCE_CLASSES.has(sourceClass)) throw configError(`providers[${index}] must use a free source_class`, 'PAID_PROVIDER_CONFIGURATION_FORBIDDEN'); return createJsonProjectionProvider({ ...common, filePath: resolveDataFile(configFile, raw.file_path, index), source_class: sourceClass, latency_p95_ms: common.latency_p95_ms || 50 }); }
  if (Array.isArray(raw.catalog_source_ids) && raw.catalog_source_ids.includes('BSDD')) { assertNoPlaceholderOfficialHosts(raw, index); if (type !== 'FREE_OFFICIAL_HTTP' && type !== 'FREE_PUBLIC_HTTP' && type !== 'BSDD_PUBLIC_HTTP') throw configError(`providers[${index}] bSDD adapter requires a free HTTP provider type`, 'EVIDENCE_PROVIDER_TYPE_UNSUPPORTED'); return createBsddLiveProvider({ ...common, allowed_hosts: Array.isArray(raw.allowed_hosts) ? raw.allowed_hosts : ['api.bsdd.buildingsmart.org'], preferred_dictionary_codes: ['IFC', 'ETIM'], max_dictionary_scan: 80, dictionary_batch_size: 10, result_limit: 20, timeout_ms: 12000 }); }
  if (type === 'SEARCH_DETAIL_HTML') { assertNoPlaceholderOfficialHosts(raw, index); return createSearchDetailHtmlProvider({ ...common, catalog_source_ids: Array.isArray(raw.catalog_source_ids) ? raw.catalog_source_ids : [], allowed_hosts: Array.isArray(raw.allowed_hosts) ? raw.allowed_hosts : [], search: raw.search || {}, authority_id: raw.authority_id || raw.provider_id, publisher_name: raw.publisher_name || raw.authority_id || raw.provider_id }); }
  if (type === 'SEARCH_DETAIL_JSON') { assertNoPlaceholderOfficialHosts(raw, index); return createSearchDetailJsonProvider({ ...common, catalog_source_ids: Array.isArray(raw.catalog_source_ids) ? raw.catalog_source_ids : [], allowed_hosts: Array.isArray(raw.allowed_hosts) ? raw.allowed_hosts : [], search: raw.search || {}, detail: raw.detail || {}, authority_id: raw.authority_id || raw.provider_id, publisher_name: raw.publisher_name || raw.authority_id || raw.provider_id, source_role: raw.source_role || 'OFFICIAL', timeout_ms: raw.timeout_ms, maximum_attempts: raw.maximum_attempts, request_headers: raw.request_headers || {} }); }
  if (type === 'STATIC_JSON_FILTER') { assertNoPlaceholderOfficialHosts(raw, index); return createStaticJsonFilterProvider({ ...common, catalog_source_ids: Array.isArray(raw.catalog_source_ids) ? raw.catalog_source_ids : [], allowed_hosts: Array.isArray(raw.allowed_hosts) ? raw.allowed_hosts : [], endpoint: raw.endpoint || {}, latency_p50_ms: common.latency_p50_ms || 80, latency_p95_ms: common.latency_p95_ms || 500 }); }
  if (type === 'POST_JSON') { assertNoPlaceholderOfficialHosts(raw, index); return createPostJsonProvider({ ...common, catalog_source_ids: Array.isArray(raw.catalog_source_ids) ? raw.catalog_source_ids : [], allowed_hosts: Array.isArray(raw.allowed_hosts) ? raw.allowed_hosts : [], endpoint: raw.endpoint || {}, latency_p50_ms: common.latency_p50_ms || 700, latency_p95_ms: common.latency_p95_ms || 2500 }); }
  if (type === 'FREE_OFFICIAL_HTTP' || type === 'FREE_PUBLIC_HTTP') { const policy = runtimePolicy(raw); assertNoPlaceholderOfficialHosts(raw, index); return createFreeOfficialLiveProvider({ ...common, source_class: type === 'FREE_PUBLIC_HTTP' ? 'FREE_PROJECTION' : 'FREE_OFFICIAL_LIVE', allowed_hosts: Array.isArray(raw.allowed_hosts) ? raw.allowed_hosts : [], endpoints: Array.isArray(raw.endpoints) ? raw.endpoints : [], transport: runtimeTransport(raw), latency_p50_ms: common.latency_p50_ms || 500, latency_p95_ms: policy?.latency_p95_ms || common.latency_p95_ms || 1500 }); }
  throw configError(`providers[${index}].type is unsupported: ${type}`, 'EVIDENCE_PROVIDER_TYPE_UNSUPPORTED');
}
function loadEvidenceProviders(options = {}) {
  const filePath = options.configFile || process.env.ASTERA_EVIDENCE_PROVIDER_CONFIG; if (!filePath) return Object.freeze([]);
  const { absolute, parsed } = readConfig(filePath); const catalog = loadEvidenceSourceCatalog(absolute, parsed.source_catalog); if (catalog) validateCatalogProviderCoverage(catalog, parsed.providers);
  const providers = parsed.providers.filter((provider) => provider.enabled !== false).map((provider, index) => buildProvider(absolute, provider, index));
  const ids = new Set(); for (const provider of providers) { if (ids.has(provider.provider_id)) throw configError(`duplicate configured provider_id: ${provider.provider_id}`, 'EVIDENCE_PROVIDER_DUPLICATE'); ids.add(provider.provider_id); }
  return Object.freeze(providers);
}
module.exports = { FREE_SOURCE_CLASSES, BLOCKED_PUBLIC_PROVIDER_IDS, RUNTIME_QUARANTINED_PROVIDER_IDS, REPLACED_BASE_PROVIDER_IDS, REPLACED_PUBLIC_SPECIALIST_PROVIDER_IDS, REPLACED_SPECIALIST_PROVIDER_IDS, REPLACED_WORLD_PROVIDER_IDS, WAVE5_REPLACED_PROVIDER_IDS, PUBLIC_PROVIDER_RUNTIME_POLICIES, isReservedPlaceholderHost, loadEvidenceProviders, readConfig };
