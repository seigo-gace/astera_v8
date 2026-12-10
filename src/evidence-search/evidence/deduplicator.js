'use strict';

function candidateKey(candidate) {
  return [candidate.canonical_record_id || '', candidate.content_hash || '', candidate.lineage_fingerprint?.normalized_text_fingerprint || ''].join('|');
}

function rank(candidate) {
  let score = 0;
  if (candidate.source_role === 'PRIMARY' || candidate.source_role === 'OFFICIAL') score += 100;
  if (candidate.canonical_locator?.replayable) score += 30;
  if (candidate.content_hash) score += 20;
  if (candidate.revision_id || candidate.version) score += 10;
  if (candidate.updated_at || candidate.published_at) score += 5;
  if (candidate.cost?.class === 'FREE') score += 1;
  return score;
}

function deduplicateCandidates(candidates) {
  const byKey = new Map();
  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    const existing = byKey.get(key);
    if (!existing || rank(candidate) > rank(existing)) byKey.set(key, candidate);
  }
  return [...byKey.values()].sort((a, b) => rank(b) - rank(a) || a.candidate_id.localeCompare(b.candidate_id));
}

// Collection-only topical selection. Reuse the existing KB query tokenizer.
const {queryTokens}=require('../providers/pass-target-fallback-provider');
const {measureConditions}=require('./condition-matcher');
const STOP=new Set(['is','are','was','were','be','been','being','of','to','in','on','at','as','by','or','not','that','this','these','those','what','which','how','why','when','does','do','did','can','could','would','should','will','has','have','had','about','please','explain','find','verify','confirm','check','research','information','latest','current','examples','implementation','independent','compatibility','release','notes','exceptions','limitations']);
function clean(value){return String(value||'').normalize('NFKC').toLowerCase().replace(/[\u2010-\u2015]/g,'-').replace(/[’‘]/g,"'");}
function queryTerms(value){
 return [...new Set(queryTokens(clean(value)).map(t=>t.replace(/^[._+#-]+|[._+#-]+$/g,'')).filter(t=>t.length>=2&&!STOP.has(t)))].slice(0,32);
}
function hasTerm(text,term){
 const normalized=clean(text);
 if(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(term))return normalized.includes(term);
 const pattern=term.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&').replace(/-/g,'[- ]');
 return new RegExp('(?:^|[^\\p{L}\\p{N}_])'+pattern+'(?=$|[^\\p{L}\\p{N}_])','u').test(normalized);
}
function topicMatch(text,query){
 const terms=queryTerms(query),matched=terms.filter(t=>hasTerm(text,t));
 const needed=terms.length<=2?terms.length:Math.ceil(terms.length*0.8);
 return {terms,matched,required_count:needed,relevant:terms.length>0&&matched.length>=needed,score:terms.length?matched.length/terms.length:0};
}
function candidateRelevance(c,plan){
 const core=plan.conditions.filter(x=>x.class==='CORE');
 const supporting=measureConditions([{...c,title:''}],core).filter(x=>x.status==='CONFIRMED').length;
 const topical=topicMatch(c.excerpt,plan.question),title=topicMatch(c.title,plan.question);
 return {core_matches:supporting,topic_matches:topical.matched.length,topic_term_count:topical.terms.length,topic_relevant:topical.relevant,
   relevant:supporting>0||topical.relevant,score:supporting*10000+topical.score*1000+title.score*100};
}
function host(c){try{return new URL(c.canonical_locator?.url).hostname.toLowerCase().replace(/^www\./,'');}catch{return c.source_family_id||'';}}
function group(c){return c.registered_kb_source?'REGISTERED_KB':c.source_class==='FREE_GENERAL_WEB'?'GENERAL_WEB':'OTHER';}
function selectCollectionCandidates(input,plan,queryExecution=[]){
 const all=deduplicateCandidates(input),limit=plan.maximum_results;
 const relevance=new Map(all.map(c=>[c.candidate_id,candidateRelevance(c,plan)]));
 const sorted=all.map((c,i)=>({c,i})).sort((a,b)=>relevance.get(b.c.candidate_id).score-relevance.get(a.c.candidate_id).score||a.i-b.i).map(x=>x.c);
 const retained=[],ids=new Set();
 function add(c){if(c&&retained.length<limit&&!ids.has(c.candidate_id)){retained.push(c);ids.add(c.candidate_id);}}
 // Keep observed counter-query material without treating it as confirmed.
 for(const q of queryExecution.filter(x=>x.role==='COUNTER')){
   const records=new Set((q.provider_records||[]).flatMap(x=>x.candidate_record_ids||[]));
   add(sorted.find(c=>records.has(c.candidate_id)||records.has(c.canonical_record_id)));
 }
 add(sorted.find(c=>group(c)==='REGISTERED_KB'&&relevance.get(c.candidate_id).relevant));
 const web=sorted.filter(c=>group(c)==='GENERAL_WEB');
 if(limit>=2)add(web[0]);
 if(limit>=3&&web[0])add(web.find(c=>host(c)!==host(web[0])));
 for(const c of sorted)add(c);
 const counts={};for(const g of ['REGISTERED_KB','GENERAL_WEB','OTHER']){
   const found=all.filter(c=>group(c)===g).length,kept=retained.filter(c=>group(c)===g).length;
   counts[g]={discovered:found,retained:kept,omitted:found-kept};
 }
 return {candidates:retained,diagnostics:{distinct_discovered:all.length,retained:retained.length,omitted:all.length-retained.length,by_route:counts}};
}
function rankDiscoveryResults(results,query){
 // Search metadata selects URLs only; it is never evidence.
 const scored=results.map((item,i)=>{
   const headline=topicMatch(item.title+' '+item.url,query);
   const description=topicMatch(item.discovery_text,query);
   const combined=topicMatch(item.title+' '+item.url+' '+String(item.discovery_text||''),query);
   // Metadata only ranks acquisition, never enters the evidence excerpt.
   return {item,i,relevant:combined.relevant,score:combined.score*100+headline.score*10+description.score};
 });
 scored.sort((a,b)=>Number(b.relevant)-Number(a.relevant)||b.score-a.score||a.i-b.i);
 const seen=new Set(),relevantFirst=[],relevantRest=[],otherFirst=[],otherRest=[];
 for(const x of scored){let h;try{h=new URL(x.item.url).hostname.replace(/^www\./,'');}catch{h=x.item.url;}
   const first=x.relevant?relevantFirst:otherFirst,rest=x.relevant?relevantRest:otherRest;
   if(seen.has(h))rest.push(x.item);else{seen.add(h);first.push(x.item);}
 }
 return [...relevantFirst,...relevantRest,...otherFirst,...otherRest];
}
module.exports = { deduplicateCandidates,queryTerms,topicMatch,candidateRelevance,selectCollectionCandidates,rankDiscoveryResults };
