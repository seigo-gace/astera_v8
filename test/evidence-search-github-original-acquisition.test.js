'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createFreeOfficialLiveProvider}=require('../src/evidence-search/providers/free-official-live-provider');
const {createQuotaBoundTransport}=require('../src/evidence-search/providers/paced-transport');
const config=require('../config/evidence-providers.public.json').providers.find(p=>p.provider_id==='github-public-repositories');
const issueUrl='https://api.github.com/repos/nodejs/node/issues/123';
const publicUrl='https://github.com/nodejs/node/issues/123';
const detail={id:123,url:issueUrl,html_url:publicUrl,title:'Test runner report',body:'This is the original issue body, not the search result snippet.',user:{login:'contributor'},created_at:'2025-01-01T00:00:00Z',updated_at:'2025-01-02T00:00:00Z'};
const response=(url,value,status=200)=>({url,status,headers:{},body:Buffer.from(JSON.stringify(value))});
function provider(transport){return createFreeOfficialLiveProvider({...config,source_class:'FREE_OFFICIAL_LIVE',endpoints:[config.endpoints[1]],transport});}
test('original public issue detail is fetched and bound to the discovered identity',async()=>{
 const calls=[];const p=provider(async url=>{calls.push(url);return url.includes('/search/')?response(url,{items:[{...detail,body:'SEARCH_ONLY'}]}):response(url,detail);});
 const raw=await p.search({query_set:[{query_id:'q',text:'node test runner'}]});
 assert.equal(calls.length,2);assert.equal(calls[1],issueUrl);
 assert.equal(raw.candidates[0].excerpt,detail.body);assert.equal(raw.candidates[0].source_role,'SECONDARY');
 assert.equal(raw.candidates[0].retrieval_trace.detail_identity_verified,true);assert.equal(raw.candidates[0].retrieval_trace.independence_unverified,true);
});
test('mismatched detail identity and unexpected host cannot become evidence',async()=>{
 const p=provider(async url=>url.includes('/search/')?response(url,{items:[detail,{...detail,url:'https://example.org/repos/nodejs/node/issues/123'}]}):response(url,{...detail,id:999}));
 const raw=await p.search({query_set:[{query_id:'q',text:'test'}]});
 assert.equal(raw.candidates.length,0);assert.equal(raw.query_results[0].retrieval_status,'RETRIEVAL_FAILED');
 assert.deepEqual(raw.query_results[0].failure_codes,['SOURCE_DETAIL_IDENTITY_MISMATCH','SOURCE_DETAIL_LOCATOR_INVALID']);
});
test('local admission respects public search quotas without retrying',async()=>{
 let time=1000,calls=0;const get=createQuotaBoundTransport({transport:async()=>{calls++;return {status:200,headers:{}};},now:()=>time,limits:{search:{maximum:1,window_ms:60000},detail:{maximum:1,window_ms:3600000}}});
 await get('https://api.github.com/search/issues');await assert.rejects(get('https://api.github.com/search/repositories'),{code:'SOURCE_LOCAL_RATE_LIMIT'});
 assert.equal(calls,1);time+=60000;await get('https://api.github.com/search/issues');assert.equal(calls,2);
});

test('registered repository provider selects its exact bound target for declared technical routing terms without a domain',()=>{
 const {KbTargetRegistry}=require('../src/evidence-search/core/kb-target-registry');
 const {attachKbTargets}=require('../src/evidence-search/providers/kb-target-aware-provider');
 const registry=KbTargetRegistry.load();
 const p=attachKbTargets({...provider(async()=>response(issueUrl,detail)),routing_terms:['node','github']},registry,{requireBinding:true,catalogSources:[{source_id:'GITHUB_PUBLIC',official_url:'https://github.com/',name:'GitHub Public Repositories'}]});
 const plan={primary_query_set:[{text:'Node.js v22.14.0 test runner node:test'}]};
 assert.equal(p.target_matcher(plan).length,1);
 assert.equal(p.target_matcher({primary_query_set:[{text:'volcanic eruptions'}]}).length,0);
});
test('future dated material and version-only pointers cannot certify freshness',()=>{
 const {measureFreshness}=require('../src/evidence-search/evidence/freshness-measurer');
 const plan={effective_as_of:'2026-01-01T12:00:00Z'},policy={class:'REALTIME'};
 const future=measureFreshness([{candidate_id:'x',updated_at:'2026-01-02T00:00:00Z',retrieval_trace:{current_pointer_verified:true}}],plan,policy);
 assert.equal(future.overall_state,'STALE');
 assert.equal(future.measurements[0].state,'OUT_OF_AS_OF_SCOPE');
 const version=measureFreshness([{candidate_id:'y',version:'22',updated_at:'2026-01-01T12:00:00Z'}],plan,policy);
 assert.equal(version.overall_state,'METADATA_ONLY');
 assert.equal(measureFreshness([{candidate_id:'z'}],plan,policy).overall_state,'UNKNOWN');
});
