'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyOfficialDocument, nodeDocumentationRoute } = require('../src/evidence-search/providers/official-document-source');
const { searchOneTarget } = require('../src/evidence-search/providers/pass-target-fallback-provider');
const { createGeneralWebSearchProvider } = require('../src/evidence-search/providers/general-web-search-provider');
const { normalizeProviderResult } = require('../src/evidence-search/evidence/normalizer');
const { compileQueryPlan } = require('../src/evidence-search/core/query-plan-compiler');
const target = { kb:'Node.js API Documentation Search', host:'nodejs.org', official_url:'https://nodejs.org/api/', target_id:'node-docs' };
const document = (url, version='22.14.0') => ({url,status:200,headers:{'content-type':'text/html'},body:Buffer.from('<title>Test runner | Node.js v'+version+' Documentation</title><main>The node:test module provides the test runner. Test runner provides test concurrency, lifecycle hooks and assertion support in Node.js.</main>')});
test('official identity depends on final publisher document path, not discovery route',()=>{
  assert.equal(classifyOfficialDocument('https://nodejs.org/download/release/v22.14.0/docs/api/test.html'),'nodejs.org');
  assert.equal(classifyOfficialDocument('https://docs.python.org/3/library/unittest.html'),'docs.python.org');
  assert.equal(classifyOfficialDocument('https://docs.docker.com/engine/containers/run/'),'docs.docker.com');
  assert.equal(classifyOfficialDocument('https://docs.github.com/en/actions/writing-workflows'),'docs.github.com');
  for (const url of ['https://nodejs.org.evil.example/api/test.html','https://nodejs.org/en/blog/test','https://nodejs.org:444/api/test.html','https://docs.python.org/3/search.html','https://github.com/unknown/repo']) assert.equal(classifyOfficialDocument(url),null);
});
test('registered Node target fetches exact version in one secure request',async()=>{
  const calls=[];
  const result=await searchOneTarget(target,'Node.js v22.14.0 test runner',{},async(url,options)=>{calls.push(url);assert.deepEqual(options.allowedHosts,['nodejs.org']);return document(url);});
  assert.deepEqual(calls,['https://nodejs.org/download/release/v22.14.0/docs/api/test.html']);
  assert.equal(result.candidates[0].version,'22.14.0');
  assert.equal(result.candidates[0].source_role,'OFFICIAL');
  assert.equal(result.requests,1);
});
test('major version is retained and mismatched or redirected version fails closed',async()=>{
  assert.equal(nodeDocumentationRoute(target,'Node.js 22 test runner').url,'https://nodejs.org/download/release/latest-v22.x/docs/api/test.html');
  await assert.rejects(searchOneTarget(target,'Node.js 22 test runner',{},async()=>document('https://nodejs.org/api/test.html','24.1.0')), {code:'OFFICIAL_DOCUMENT_IDENTITY_MISMATCH'});
  await assert.rejects(searchOneTarget(target,'Node.js 22 test runner',{},async()=>document('https://example.org/api/test.html')), {code:'OFFICIAL_DOCUMENT_IDENTITY_MISMATCH'});
});
test('general route retains actual page authority and partial HTTP failure',async()=>{
  const official='https://nodejs.org/api/test.html', blocked='https://example.org/blocked';
  const html=[official,blocked].map(url=>'<a class="result__a" href="'+url+'">Reference</a>').join('');
  const provider=createGeneralWebSearchProvider({searchGet:async()=>({status:200,body:Buffer.from(html)}),pageGet:async url=>url===official?document(url):{url,status:403,headers:{},body:Buffer.from('')}});
  const raw=await provider.search({query_set:[{query_id:'q',text:'test runner'}]},{});
  const normalized=normalizeProviderResult(raw,provider);
  assert.equal(raw.candidates[0].source_role,'OFFICIAL');
  assert.equal(raw.candidates[0].version,'22.14.0');
  assert.equal(raw.coverage_state,'PARTIAL_FOR_QUERY_SCOPE');
  assert.deepEqual(normalized.query_results[0].failure_codes,['GENERAL_WEB_PAGE_HTTP_403']);
});
test('challenge and unrecognized markup are not mistaken for absence',async()=>{
  for (const [html,code] of [['<form id="challenge-form"></form>','GENERAL_WEB_SEARCH_CHALLENGE'],['<html>unknown layout</html>','GENERAL_WEB_SEARCH_LAYOUT_UNRECOGNIZED']]) {
    const provider=createGeneralWebSearchProvider({searchGet:async()=>({status:200,body:Buffer.from(html)})});
    const result=await provider.search({query_set:[{query_id:'q',text:'Node.js test runner'}]},{});
    assert.equal(result.query_results[0].retrieval_status,'RETRIEVAL_FAILED');
    assert.equal(result.query_results[0].error_code,code);
  }
});
test('mixed Japanese and technical query preserves terms',()=>{
  const plan=compileQueryPlan({question:'Node.js 22 テストランナーの並列実行'});
  assert.match(plan.primary_query_set[0].text,/テストランナーの並列実行/);
  assert.match(plan.primary_query_set[0].text,/Node\.js 22/);
});

test('direct Node routing requires a Node-specific query and rejects ambiguous versions',async()=>{
  assert.equal(nodeDocumentationRoute(target,'Python test runner'),null);
  assert.equal(nodeDocumentationRoute(target,'--test'),null);
  await assert.rejects(searchOneTarget(target,'Node.js v22.14 test runner',{},async()=>{throw Error('must not fetch');}),{code:'OFFICIAL_DOCUMENT_VERSION_AMBIGUOUS'});
  await assert.rejects(searchOneTarget(target,'Node.js v22 and v24 test runner',{},async()=>{throw Error('must not fetch');}),{code:'OFFICIAL_DOCUMENT_VERSION_AMBIGUOUS'});
});

test('general search retains distinct route HTTP failure codes',async()=>{
  const provider=createGeneralWebSearchProvider({searchGet:async url=>({status:url.includes('html.duckduckgo')?403:429,body:Buffer.from('')})});
  const raw=await provider.search({query_set:[{query_id:'q',text:'Node.js test runner'}]},{});
  assert.equal(raw.query_results[0].retrieval_status,'RETRIEVAL_FAILED');
  assert.deepEqual(raw.query_results[0].failure_codes,['GENERAL_WEB_SEARCH_HTTP_403','GENERAL_WEB_SEARCH_HTTP_429']);
});

test('alternate verified edition remains diagnostic, not a contradiction of the requested edition',async()=>{
  const old='https://nodejs.org/download/release/v22.12.0/docs/api/test.html';
  const exact='https://nodejs.org/download/release/v22.14.0/docs/api/test.html';
  const html=[old,exact].map(url=>'<a class="result__a" href="'+url+'">Reference</a>').join('');
  const provider=createGeneralWebSearchProvider({searchGet:async()=>({status:200,body:Buffer.from(html)}),pageGet:async url=>document(url,url===old?'22.12.0':'22.14.0')});
  const plan=compileQueryPlan({question:'Node.js v22.14.0 test runner',conditions:[{class:'CORE',field:'version',operator:'EQ',expected_value:'22.14.0'}]});
  const raw=await provider.search({query_set:plan.primary_query_set,conditions:plan.conditions},{});
  assert.deepEqual(raw.candidates.map(x=>x.canonical_record_id),[exact]);
  assert.deepEqual(normalizeProviderResult(raw,provider).query_results[0].out_of_scope_records,[{canonical_record_id:old,observed_version:'22.12.0',requested_version:'22.14.0',reason:'DIFFERENT_VERIFIED_EDITION'}]);
  const unrestricted=await provider.search({query_set:plan.primary_query_set,conditions:[]},{});
  assert.equal(unrestricted.candidates.length,2);
});

test('technical reinforcement uses distinct discovery intents without dropping the version or topic',()=>{
  const question='Node.js v22.14.0 test runner node:test';
  const plan=compileQueryPlan({question,domain_lens:{id:'G29'}});
  const queries=plan.reinforcement_query_set.map(x=>x.text);
  assert.equal(new Set(queries).size,2);
  assert.ok(queries.every(x=>x.includes(question)));
  assert.ok(queries[0].includes('official API reference'));
  assert.ok(queries[1].includes('independent implementation'));
});

test('registered official route is selected with no domain and unrelated queries do not trigger it',async()=>{
  const {KbTargetRegistry}=require('../src/evidence-search/core/kb-target-registry');
  const {ProviderRegistry}=require('../src/evidence-search/providers/provider-registry');
  const {createPassTargetFallbackProvider}=require('../src/evidence-search/providers/pass-target-fallback-provider');
  const registry=KbTargetRegistry.load();
  const node=registry.targets.find(t=>t.kb==='Node.js API Documentation Search');
  const official=createPassTargetFallbackProvider({registry,target_ids:registry.targets.map(t=>t.target_id),limit:4,transport:async url=>document(url)});
  const general=createGeneralWebSearchProvider();
  const providers=new ProviderRegistry([official,general]);
  const plan=compileQueryPlan({question:'Node.js v22.14.0 test runner'});
  assert.deepEqual(official.target_matcher(plan).map(t=>t.target_id),[node.target_id]);
  assert.equal(providers.select(plan).length,2);
  assert.equal(providers.select(compileQueryPlan({question:'Python test runner'})).length,1);
  const raw=await official.search({query_set:plan.primary_query_set},{});
  assert.equal(raw.candidates.length,1);
  assert.equal(raw.query_results[0].endpoint_count,1);
});

test('query compiler retains literal numbers and qualifiers',()=>{
  const question='CVE-2024-3094 official patch for 100 nodes not primary release';
  assert.equal(compileQueryPlan({question}).primary_query_set[0].text,question);
});

test('explicit Node built-in modules reuse verified versioned acquisition',async()=>{
  const query='Node.js v22.14.0 node:fs/promises';
  const route=nodeDocumentationRoute(target,query);
  assert.equal(route.url,'https://nodejs.org/download/release/v22.14.0/docs/api/fs.html');
  const result=await searchOneTarget(target,query,{},async url=>({url,status:200,headers:{'content-type':'text/html'},body:Buffer.from('<title>File system | Node.js v22.14.0 Documentation</title><main>node:fs/promises provides the file system API and asynchronous methods in Node.js.</main>')}));
  assert.equal(result.candidates[0].version,'22.14.0');
  assert.equal(nodeDocumentationRoute(target,'Node.js node:fs and node:path'),null);
});
test('search challenge stops frontend retries',async()=>{
  let calls=0;const provider=createGeneralWebSearchProvider({searchGet:async()=>{calls++;return {status:200,body:Buffer.from('<form id="challenge-form"></form>')}}});
  const raw=await provider.search({query_set:[{query_id:'q',text:'Node.js'}]},{});
  assert.equal(calls,1);assert.equal(raw.query_results[0].error_code,'GENERAL_WEB_SEARCH_CHALLENGE');
});
