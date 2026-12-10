'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {assessSources}=require('../src/evidence-search/evidence/source-assessment');
const {normalizeProviderResult}=require('../src/evidence-search/evidence/normalizer');
const {compileQueryPlan}=require('../src/evidence-search/core/query-plan-compiler');
const {detectConflicts}=require('../src/evidence-search/evidence/conflict-detector');
const statement='Node.js test runner supports subtests';
const plan=compileQueryPlan({question:statement,conditions:[{class:'CORE',field:'text',operator:'CONTAINS',expected_value:statement}]});
function candidate(id,host,excerpt,extra={}){
 return {candidate_id:id,canonical_record_id:'https://'+host+'/'+id,canonical_locator:{url:'https://'+host+'/'+id,replayable:true},content_hash:id,title:'Documentation',excerpt,source_class:'FREE_GENERAL_WEB',source_family_id:host,lineage_fingerprint:{authority_id:host,publisher_id:host,origin_record_id:id},retrieval_trace:{fetched_actual_page:true},...extra};
}
function assess(xs,p=plan){return assessSources(xs,p,{conflict:detectConflicts(xs,p.conditions),freshness:{measurements:[]}})}
test('registered KB original can be adopted by itself; general single is reference',()=>{
 const k=candidate('k','nodejs.org',statement,{registered_kb_source:{target_id:'kb_1'},source_class:'FREE_OFFICIAL_LIVE'});
 const w=candidate('w','example.net',statement);
 assert.deepEqual(assess([k,w]).accepted_candidate_ids,['k']);
});
test('two independent matching general records are accepted, unrelated records are not',()=>{
 const a=candidate('a','alpha.example',statement+'. First report explains nested asynchronous cases using the command-line interface.');
 const b=candidate('b','beta.example','In a separate investigation, the authors reproduce behavior. '+statement+'. They examine lifecycle hooks and isolation.');
 const unrelated=candidate('c','gamma.example','This page is about a different topic.');
 const r=assess([a,b,unrelated]);
 assert.deepEqual(r.accepted_candidate_ids,['a','b']);assert.equal(r.conditions[0].status,'MULTIPLE_SOURCE_AGREEMENT');
});
test('copies, shared sites and unrelated matches are not multiple evidence',()=>{
 const a=candidate('a','alpha.example',statement);
 const b=candidate('b','beta.example',statement);
 assert.deepEqual(assess([a,b]).accepted_candidate_ids,[]);
 const c=candidate('c','docs.alpha.example',statement+' Other examples.');
 assert.deepEqual(assess([a,c]).accepted_candidate_ids,[]);
});
test('conflicting structured values do not become agreement by majority',()=>{
 const p=compileQueryPlan({question:'version',conditions:[{class:'CORE',field:'fields.value',operator:'EQ',expected_value:42}]});
 const a=candidate('a','a.example','first',{fields:{value:42}}),b=candidate('b','b.example','second',{fields:{value:42}}),c=candidate('c','c.example','third',{fields:{value:21}});
 const r=assess([a,b,c],p);assert.equal(r.conditions[0].status,'CONFLICT');assert.deepEqual(r.accepted_candidate_ids,[]);
});
test('only actual registered provider binding can identify a public KB record',()=>{
 const raw={canonical_record_id:'https://nodejs.org/api/test.html',canonical_url:'https://nodejs.org/api/test.html',source_id:'kb_1',source_role:'OFFICIAL',title:'Node',excerpt:statement};
 const target={target_id:'kb_1',official_url:'https://nodejs.org/api/',kb:'Node',target_state:'PUBLIC_NO_AUTH',automatic_search_eligible:true};
 const provider={provider_id:'public-pass-kb-fallback',source_class:'FREE_OFFICIAL_LIVE',source_family_id:'node',kb_target_binding:{target_ids:['kb_1']}};
 const valid=normalizeProviderResult({candidates:[raw],search_targets:[target]},provider).candidates[0];
 assert.equal(valid.registered_kb_source.target_id,'kb_1');
 assert.equal(normalizeProviderResult({candidates:[raw],search_targets:[target]},{...provider,kb_target_binding:null}).candidates[0].registered_kb_source,undefined);
 assert.equal(normalizeProviderResult({candidates:[{...raw,source_role:'SECONDARY'}],search_targets:[target]},provider).candidates[0].registered_kb_source,undefined);
});

test('keyword, title-only and negated phrases do not count as general agreement',()=>{
 const a=candidate('a','alpha.example','Node.js test runner supports subtests. This document reports nested calls and describes the interface.');
 const b=candidate('b','beta.example','It is false that Node.js test runner supports subtests. The authors report a different result.',{title:statement});
 assert.deepEqual(assess([a,b]).accepted_candidate_ids,[]);
 const keyword=compileQueryPlan({question:'node:test'});
 assert.deepEqual(assess([candidate('a','alpha.example','node:test is a module.'),candidate('b','beta.example','node:test is a different topic.')],keyword).accepted_candidate_ids,[]);
});
test('different Japanese corporate domains can corroborate while subdomains are one site',()=>{
 const a=candidate('a','alpha.co.jp',statement+'. First report describes nested execution and setup.');
 const b=candidate('b','beta.co.jp',statement+'. Second report discusses asynchronous teardown and flags.');
 const c=candidate('c','docs.alpha.co.jp',statement+'. Third report discusses callbacks.');
 assert.deepEqual(assess([a,b]).accepted_candidate_ids,['a','b']);
 assert.deepEqual(assess([a,c]).accepted_candidate_ids,[]);
});

test('missing numeric values, booleans and empty text do not satisfy evidence conditions',()=>{
 const {measureConditions}=require('../src/evidence-search/evidence/condition-matcher');
 for(const [operator,value] of [['GTE',0],['LTE',0],['BETWEEN',[-1,1]],['EQ',null],['CONTAINS','']]){
   const condition=compileQueryPlan({question:'measure value',conditions:[{class:'CORE',field:'fields.value',operator,expected_value:value}]}).conditions;
   const xs=[candidate('a','a.example','a',{fields:{value:null}}),candidate('b','b.example','b',{fields:{value:''}}),candidate('c','c.example','c',{fields:{value:false}})];
   if(operator==='EQ')xs.pop();
   assert.deepEqual(measureConditions(xs,condition)[0].supporting_candidate_ids,[],operator);
 }
 const c=compileQueryPlan({question:'measure value',conditions:[{class:'CORE',field:'fields.value',operator:'GTE',expected_value:0}]}).conditions;
 assert.deepEqual(measureConditions([candidate('zero','a.example','zero',{fields:{value:0}})],c)[0].supporting_candidate_ids,['zero']);
});

test('unrelated KB is reference only, relevant KB is adopted singly',()=>{
 const p=compileQueryPlan({question:'JavaScript is a single-threaded language',result_mode:'COLLECT_ONLY'});
 const bad=candidate('bad','go.dev','The Go programming language project.',{registered_kb_source:{target_id:'go'},source_class:'FREE_OFFICIAL_LIVE'});
 const good=candidate('good','tc39.es','JavaScript is a single-threaded language. Details follow.',{registered_kb_source:{target_id:'js'},source_class:'FREE_OFFICIAL_LIVE'});
 const r=assess([bad,good],p);assert.deepEqual(r.accepted_candidate_ids,['good']);assert.equal(r.candidate_decisions[0].reasons[0],'REGISTERED_KB_RELEVANCE_UNCONFIRMED');
});
test('collection cap preserves two independent general originals, relevant KB and counter material',()=>{
 const {selectCollectionCandidates}=require('../src/evidence-search/evidence/deduplicator');
 const p=compileQueryPlan({question:statement,result_mode:'COLLECT_ONLY',maximum_results:4});
 const official=Array.from({length:10},(_,i)=>candidate('kb'+i,'kb'+i+'.example','Unrelated public official document.',{registered_kb_source:{target_id:'k'+i},source_class:'FREE_OFFICIAL_LIVE',source_role:'OFFICIAL'}));
 const a=candidate('a','alpha.example',statement+'. First report explains nested asynchronous cases using the command-line interface.');
 const b=candidate('b','beta.example','A different investigation reproduces the behavior. '+statement+'. They discuss isolation and setup.');
 const relevant=candidate('k','nodejs.org',statement+'. Official record.',{registered_kb_source:{target_id:'node'},source_class:'FREE_OFFICIAL_LIVE',source_role:'OFFICIAL'});
 const counter=candidate('counter','gamma.example','Counterexample of nested test behavior.');
 const selected=selectCollectionCandidates([...official,a,b,relevant,counter],p,[{role:'COUNTER',provider_records:[{candidate_record_ids:[counter.canonical_record_id]}]}]);
 assert.deepEqual(new Set(selected.candidates.map(x=>x.candidate_id)),new Set(['a','b','k','counter']));
 assert.equal(selected.diagnostics.by_route.GENERAL_WEB.retained,3);assert.equal(selected.diagnostics.omitted,10);
});
test('topic matching respects term boundaries and hyphen variants',()=>{
 const {topicMatch}=require('../src/evidence-search/evidence/deduplicator');
 assert.equal(topicMatch('JavaScript runs on an engine','Java').relevant,false);
 assert.equal(topicMatch('JavaScript is a single threaded language','JavaScript is a single-threaded language').relevant,true);
});

test('complete explicit classification with explanation corroborates across independent actual pages',()=>{
 const claim='HTTP is a stateless protocol';
 const p=compileQueryPlan({question:claim,result_mode:'COLLECT_ONLY',conditions:[{class:'CORE',field:'text',operator:'CONTAINS',expected_value:claim}]});
 const a=candidate('mdn','developer.mozilla.org','HTTP is a stateless protocol , meaning that the server does not keep any session data between two requests, although the later addition of cookies adds state to some client-server interactions.');
 const b=candidate('bunny','bunny.net','HTTP is also known as a stateless protocol because each connection between the client and web server is terminated after transacting. Cookies can retain session information.');
 const r=assess([a,b],p);
 assert.deepEqual(r.accepted_candidate_ids,['bunny','mdn']);
 assert.equal(r.conditions[0].status,'MULTIPLE_SOURCE_AGREEMENT');
 assert.deepEqual(r.conditions[0].supporting_candidate_ids,['bunny','mdn']);
 assert.equal(r.semantic_truth_confirmed,false);
 for(const text of [
  'It is false that HTTP is a stateless protocol.',
  'HTTP is a stateless protocol?',
  'HTTP is a stateless protocol only if configured in a particular way.',
  'HTTP is a stateless protocol because this description is misleading.',
  'HTTP is also known as a stateless protocol because',
  'HTTP is a stateless protocol because it is not a stateless protocol.'
 ]){
  const c=candidate('other','other.example',text,{title:claim});
  assert.deepEqual(assess([a,c],p).accepted_candidate_ids,[],text);
 }
 const counter=candidate('counter','counter.example','HTTP is not a stateless protocol. The writer disputes the classification.');
 const conflict=assess([a,b,counter],p);
 assert.equal(conflict.conditions[0].status,'CONFLICT');
 assert.deepEqual(conflict.conditions[0].contradicting_candidate_ids,['counter']);
 assert.deepEqual(conflict.accepted_candidate_ids,[]);
});
