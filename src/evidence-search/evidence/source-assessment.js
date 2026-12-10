'use strict';
const {measureConditions}=require('./condition-matcher');
const {compareLineage}=require('./lineage-matcher');

function hostGroup(c){
  try{
    const h=new URL(c.canonical_locator.url).hostname.toLowerCase().replace(/\.$/,'');
    // Conservative same-site heuristic, not proof of different ownership.
    return h.split('.').slice(-2).join('.');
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
function assessSources(candidates,plan,measurements){
  const eligible=candidates.filter(isUsable);
  const rejectedEdition=new Set((measurements.freshness?.measurements||[]).filter(m=>m.state==='OUT_OF_AS_OF_SCOPE').map(m=>m.candidate_id));
  // Version is a scope discriminator; unknown versions remain visible but
  // cannot be counted as evidence of a particular edition.
  const edition=plan.conditions.filter(c=>c.required&&c.field==='version'&&c.operator==='EQ');
  const scoped=eligible.filter(c=>!rejectedEdition.has(c.candidate_id)&&edition.every(e=>measureConditions([c],[e])[0].status==='CONFIRMED'));
  const accepted=new Map();
  for(const c of scoped)if(c.registered_kb_source)accepted.set(c.candidate_id,new Set(['REGISTERED_PUBLIC_KB']));
  const conditions=plan.conditions.map(condition=>{
    // Literal matching is a source comparison, not a semantic entailment claim.
    // EXISTS, empty strings and generic keywords do not establish agreement.
    const value=condition.normalized_value;
    const comparable=condition.operator!=='EXISTS'&&value!=null&&value!==''&&
      (condition.field!=='text'||(condition.operator==='CONTAINS'&&typeof value==='string'&&value.length>=8));
    const m=measureConditions(scoped,[condition])[0];
    const supporting=scoped.filter(c=>m.supporting_candidate_ids.includes(c.candidate_id));
    const kb=supporting.filter(c=>c.registered_kb_source);
    const general=supporting.filter(c=>!c.registered_kb_source&&c.source_class==='FREE_GENERAL_WEB'&&c.retrieval_trace?.fetched_actual_page===true);
    const pairs=[];
    if(comparable)for(let i=0;i<general.length;i++)for(let j=i+1;j<general.length;j++)if(independentPair(general[i],general[j])){
      pairs.push([general[i].candidate_id,general[j].candidate_id]);
    }
    const disputed=m.contradicting_candidate_ids.length>0||(measurements.conflict?.conflicts||[]).some(x=>x.condition_id===condition.condition_id);
    const matchedIds=[...new Set(pairs.flat())].sort();
    if(!disputed)for(const id of matchedIds){
      if(!accepted.has(id))accepted.set(id,new Set());
      accepted.get(id).add('INDEPENDENT_GENERAL_AGREEMENT:'+condition.condition_id);
    }
    return {condition_id:condition.condition_id,status:disputed?'CONFLICT':kb.length?'KB_SUPPORTED':matchedIds.length?'MULTIPLE_SOURCE_AGREEMENT':supporting.length?'SINGLE_OR_UNVERIFIED':'NO_MATCH',supporting_candidate_ids:m.supporting_candidate_ids,contradicting_candidate_ids:m.contradicting_candidate_ids,registered_kb_candidate_ids:kb.map(c=>c.candidate_id),general_agreement_candidate_ids:matchedIds,independent_pairs:pairs};
  });
  return Object.freeze({policy:'REGISTERED_KB_OR_INDEPENDENT_GENERAL_V1',decision_authority:'CALLER_AI',semantic_truth_confirmed:false,conditions,
    accepted_candidate_ids:[...accepted.keys()].sort(),
    candidate_decisions:candidates.map(c=>({candidate_id:c.candidate_id,status:accepted.has(c.candidate_id)?'ACCEPTED_AS_SOURCE':'REFERENCE_ONLY',reasons:accepted.has(c.candidate_id)?[...accepted.get(c.candidate_id)]:['INSUFFICIENT_OR_OUT_OF_SCOPE']}))});
}
module.exports={assessSources,independentPair};
