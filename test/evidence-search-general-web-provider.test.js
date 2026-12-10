'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { compileQueryPlan } = require('../src/evidence-search/core/query-plan-compiler');
const { ProviderRegistry } = require('../src/evidence-search/providers/provider-registry');
const { normalizeProviderResult } = require('../src/evidence-search/evidence/normalizer');
const {
  createGeneralWebSearchProvider,
  normalizeResultUrl,
  parseDuckDuckGoResults
} = require('../src/evidence-search/providers/general-web-search-provider');

test('DuckDuckGo non-JS result links are decoded into destination URLs', () => {
  const target = 'https://example.org/reference?q=alpha';
  const href = `//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&rut=deadbeef`;
  assert.equal(normalizeResultUrl(href), target);
  const html = `<a class="result__a" href="${href}">Example Reference</a>`;
  const records = parseDuckDuckGoResults(html, 'DUCKDUCKGO_HTML');
  assert.equal(records.length, 1);
  assert.equal(records[0].url, target);
  assert.equal(records[0].title, 'Example Reference');
});

test('free general web search fetches the destination page and never uses the search result page as evidence', async () => {
  const destination = 'https://example.org/reference';
  const searchHtml = `<html><body>
    <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(destination)}">Search Result Title</a>
    <div class="result__snippet">SEARCH_ENGINE_SNIPPET_ONLY</div>
  </body></html>`;
  const provider = createGeneralWebSearchProvider({
    resultLimit: 2,
    searchGet: async () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(searchHtml) }),
    pageGet: async (url) => ({
      url,
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: Buffer.from('<html><head><title>Actual Source Page</title></head><body>This is the actual source page content retrieved from the destination URL. It is long enough to qualify as evidence material and is not a search-engine snippet.</body></html>')
    })
  });
  const raw = await provider.search({
    query_set: [{ query_id: 'q1', text: 'example reference' }],
    maximum_results: 8,
    domain_lens: null
  }, {});
  assert.equal(raw.query_results[0].retrieval_status, 'FOUND');
  assert.equal(raw.candidates.length, 1);
  assert.equal(raw.candidates[0].canonical_url, destination);
  assert.equal(raw.candidates[0].source_role, 'SECONDARY');
  assert.equal(raw.candidates[0].retrieval_trace.fetched_actual_page, true);
  assert.equal(raw.candidates[0].retrieval_trace.search_result_used_as_evidence, false);
  assert.match(raw.candidates[0].excerpt, /actual source page content/i);
  assert.doesNotMatch(raw.candidates[0].excerpt, /SEARCH_ENGINE_SNIPPET_ONLY/);

  const normalized = normalizeProviderResult(raw, provider);
  assert.equal(normalized.candidates[0].source_class, 'FREE_GENERAL_WEB');
  assert.equal(normalized.candidates[0].canonical_locator.url, destination);
});

test('free general web provider is selected by default even when no domain lens or KB routing term exists', () => {
  const provider = createGeneralWebSearchProvider({
    searchGet: async () => ({ status: 200, headers: {}, body: Buffer.from('') }),
    pageGet: async () => null
  });
  const registry = new ProviderRegistry([provider]);
  const plan = compileQueryPlan({ question: '通常検索で無料の候補を探す' });
  assert.equal(plan.source_policy.free_general_web, true);
  const selected = registry.select(plan, 'INITIAL');
  assert.deepEqual(selected.map((item) => item.provider_id), ['free-general-web-search']);
});

test('general web coverage is complete only if every planned query ran without retrieval failure', async () => {
  const destination = 'https://example.org/reference';
  const searchHtml = '<a class="result__a" href="//duckduckgo.com/l/?uddg=' + encodeURIComponent(destination) + '">Reference</a>';
  const provider = createGeneralWebSearchProvider({
    searchGet: async () => ({ status: 200, headers: {}, body: Buffer.from(searchHtml) }),
    pageGet: async (url) => ({
      url, status: 200, headers: { 'content-type': 'text/html' },
      body: Buffer.from('<title>Primary reference</title><p>Actual independent source details are present on this retrieved public page and are long enough to extract.</p>')
    })
  });
  const queries = Array.from({ length: 5 }, (_, i) => ({ query_id: 'q' + i, text: 'reference' }));
  const complete = await provider.search({ query_set: queries.slice(0, 3) }, {});
  assert.equal(complete.query_results.length, 3);
  assert.equal(complete.coverage_state, 'COMPLETE_FOR_QUERY_SCOPE');
  const capped = await provider.search({ query_set: queries }, {});
  assert.equal(capped.coverage_state, 'PARTIAL_FOR_QUERY_SCOPE');
  assert.equal(capped.query_results[4].error_code, 'GENERAL_WEB_QUERY_LIMIT');
  const failedProvider = createGeneralWebSearchProvider({ searchGet: async () => { throw new Error('network failed'); } });
  const failed = await failedProvider.search({ query_set: queries.slice(0, 1) }, {});
  assert.equal(failed.coverage_state, 'PARTIAL_FOR_QUERY_SCOPE');
});

test('general web query budget preserves a counter query and reports omitted queries in original order', async () => {
  const searched = [];
  const provider = createGeneralWebSearchProvider({
    searchGet: async (url) => {
      searched.push(new URL(url).searchParams.get('q'));
      return { status: 200, headers: {}, body: Buffer.from('no matching links') };
    }
  });
  const queries = [
    { query_id: 'q1', text: 'primary-a', role: 'PRIMARY' },
    { query_id: 'q2', text: 'official-a', role: 'OFFICIAL' },
    { query_id: 'q3', text: 'independent-a', role: 'INDEPENDENT' },
    { query_id: 'q4', text: 'version-a', role: 'VERSION' },
    { query_id: 'q5', text: 'counter-a', role: 'COUNTER' }
  ];
  const result = await provider.search({ query_set: queries }, {});
  assert.deepEqual(result.query_results.map((row) => row.query_id), queries.map((q) => q.query_id));
  assert.equal(result.query_results[3].error_code, 'GENERAL_WEB_QUERY_LIMIT');
  assert.notEqual(result.query_results[4].error_code, 'GENERAL_WEB_QUERY_LIMIT');
  assert.ok(searched.includes('counter-a'));
  assert.equal(result.coverage_state, 'PARTIAL_FOR_QUERY_SCOPE');
});

test('documented public search API uses original pages, never snippets, keys or payment',async()=>{
 const calls=[];
 const provider=createGeneralWebSearchProvider({mwmblGet:async(url,opts)=>{
   calls.push(url);assert.equal(new URL(url).hostname,'api.mwmbl.org');assert.equal(new URL(url).searchParams.has('api_key'),false);assert.equal(opts.maximumRedirects,0);
   return {status:200,headers:{},body:Buffer.from(JSON.stringify({results:[{url:'https://example.org/a',title:'Reference',content:'SNIPPET_NOT_EVIDENCE'},{url:'https://api.mwmbl.org/api/v2/search/?q=other',title:'Search engine'}],monthly_usage:1,monthly_limit:1000}))};
 },searchGet:async()=>{throw Error('DDG should not run');},pageGet:async url=>({url,status:200,headers:{'content-type':'text/html'},body:Buffer.from('<title>Original</title><main>This is the original publisher document with enough substantive content to be retained independently of a search-engine snippet.</main>')})});
 const result=await provider.search({query_set:[{query_id:'m1',text:'a public technical claim'}]});
 assert.equal(calls.length,1);assert.equal(result.query_results[0].retrieval_status,'FOUND');assert.equal(result.candidates.length,1);assert.equal(result.candidates[0].retrieval_trace.discovered_via,'MWMBL_PUBLIC_API_V2');assert.doesNotMatch(result.candidates[0].excerpt,/SNIPPET_NOT_EVIDENCE/);
});
test('public search API obeys the per-second limit and stops on server rate limiting',async()=>{
 const {createMwmblDiscovery}=require('../src/evidence-search/providers/general-web-search-provider');
 let t=Date.UTC(2026,11,10),calls=[];
 const discover=createMwmblDiscovery({now:()=>t,wait:async ms=>{t+=ms;},transport:async()=>{calls.push(t);return calls.length===2?{status:429,headers:{'retry-after':'120'}}:{status:200,headers:{},body:Buffer.from(JSON.stringify({results:[]}))};}});
 await discover('first');await assert.rejects(discover('second'),{code:'MWMBL_RATE_LIMIT'});
 await assert.rejects(discover('third'),{code:'MWMBL_LOCAL_QUOTA'});assert.equal(calls.length,2);assert.ok(calls[1]-calls[0]>=1000);
});

test('independent public discovery APIs combine distinct original URLs and fill from remaining results',async()=>{
 const payload=results=>({status:200,headers:{},body:Buffer.from(JSON.stringify({results}))});
 const calls=[];
 const provider=createGeneralWebSearchProvider({resultLimit:2,searchGet:async()=>{throw Error('unexpected DDG');},
  puriliGet:async(url,opts)=>{assert.equal(new URL(url).searchParams.get('exact'),'1');return payload([{url:'https://blocked.example/a',title:'blocked'},{url:'https://third.example/b',title:'third'}]);},
  mwmblGet:async()=>payload([{url:'https://first.example/a',title:'first'},{url:'https://third.example/b',title:'duplicate'}]),
  pageGet:async url=>{calls.push(url);return {url,status:url.includes('blocked')?403:200,headers:{'content-type':'text/html'},body:Buffer.from('<title>Original source</title><main>Actual original publisher content, independently retrieved from its public website and sufficiently long to qualify.</main>')};}});
 const result=await provider.search({query_set:[{query_id:'q1',text:'technical subject'}]});
 assert.equal(result.candidates.length,2);assert.equal(calls.length,3);assert.equal(result.coverage_state,'PARTIAL_FOR_QUERY_SCOPE');assert.ok(result.query_results[0].failure_codes.includes('GENERAL_WEB_PAGE_HTTP_403'));assert.equal(result.query_results[0].retrieval_status,'FOUND');
});

test('weak first-wave pages trigger bounded additional retrieval, using metadata only to rank URLs',async()=>{
 const urls=['https://other.example/a','https://other.example/b','https://specific.example/a','https://second.example/b'];
 const payload=results=>({status:200,headers:{},body:Buffer.from(JSON.stringify({results}))});
 const called=[];
 const provider=createGeneralWebSearchProvider({resultLimit:2,searchGet:async()=>{throw Error('unexpected DDG');},
  mwmblGet:async()=>payload(urls.map((url,i)=>({url,title:i===2?'JavaScript single-threaded language':'Other subject'}))),
  pageGet:async url=>{called.push(url);return {url,status:200,headers:{'content-type':'text/html'},body:Buffer.from('<title>Original source</title><main>'+ (url===urls[2]||url===urls[3]?'JavaScript is a single-threaded language. A detailed discussion of execution and the event loop follows.':'This public document explains another subject with enough text to be retrieved as an original page but no matching topic.')+'</main>')};}});
 const result=await provider.search({query_set:[{query_id:'q1',text:'JavaScript is a single-threaded language'}]});
 assert.equal(called[0],urls[2]);assert.ok(called.includes(urls[3]));assert.ok(called.length<=4);
 assert.ok(result.candidates.some(x=>x.canonical_url===urls[2]));assert.ok(result.candidates.some(x=>x.canonical_url===urls[3]));
});


test('discovery descriptions prioritize actual page fetch without becoming evidence',async()=>{
 const claim='JavaScript is a single-threaded language';
 const urls=['https://unrelated.example/a','https://relevant.example/b','https://other.example/c'];
 const rows=[{url:urls[0],title:'Threaded Rust application'},{url:urls[1],title:'Runtime introduction',content:claim+' DISCOVERY_METADATA_ONLY'},{url:urls[2],title:'Programming language index'}];
 const fetched=[];
 const provider=createGeneralWebSearchProvider({resultLimit:1,searchGet:async()=>{throw Error('unexpected DDG');},
  mwmblGet:async()=>({status:200,headers:{},body:Buffer.from(JSON.stringify({results:rows}))}),
  pageGet:async url=>{fetched.push(url);return {url,status:200,headers:{'content-type':'text/html'},body:Buffer.from('<title>Original</title><main>JavaScript is a single-threaded language. This independent publisher explains the execution model with a detailed example.</main>')};}});
 const result=await provider.search({query_set:[{query_id:'q1',text:claim}]});
 assert.equal(fetched[0],urls[1]);
 assert.equal(result.candidates[0].canonical_url,urls[1]);
 assert.doesNotMatch(result.candidates[0].excerpt,/DISCOVERY_METADATA_ONLY/);
 assert.equal(result.candidates[0].retrieval_trace.search_result_used_as_evidence,false);
});

test('collection original preserves paragraph boundaries but not heading-only assertions',async()=>{
 const url='https://example.org/http';
 const provider=createGeneralWebSearchProvider({searchGet:async()=>({status:200,headers:{},body:Buffer.from('<a class="result__a" href="'+url+'">HTTP documentation</a>')}),
  pageGet:async()=>({url,status:200,headers:{'content-type':'text/html'},body:Buffer.from('<html><head><title>HTTP is a stateless protocol.</title></head><main><h2>HTTP is a stateless protocol.</h2><p>Publisher introduction discusses the transport.</p><p>HTTP is also known as a\n<strong>stateless protocol</strong> because requests can be processed independently.</p></main></html>')})});
 const raw=await provider.search({result_mode:'COLLECT_ONLY',query_set:[{query_id:'q1',text:'HTTP is a stateless protocol'}]});
 const normalized=normalizeProviderResult(raw,provider).candidates[0];
 assert.equal(normalized.retrieval_trace.original_block_boundaries,true);
 assert.match(normalized.excerpt,/transport\.\nHTTP is also known as a stateless protocol/);
 assert.doesNotMatch(normalized.excerpt,/HTTP is a stateless protocol\./);
});
