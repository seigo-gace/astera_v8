'use strict';

const { createGeneralWebSearchProvider } = require('../src/evidence-search/providers/general-web-search-provider');
const { normalizeProviderResult } = require('../src/evidence-search/evidence/normalizer');
const { classifyOfficialDocument } = require('../src/evidence-search/providers/official-document-source');
const { KbTargetRegistry } = require('../src/evidence-search/core/kb-target-registry');
const { assembleRuntimeProviders } = require('../src/evidence-search/providers/runtime-provider-assembly');
const {loadEvidenceProviders,readConfig}=require('../src/evidence-search/providers/config-loader');
const {loadEvidenceSourceCatalog}=require('../src/evidence-search/providers/source-catalog');
const {attachKbTargetsToProviders}=require('../src/evidence-search/providers/kb-target-aware-provider');
const {compileQueryPlan}=require('../src/evidence-search/core/query-plan-compiler');
function buildRuntime() {
  const path=require('node:path');
  const {absolute,parsed}=readConfig(path.join(__dirname,'..','config','evidence-providers.public.json'));
  const registry=KbTargetRegistry.load();
  const dedicatedProviders=attachKbTargetsToProviders(loadEvidenceProviders({configFile:absolute}),registry,{providerDefinitions:parsed.providers,sourceCatalog:loadEvidenceSourceCatalog(absolute,parsed.source_catalog),requireBinding:true,limit:32});
  return assembleRuntimeProviders({registry,dedicatedProviders,generalWebOptions:{resultLimit:4}});
}
const createEvidenceSearchModule = require('../src/evidence-search/module');

const collectionRelease=process.argv.includes('--collection-release');
async function runGeneral() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  try {
    const started = Date.now();
    const provider = createGeneralWebSearchProvider({ resultLimit: 4 });
    const raw = await provider.search({
      query_set: [{ query_id: 'live_general_1', text: 'Node.js official documentation event loop' },{query_id:'live_general_compact',text:'Node.js event loop'}],
      maximum_results: 8,
      domain_lens: { id: 'G29', taxonomy_version: '1.0.0' }
    }, { signal: controller.signal });
    console.log(JSON.stringify({status:'GENERAL_WEB_LIVE_DIAGNOSTIC',duration_ms:Date.now()-started,coverage_state:raw.coverage_state,query_results:raw.query_results},null,2));
    const normalized = normalizeProviderResult(raw, provider);
    const candidates = normalized.candidates;
    if (!candidates.length) throw new Error('FREE_GENERAL_WEB live smoke returned no destination-page candidates');
    if (!candidates.some((candidate) => candidate.excerpt && candidate.canonical_locator?.url)) {
      throw new Error('FREE_GENERAL_WEB live smoke did not retrieve actual destination-page content');
    }
    if (candidates.some((candidate) => /^(?:https:\/\/)(?:[^/]*\.)?(?:duckduckgo\.com|api\.mwmbl\.org|puri\.li)(?:[/:]|$)/i.test(candidate.canonical_locator?.url || ''))) {
      throw new Error('search-engine result page leaked into evidence candidates');
    }
    if (candidates.some((candidate) => candidate.source_role !== (classifyOfficialDocument(candidate.canonical_locator?.url) ? 'OFFICIAL' : 'SECONDARY'))) {
      throw new Error('general web authority classification is inconsistent');
    }
    // The collection contract needs real relevant material from different publishers,
    // not universal reachability of every public URL returned by an index.
    // The legacy strict check below still fails on any observed incomplete coverage.
    const matching=candidates.filter(c=>c.retrieval_trace?.fetched_actual_page===true&&c.retrieval_trace?.search_result_used_as_evidence===false&&/node(?:\.js|js)/i.test(c.excerpt)&&/event\s+loop/i.test(c.excerpt));
    const sites=new Set(matching.map(c=>new URL(c.canonical_locator.url).hostname.replace(/^www\./,'')));
    const found=raw.query_results.some(q=>q.retrieval_status==='FOUND');
    const partialTruthful=raw.coverage_state==='COMPLETE_FOR_QUERY_SCOPE'||raw.query_results.some(q=>q.retrieval_status==='RETRIEVAL_FAILED'||q.failure_codes?.length);
    const collectionPass=found&&sites.size>=2&&partialTruthful;
    console.log(JSON.stringify({status:collectionPass?'GENERAL_COLLECTION_RELEASE_OK':'GENERAL_COLLECTION_RELEASE_FAILED',matching_count:matching.length,publisher_host_count:sites.size,coverage:raw.coverage_state,urls:matching.map(c=>c.canonical_locator.url),partial_truthful:partialTruthful}));
    if(collectionRelease){if(!collectionPass)throw Error('insufficient actual relevant general sources');return;}
    if (raw.coverage_state !== 'COMPLETE_FOR_QUERY_SCOPE') throw new Error('FREE_GENERAL_WEB live query did not complete: ' + String(raw.coverage_state));
    if (raw.query_results?.[0]?.retrieval_status !== 'FOUND') throw new Error('FREE_GENERAL_WEB live query did not fetch evidence for planned query');
    console.log(JSON.stringify({
      status: 'FREE_GENERAL_WEB_LIVE_SEARCH_OK',
      provider_id: provider.provider_id,
      duration_ms: Date.now() - started,
      candidate_count: candidates.length,
      coverage_state: raw.coverage_state,
      query_status: raw.query_results[0].retrieval_status,
      sample_urls: candidates.slice(0, 3).map((candidate) => candidate.canonical_locator.url),
      search_result_used_as_evidence: false
    }, null, 2));
  } finally {
    clearTimeout(timer);
  }
}
async function runVersionedNode(runtime) {
  // Representative version-specific request through the complete runtime assembly, not historical replay.
  const official = runtime.fallbackProvider;
  if (!official || runtime.remainingUnboundTargetIds.length) throw new Error('runtime binding incomplete');
  const requestId = 'live-node-versioned-' + Date.now();
  const {result} = await createEvidenceSearchModule({providers:runtime.providers}).execute({
    schema_version:'astera.evidence-search.module-request.v1', operation:'SEARCH_EVIDENCE',
    context:{request_id:requestId},
    payload:{request_id:requestId, result_mode:'COLLECT_ONLY', question:'Node.js v22.14.0 test runner node:test', domain_lens:{id:'G29'},
      conditions:[{class:'CORE',field:'text',operator:'CONTAINS',expected_value:'node:test'},{class:'REQUIRED_CONTEXT',field:'version',operator:'EQ',expected_value:'22.14.0'}],
      deadline_ms:20000,maximum_results:16}
  });
  const execution = result.provider_execution.initial.find(x => x.provider_id === official.provider_id);
  const expected = 'https://nodejs.org/download/release/v22.14.0/docs/api/test.html';
  const records = execution?.query_results?.flatMap(x => x.candidate_record_ids || []) || [];
  console.log(JSON.stringify({status:'VERSIONED_NODE_LIVE_DIAGNOSTIC',request_id:requestId,duration_ms:result.duration_ms,quality:result.quality,final_status:result.status,adopted_count:result.evidence.length,route_execution:result.route_execution,provider_execution:result.provider_execution,query_execution:result.query_execution},null,2));
  if (!records.includes(expected) || !result.route_execution.specialist_authoritative.attempted || !result.route_execution.general_current.attempted || result.route_execution.distinct_provider_count < 2) throw new Error('versioned official acquisition or dual-route execution failed');
  if (result.status !== 'FINAL_VALID' && result.evidence.length !== 0) throw new Error('non-final evidence leaked');
  console.log('VERSIONED_NODE_LIVE_ACQUISITION_OK');
  if (!result.provider_execution.initial.some(x => x.provider_id === 'github-public-repositories')) throw new Error('registered GitHub provider not selected in full runtime');
  if (result.status !== 'COLLECTION_COMPLETE' || !result.collection?.candidates?.some(c=>c.canonical_record_id===expected && c.excerpt && c.canonical_locator?.url===expected) || result.evidence.length!==0 || !result.collection.assessment.accepted_candidate_ids.some(id=>result.collection.candidates.some(c=>c.candidate_id===id&&c.canonical_record_id===expected))) throw new Error('AI caller did not receive accepted registered KB original source');
  console.log(JSON.stringify({status:'VERSIONED_NODE_LIVE_COLLECTION_OK',collection_status:result.collection.status,candidate_count:result.collection.candidate_count,decision_authority:result.collection.decision_authority,assessment:result.collection.assessment}));
}
async function runGithub(runtime){
  const provider=runtime.providers.find(p=>p.provider_id==='github-public-repositories');
  const plan=compileQueryPlan({question:'repo:nodejs/node "test runner"',domain_lens:{id:'G29'}});
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000),deadline=Date.now()+15000;
  try{
    const raw=await provider.search({domain_lens:plan.domain_lens,query_set:plan.primary_query_set},{signal:controller.signal,deadline_at:deadline,remaining_ms:()=>Math.max(1,deadline-Date.now())});
    const verified=raw.candidates.filter(r=>r.retrieval_trace?.detail_identity_verified===true);
    console.log(JSON.stringify({status:'GITHUB_PUBLIC_ORIGINAL_DIAGNOSTIC',provider_id:provider.provider_id,coverage:raw.coverage_state,verified_count:verified.length,query_results:raw.query_results,records:verified.map(r=>({url:r.canonical_url,role:r.source_role,original_body_chars:r.excerpt.length}))},null,2));
    if(!verified.length||verified.some(r=>r.source_role!=='SECONDARY'||!r.excerpt||r.retrieval_trace.independence_unverified!==true))throw new Error('GitHub original issue acquisition failed');
    console.log('GITHUB_PUBLIC_ORIGINAL_ACQUISITION_OK');
  }finally{clearTimeout(timer);}
}
const runtime=buildRuntime();
// Share quota and avoid simultaneous GitHub searches against the same public allowance.
const integrated = Promise.allSettled([runVersionedNode(runtime)]).then(async ([first]) => {
  const [second]=await Promise.allSettled([runGithub(runtime)]);
  return [first,second];
});
Promise.all([Promise.allSettled([runGeneral()]),integrated]).then(parts=>parts.flat()).then(results=>{
  for (const [index,result] of results.entries()) if(result.status==='rejected') {
    console.error(JSON.stringify({case:['general','versioned-node','github-public-original'][index],status:'FAILED',error:result.reason?.message,code:result.reason?.code||null}));
    // GitHub issue discovery is an optional supplement, not either required search route.
    // Preserve its failure in the diagnostic; legacy strict smoke remains unchanged.
    if(!collectionRelease||index!==2)process.exitCode=1;
  }
  if(collectionRelease&&!process.exitCode)console.log('EVIDENCE_COLLECTION_RELEASE_OK');
});
