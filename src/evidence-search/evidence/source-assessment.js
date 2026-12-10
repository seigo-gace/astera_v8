'use strict';
const {measureConditions}=require('./condition-matcher');
const {compareLineage}=require('./lineage-matcher');
const {candidateRelevance}=require('./deduplicator');

function hostGroup(c){
  try{
    const h=new URL(c.canonical_locator.url).hostname.toLowerCase().replace(/\.$/,'');
    // Conservative same-site heuristic, not proof of different ownership.
    const labels=h.split('.');
    const suffix=labels.slice(-2).join('.');
    const commonCountrySuffixes=new Set(['co.jp','ne.jp','or.jp','ac.jp','go.jp','ed.jp','gr.jp','lg.jp','co.uk','org.uk','ac.uk','gov.uk','com.au','net.au','org.au','co.nz','co.kr','com.br','com.cn','com.tw','co.in']);
    return labels.slice(commonCountrySuffixes.has(suffix)?-3:-2).join('.');
  }catch{return '';}
}
function shingles(text){
  const s=String(text||'').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim().slice(0,12000);
  const out=new Set();for(let i=0;i+24<=s.length;i+=4)out.add(s.slice(i,i+24));return out;
}
function likelyCopied(a,b){
  if(a.content_hash && a.content_hash===b.content_hash)return true;
  const x=shingles(a.excerpt),y=shingles(b.excerpt);
  if(!x.size||!y.size)return false;
  let common=0;for(const v of x)if(y.has(v))common++;
  return common/Math.min(x.size,y.size)>=0.8;
}
function independentPair(a,b){
  const x=hostGroup(a),y=hostGroup(b);
  return Boolean(x&&y&&x!==y&&compareLineage(a,b)==='INDEPENDENT'&&!likelyCopied(a,b));
}
function isUsable(c){
  return Boolean(c.excerpt&&c.canonical_locator?.replayable&&c.canonical_locator?.url&&c.content_hash&&c.canonical_record_id);
}
function normalizedStatement(text){
  return String(text||'').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim().replace(/\s+([,.;:!?])/g,'$1').replace(/[。.!?！？]+$/u,'').trim();
}
// Exact complete statements or a bounded, explicit English classification
// assertion. This is syntactic corroboration, not semantic truth inference.
function textRelation(c,condition){
  if(!['EQ','CONTAINS'].includes(condition.operator)||typeof condition.normalized_value!=='string')return 'UNKNOWN';
  const expected=normalizedStatement(condition.normalized_value);
  if(expected.length<12||(!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(expected)&&expected.split(/\s+/).length<3))return 'UNKNOWN';
  if(/[?？]\s*$/u.test(condition.normalized_value))return 'UNKNOWN';
  const classification=expected.match(/^([\p{L}\p{N}][\p{L}\p{N}._+-]*(?: [\p{L}\p{N}][\p{L}\p{N}._+-]*){0,4}) (is|are) (a|an|the) ([\p{L}\p{N}][\p{L}\p{N}-]*(?: [\p{L}\p{N}][\p{L}\p{N}-]*){0,5})$/u);
  const safeClass=classification&&!/\b(?:not|no|never|neither|nor|if|unless|may|might|could|allegedly|only|and|or|but)\b/u.test(expected);
  const sentences=String(c.excerpt||'').split(/(?<=[。！？!?])|(?<=\.)\s+|[\r\n]+/u);
  let supports=false,contradicts=false;
  for(let i=0;i<sentences.length;i++){
    const raw=sentences[i].trim();
    if(!raw||/[?？]$/u.test(raw))continue;
    // The final incomplete slice of a bounded excerpt is not a sentence.
    if(i===sentences.length-1&&c.retrieval_trace?.excerpt_truncated===true&&!/[。.!！]$/u.test(raw))continue;
    const actual=normalizedStatement(raw);
    if(actual===expected){supports=true;continue;}
    if(!safeClass)continue;
    const [,subject,verb,article,predicate]=classification;
    const negative=subject+' '+verb+' not '+article+' '+predicate;
    if(actual===negative||actual.startsWith(negative+', ')||actual.startsWith(negative+' because ')){contradicts=true;continue;}
    const prefixes=[subject+' '+verb+' '+article+' '+predicate,subject+' '+verb+' also '+article+' '+predicate,
      subject+' '+verb+' known as '+article+' '+predicate,subject+' '+verb+' also known as '+article+' '+predicate];
    for(const prefix of prefixes){
      if(actual===prefix){supports=true;break;}
      if(!actual.startsWith(prefix)||!/[。.!！]$/u.test(raw))continue;
      const tail=actual.slice(prefix.length);
      if(!/^,? (?:meaning that|which means(?: that)?|because) \S/u.test(tail))continue;
      // Reject explicit conditions, corrections and disputed/quoted framing;
      // retain the whole publisher sentence and its caveats for CALLER_AI.
      if(/\b(?:unless|only if|if and only if|not necessarily|not always|false|incorrect|misleading|myth)\b/u.test(tail)||tail.includes(negative)||tail.includes('not '+article+' '+predicate))continue;
      supports=true;break;
    }
  }
  return contradicts?'CONTRADICTS':supports?'SUPPORTS':'UNKNOWN';
}
function agreementValue(c,condition){
  if(condition.operator==='EXISTS'||condition.normalized_value==null||condition.normalized_value==='')return null;
  if(condition.field==='text'){
    return textRelation(c,condition)==='SUPPORTS'?normalizedStatement(condition.normalized_value):null;
  }
  if(!condition.field.startsWith('fields.')&&condition.field!=='version')return null;
  let actual=c;
  for(const k of condition.field.split('.'))actual=actual?.[k];
  if(actual==null||actual===''||!['string','number','boolean'].includes(typeof actual))return null;
  if(['GTE','LTE','BETWEEN'].includes(condition.operator)&&(!['string','number'].includes(typeof actual)||!Number.isFinite(Number(actual))))return null;
  return typeof actual==='number'||typeof actual==='boolean'?JSON.stringify(actual):normalizedStatement(actual);
}
function assessSources(candidates,plan,measurements){
  const eligible=candidates.filter(isUsable);
  const rejectedEdition=new Set((measurements.freshness?.measurements||[]).filter(m=>m.state==='OUT_OF_AS_OF_SCOPE').map(m=>m.candidate_id));
  // Version is a scope discriminator; unknown versions remain visible but
  // cannot be counted as evidence of a particular edition.
  const edition=plan.conditions.filter(c=>c.required&&c.field==='version'&&c.operator==='EQ');
  const scoped=eligible.filter(c=>!rejectedEdition.has(c.candidate_id)&&edition.every(e=>measureConditions([c],[e])[0].status==='CONFIRMED'));
  const accepted=new Map();
  const relevance=new Map(candidates.map(c=>[c.candidate_id,candidateRelevance(c,plan)]));
  for(const c of scoped)if(c.registered_kb_source&&relevance.get(c.candidate_id).relevant)accepted.set(c.candidate_id,new Set(['REGISTERED_PUBLIC_KB']));
  const pairCache=new Map();
  const conditions=plan.conditions.map(condition=>{
    const m=measureConditions(scoped,[condition])[0];
    const supporting=scoped.filter(c=>m.supporting_candidate_ids.includes(c.candidate_id));
    const kb=supporting.filter(c=>c.registered_kb_source&&accepted.has(c.candidate_id));
    const actualWeb=scoped.filter(c=>!c.registered_kb_source&&c.source_class==='FREE_GENERAL_WEB'&&c.retrieval_trace?.fetched_actual_page===true);
    const general=actualWeb.filter(c=>condition.field==='text'?agreementValue(c,condition)!==null:supporting.includes(c));
    const explicitCounter=condition.field==='text'?actualWeb.filter(c=>textRelation(c,condition)==='CONTRADICTS').map(c=>c.candidate_id):[];
    const supportingIds=[...new Set([...m.supporting_candidate_ids,...general.map(c=>c.candidate_id)])].sort();
    const contradictingIds=[...new Set([...m.contradicting_candidate_ids,...explicitCounter])].sort();
    const pairs=[],matched=new Set();
    const values=general.map(c=>agreementValue(c,condition));
    for(let i=0;i<general.length;i++)for(let j=i+1;j<general.length;j++){
      if(values[i]===null||values[i]!==values[j])continue;
      const a=general[i].candidate_id,b=general[j].candidate_id,key=JSON.stringify([a,b].sort());
      if(!pairCache.has(key))pairCache.set(key,independentPair(general[i],general[j]));
      if(!pairCache.get(key))continue;
      // Preserve a witness for every counted source without quadratic response size.
      if(!matched.has(a)||!matched.has(b))pairs.push([a,b]);
      matched.add(a);matched.add(b);
    }
    const disputed=contradictingIds.length>0||(measurements.conflict?.conflicts||[]).some(x=>x.condition_id===condition.condition_id);
    const matchedIds=[...matched].sort();
    if(!disputed)for(const id of matchedIds){
      if(!accepted.has(id))accepted.set(id,new Set());
      accepted.get(id).add('INDEPENDENT_GENERAL_AGREEMENT:'+condition.condition_id);
    }
    return {condition_id:condition.condition_id,status:disputed?'CONFLICT':kb.length?'KB_SUPPORTED':matchedIds.length?'MULTIPLE_SOURCE_AGREEMENT':supportingIds.length?'SINGLE_OR_UNVERIFIED':'NO_MATCH',supporting_candidate_ids:supportingIds,contradicting_candidate_ids:contradictingIds,registered_kb_candidate_ids:kb.map(c=>c.candidate_id),general_agreement_candidate_ids:matchedIds,independent_pairs:pairs};
  });
  return Object.freeze({policy:'REGISTERED_KB_OR_INDEPENDENT_GENERAL_V1',decision_authority:'CALLER_AI',semantic_truth_confirmed:false,conditions,
    accepted_candidate_ids:[...accepted.keys()].sort(),
    candidate_decisions:candidates.map(c=>({candidate_id:c.candidate_id,status:accepted.has(c.candidate_id)?'ACCEPTED_AS_SOURCE':'REFERENCE_ONLY',reasons:accepted.has(c.candidate_id)?[...accepted.get(c.candidate_id)]:c.registered_kb_source&&!relevance.get(c.candidate_id).relevant?['REGISTERED_KB_RELEVANCE_UNCONFIRMED']:['INSUFFICIENT_OR_OUT_OF_SCOPE'],relevance:{core_matches:relevance.get(c.candidate_id).core_matches,topic_matches:relevance.get(c.candidate_id).topic_matches,topic_term_count:relevance.get(c.candidate_id).topic_term_count,topic_relevant:relevance.get(c.candidate_id).topic_relevant}}))});
}
module.exports={assessSources,independentPair};
