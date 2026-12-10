'use strict';

const crypto=require('node:crypto');
const {compileQueryPlan}=require('./query-plan-compiler');
const {BoundedScheduler}=require('./bounded-scheduler');
const {ProviderRegistry}=require('../providers/provider-registry');
const {normalizeProviderResult}=require('../evidence/normalizer');
const {deduplicateCandidates,selectCollectionCandidates}=require('../evidence/deduplicator');
const {measureConditions}=require('../evidence/condition-matcher');
const {assessSources}=require('../evidence/source-assessment');
const {analyzeLineage,compareLineage}=require('../evidence/lineage-matcher');
const {detectConflicts}=require('../evidence/conflict-detector');
const {measureFreshness}=require('../evidence/freshness-measurer');
const {evaluateInformationQuality,loadInformationQualityProfiles}=require('../../quality-completion-evaluator');
const {stableStringify}=require('../../quality-completion-evaluator/utils/stable-json');

const sha256=(value)=>crypto.createHash('sha256').update(typeof value==='string'?value:stableStringify(value)).digest('hex');
function deepFreeze(value){if(!value||typeof value!=='object'||Object.isFrozen(value))return value;for(const child of Object.values(value))deepFreeze(child);return Object.freeze(value);}
async function notifyLifecycle(context,state,value,patch={}){if(typeof context.lifecycle!=='function')return null;return context.lifecycle(state,value,patch);}
function buildCoverage(selectedProviders,executions){if(!selectedProviders.length)return Object.freeze({registry_coverage_state:'UNKNOWN',discovery_scope_state:'UNKNOWN',selected_provider_count:0,completed_provider_count:0});const completed=executions.filter((item)=>item.status==='FULFILLED'&&(item.normalized.query_results||[]).some(q=>q.retrieval_status!=='RETRIEVAL_FAILED')),allCompleted=completed.length===selectedProviders.length,completeDiscovery=allCompleted&&completed.every((item)=>item.normalized.coverage_state==='COMPLETE_FOR_QUERY_SCOPE');return Object.freeze({registry_coverage_state:allCompleted?'COMPLETE_FOR_ACTIVE_REGISTRY':completed.length?'PARTIAL_ACTIVE_REGISTRY':'UNKNOWN',discovery_scope_state:completeDiscovery?'COMPLETE_FOR_QUERY_SCOPE':completed.length?'PARTIAL_FOR_QUERY_SCOPE':'UNKNOWN',selected_provider_count:selectedProviders.length,completed_provider_count:completed.length});}
function resolveInformationProfile(plan,overlays){const profiles=loadInformationQualityProfiles();const domainId=plan.domain_lens?.id?String(plan.domain_lens.id).toUpperCase():null;let groupId,profile,extra={};if(domainId){groupId=profiles.domain_profile_map[domainId];if(!groupId||!profiles.profile_groups[groupId])throw Object.assign(new Error(`unsupported domain profile: ${domainId}`),{code:'INFORMATION_PROFILE_INVALID'});profile={...(profiles.profile_groups[groupId]||{})};}else{groupId='STANDARD';profile={...(profiles.profile_groups.STANDARD||{})};extra={domain_resolution:'UNRESOLVED'};}for(const overlayId of overlays||[]){const overlay=profiles.overlay_profiles?.[overlayId];if(!overlay)continue;if(overlay.profile_group&&profiles.profile_groups[overlay.profile_group]){groupId=overlay.profile_group;profile={...profile,...profiles.profile_groups[groupId]};}profile={...profile,...overlay,freshness_policy:{...(profile.freshness_policy||{}),...(overlay.freshness_policy||{})},required_source_roles:[...new Set([...(profile.required_source_roles||[]),...(overlay.required_source_roles||[])])]};}return Object.freeze({group_id:groupId,...profile,...extra});}
function buildMeasurements({candidates,plan,executions,selectedProviders,informationProfile}){const lineageBase=analyzeLineage(candidates),officialRecords=new Set(candidates.filter((candidate)=>['OFFICIAL','PRIMARY'].includes(candidate.source_role)).map((candidate)=>candidate.canonical_record_id).filter(Boolean));return Object.freeze({conditions:Object.freeze(measureConditions(candidates,plan.conditions)),lineage:Object.freeze({...lineageBase,distinct_official_record_count:officialRecords.size}),conflict:detectConflicts(candidates,plan.conditions),freshness:measureFreshness(candidates,plan,informationProfile.freshness_policy||{}),coverage:buildCoverage(selectedProviders,executions)});}
function providerTaskTimeoutMs(provider,context){return Math.max(100,Math.min(12000,provider.latency_p95_ms*2,context.remaining_ms()));}
function buildProviderTasks(providers,phase,plan,context,querySet){return providers.map((provider)=>({provider,timeout_ms:providerTaskTimeoutMs(provider,context),run:(taskContext=context)=>provider.search(Object.freeze({schema_version:'astera.evidence-search.provider-plan.v1',phase,request_id:context.request_id,query_plan_hash:plan.plan_hash,effective_as_of:plan.effective_as_of,domain_lens:plan.domain_lens,...(plan.result_mode==='COLLECT_ONLY'?{result_mode:'COLLECT_ONLY'}:{}),conditions:plan.conditions,query_set:querySet,maximum_results:plan.maximum_results}),Object.freeze({signal:taskContext.signal,deadline_at:taskContext.deadline_at,remaining_ms:taskContext.remaining_ms,caller_id:context.caller_id,request_id:context.request_id}))}));}
function providerQueryBindingError(message){const error=new Error(message);error.code='PROVIDER_QUERY_BINDING_INVALID';return error;}
function validateProviderQueryBindings(normalized,querySet){const requestedIds=new Set((querySet||[]).map((query)=>String(query?.query_id||'').trim()).filter(Boolean)),relevantRows=(normalized?.query_results||[]).filter((row)=>requestedIds.has(String(row?.query_id||''))),candidates=normalized?.candidates||[],candidatesByRecordId=new Map(),candidateByCandidateId=new Map(),referencedCandidateIds=new Set();for(const candidate of candidates){const recordId=String(candidate.canonical_record_id||'').trim(),candidateId=String(candidate.candidate_id||'').trim();if(recordId){if(!candidatesByRecordId.has(recordId))candidatesByRecordId.set(recordId,[]);candidatesByRecordId.get(recordId).push(candidate);}if(candidateId){const existing=candidateByCandidateId.get(candidateId);if(existing&&existing.canonical_record_id!==candidate.canonical_record_id)throw providerQueryBindingError(`candidate_id is ambiguous: ${candidateId}`);candidateByCandidateId.set(candidateId,candidate);}}for(const row of relevantRows){const ids=(row.candidate_record_ids||[]).map((value)=>String(value||'').trim()).filter(Boolean);if(row.retrieval_status!=='FOUND'){if(ids.length)throw providerQueryBindingError(`query ${row.query_id} has candidate ids with status ${row.retrieval_status}`);continue;}for(const id of ids){const direct=candidateByCandidateId.get(id),recordMatches=candidatesByRecordId.get(id)||[],matches=direct?[direct]:recordMatches;if(!matches.length)throw providerQueryBindingError(`query ${row.query_id} references unknown candidate: ${id}`);for(const candidate of matches)referencedCandidateIds.add(candidate.candidate_id);}}for(const candidate of candidates){if(!referencedCandidateIds.has(candidate.candidate_id))throw providerQueryBindingError(`candidate is not bound to a requested FOUND query: ${candidate.canonical_record_id||candidate.candidate_id}`);}return normalized;}
async function executePhase({providers,phase,plan,context,scheduler,querySet}){if(!providers.length)return[];const rawExecutions=await scheduler.run(buildProviderTasks(providers,phase,plan,context,querySet),context);return rawExecutions.map((execution)=>{if(execution.status!=='FULFILLED')return Object.freeze({status:'REJECTED',provider:execution.provider,duration_ms:execution.duration_ms,error:{code:execution.error?.code||'PROVIDER_FAILED',message:execution.error?.message||'provider failed'}});try{const normalized=validateProviderQueryBindings(normalizeProviderResult(execution.value,execution.provider),querySet);return Object.freeze({...execution,normalized});}catch(error){return Object.freeze({status:'REJECTED',provider:execution.provider,duration_ms:execution.duration_ms,error:{code:error.code||'PROVIDER_RESPONSE_INVALID',message:error.message}});}});}
function collectCandidates(executions){return executions.filter((execution)=>execution.status==='FULFILLED').flatMap((execution)=>execution.normalized.candidates);}
function selectNewCorroboration(initialCandidates,reinforcementCandidates,profile){
  const accepted=[];
  for(const candidate of reinforcementCandidates){
    const prior=[...initialCandidates,...accepted];
    if(prior.some(item=>(item.canonical_record_id && item.canonical_record_id===candidate.canonical_record_id)||compareLineage(item,candidate)==='DEPENDENT'))continue;
    const authorityMode=profile?.corroboration_mode==='AUTHORITY_MULTI_RECORD_REQUIRED';
    const qualifying=authorityMode
      ? ['OFFICIAL','PRIMARY'].includes(candidate.source_role) && Boolean(candidate.canonical_record_id)
      : initialCandidates.some(item=>compareLineage(item,candidate)==='INDEPENDENT');
    if(qualifying)accepted.push(candidate);
  }
  return accepted;
}
function buildEvaluationRequest({phase,plan,payload,candidates,measurements,reinforcementAttemptCount,newCorroborationCount}){return Object.freeze({schema_version:'astera.information-quality-request.v1',phase,domain_lens:plan.domain_lens,overlays:Object.freeze([...(payload.overlays||[])]),jurisdictions:Object.freeze([...(payload.jurisdictions||[])]),conditions:plan.conditions,candidates:Object.freeze(candidates),measurements,reinforcement_attempt_count:reinforcementAttemptCount,new_corroboration_count:newCorroborationCount});}
function queryExecution(executions,querySet){return Object.freeze((querySet||[]).map((query)=>{const providerRecords=[];for(const execution of executions){if(execution.status!=='FULFILLED'){providerRecords.push(Object.freeze({provider_id:execution.provider.provider_id,status:'RETRIEVAL_FAILED',error_code:execution.error?.code||'PROVIDER_FAILED'}));continue;}const record=(execution.normalized.query_results||[]).find((item)=>item.query_id===query.query_id);providerRecords.push(record?Object.freeze({provider_id:execution.provider.provider_id,status:record.retrieval_status,error_code:record.error_code||null,candidate_record_ids:record.candidate_record_ids||[],...(record.failure_codes?{failure_codes:record.failure_codes}:{}),...(record.out_of_scope_records?{out_of_scope_records:record.out_of_scope_records}:{})}):Object.freeze({provider_id:execution.provider.provider_id,status:'RETRIEVAL_FAILED',error_code:'QUERY_RESULT_MISSING'}));}const statuses=providerRecords.map((record)=>record.status);const status=!providerRecords.length||statuses.includes('RETRIEVAL_FAILED')?'RETRIEVAL_FAILED':statuses.includes('FOUND')?'FOUND':'NOT_FOUND';return Object.freeze({query_id:query.query_id,claim_id:query.claim_id||null,role:query.role||query.class||null,status,provider_records:Object.freeze(providerRecords)});}));}
function executionReports(executions){return Object.freeze(executions.map(execution=>{
  const fulfilled=execution.status==='FULFILLED';
  const rows=fulfilled?execution.normalized.query_results:Object.freeze([]);
  const found=rows.filter(q=>q.retrieval_status==='FOUND').length;
  const absent=rows.filter(q=>q.retrieval_status==='NOT_FOUND').length;
  const failed=rows.filter(q=>q.retrieval_status==='RETRIEVAL_FAILED'||q.failure_codes?.length).length;
  const failureCodes=[...new Set([execution.error?.code,...rows.flatMap(q=>[q.error_code,...(q.failure_codes||[])])].filter(Boolean))];
  const retrievalState=!fulfilled||(!found&&!absent)?'RETRIEVAL_FAILED':failed||execution.normalized.coverage_state!=='COMPLETE_FOR_QUERY_SCOPE'?'PARTIAL':found?'FOUND':'NOT_FOUND';
  return Object.freeze({provider_id:execution.provider.provider_id,source_class:execution.provider.source_class,status:execution.status,duration_ms:execution.duration_ms,candidate_count:fulfilled?execution.normalized.candidates.length:0,query_results:rows,error_code:execution.error?.code||null,retrieval_state:retrievalState,found_query_count:found,not_found_query_count:absent,failed_or_partial_query_count:failed,failure_codes:Object.freeze(failureCodes)});
}));}
function normalizeEvaluator(evaluator){if(typeof evaluator==='function')return evaluator;if(evaluator&&typeof evaluator.evaluate==='function')return evaluator.evaluate.bind(evaluator);throw new TypeError('informationQualityEvaluator must be a function or expose evaluate()');}
async function invokeEvaluator(evaluator,request,context){const result=await evaluator(request,context);if(!result||typeof result!=='object'||Array.isArray(result)){const error=new Error('information quality evaluator returned an invalid result');error.code='INFORMATION_QUALITY_RESPONSE_INVALID';throw error;}if(!result.status||!Number.isInteger(result.score_bp)){const error=new Error('information quality evaluator result is incomplete');error.code='INFORMATION_QUALITY_RESPONSE_INVALID';throw error;}return result;}
function throwIfCallerCancelled(signal){if(!signal?.aborted)return;const error=new Error('evidence search cancelled by caller');error.code='SEARCH_CANCELLED';error.status=499;throw error;}
function recoveryArtifactError(stage){const error=new Error(`required recovery checkpoint is invalid: ${stage}`);error.code='RECOVERY_ARTIFACT_INVALID';return error;}
function recoveryStage(recovery,stage){const value=recovery?.stages?.[stage];if(!value||typeof value!=='object'||Array.isArray(value))throw recoveryArtifactError(stage);return value;}
function recoveryArray(value,field,stage){if(!Array.isArray(value?.[field]))throw recoveryArtifactError(stage);return value[field];}
function recoveredQuality(value,stage,collectionOnly=false){if(!value?.status||!(Number.isInteger(value.score_bp)||(collectionOnly&&['NOT_EVALUATED','SOURCE_ASSESSED'].includes(value.status)&&value.score_bp===null)))throw recoveryArtifactError(stage);return value;}
function collectionQuality(phase,candidates,plan,measurements){const assessment=assessSources(candidates,plan,measurements);return Object.freeze({phase,status:'SOURCE_ASSESSED',score_bp:null,reason:'CALLER_DECISION_AUTHORITY',blocking_reasons:[],source_assessment:{policy:assessment.policy,accepted_candidate_count:assessment.accepted_candidate_ids.length,condition_statuses:assessment.conditions.map(c=>({condition_id:c.condition_id,status:c.status}))}});}
function combineCoverage(...records){const phases=records.filter((record)=>record&&Number(record.selected_provider_count)>0),selectedProviderCount=phases.reduce((sum,record)=>sum+Number(record.selected_provider_count||0),0),completedProviderCount=phases.reduce((sum,record)=>sum+Number(record.completed_provider_count||0),0),allCompleted=selectedProviderCount>0&&selectedProviderCount===completedProviderCount,completeDiscovery=allCompleted&&phases.every((record)=>record.discovery_scope_state==='COMPLETE_FOR_QUERY_SCOPE');return Object.freeze({registry_coverage_state:allCompleted?'COMPLETE_FOR_ACTIVE_REGISTRY':completedProviderCount?'PARTIAL_ACTIVE_REGISTRY':'UNKNOWN',discovery_scope_state:completeDiscovery?'COMPLETE_FOR_QUERY_SCOPE':completedProviderCount?'PARTIAL_FOR_QUERY_SCOPE':'UNKNOWN',selected_provider_count:selectedProviderCount,completed_provider_count:completedProviderCount});}
function recoveryPlanMismatch(){const error=new Error('recomputed recovery plan does not match the persisted plan');error.code='EVIDENCE_RECOVERY_PLAN_MISMATCH';return error;}

class SearchOrchestrator{
  constructor(options={}){this.registry=options.providerRegistry instanceof ProviderRegistry?options.providerRegistry:new ProviderRegistry(options.providers||[]);this.scheduler=options.scheduler||new BoundedScheduler({globalConcurrency:options.globalConcurrency||process.env.ASTERA_SEARCH_GLOBAL_CONCURRENCY||8,perProviderConcurrency:options.perProviderConcurrency||process.env.ASTERA_SEARCH_PER_ADAPTER_CONCURRENCY||2});this.evaluator=normalizeEvaluator(options.informationQualityEvaluator||evaluateInformationQuality);this.evaluatorMode=String(options.informationQualityEvaluatorMode||(options.informationQualityEvaluator?'INJECTED':'IN_PROCESS'));}
  health(){const providers=this.registry.health(),activeProviderCount=providers.filter((provider)=>provider.active_search_eligible===true).length;return Object.freeze({status:activeProviderCount>0?'OK':'UNAVAILABLE_NO_ACTIVE_PROVIDER',module:'astera-evidence-search',provider_count:this.registry.providers.length,active_provider_count:activeProviderCount,providers,evaluator_mode:this.evaluatorMode,ai_used:false,payment_execution:false});}
  async execute(payload,outerContext={}){
    const outerSignal=outerContext.signal;
    throwIfCallerCancelled(outerSignal);
    const startedAt=Date.now();
    const requestId=String(payload?.request_id||outerContext.request_id||`evs_${crypto.randomUUID()}`);
    const callerId=String(outerContext.caller_id||payload?.caller_id||'anonymous');
    const executionTime=String(outerContext.execution_time||new Date().toISOString());
    const recovery=outerContext.recovery||null;
    const plannedRecovery=recovery?.stages?.PLANNED||null;
    const recoveryEffectiveAsOf=recovery?.job?.effective_as_of;
    if(recovery&&plannedRecovery&&(!recoveryEffectiveAsOf||!recovery.job?.query_plan_hash))throw recoveryArtifactError('PLANNED');
    const plan=compileQueryPlan(payload,{execution_time:executionTime,effective_as_of:recovery?recoveryEffectiveAsOf:outerContext.effective_as_of});
    if(plannedRecovery&&(
      plan.plan_hash!==recovery.job.query_plan_hash
      || plannedRecovery.query_plan_hash!==recovery.job.query_plan_hash
      || plannedRecovery.effective_as_of!==recovery.job.effective_as_of
    ))throw recoveryPlanMismatch();
    const collectionOnly=plan.result_mode==='COLLECT_ONLY';
    const initialTexts=new Set(plan.primary_query_set.map(q=>q.text));
    const extraTexts=new Set();
    const reinforcementQueries=collectionOnly?plan.reinforcement_query_set.filter(q=>{
      if(initialTexts.has(q.text)||extraTexts.has(q.text))return false;
      extraTexts.add(q.text);return true;
    }):plan.reinforcement_query_set;
    const shouldSupplementCollection=collectionOnly&&reinforcementQueries.length>0;
    const deadlineAt=startedAt+plan.deadline_ms;
    const controller=new AbortController();
    const abortFromOuter=()=>controller.abort(outerSignal.reason);
    const timer=setTimeout(()=>controller.abort(),plan.deadline_ms);
    const context=Object.freeze({request_id:requestId,caller_id:callerId,execution_time:executionTime,deadline_at:deadlineAt,signal:controller.signal,lifecycle:outerContext.lifecycle,remaining_ms:()=>Math.max(1,deadlineAt-Date.now())});
    if(outerSignal?.aborted)abortFromOuter();else outerSignal?.addEventListener?.('abort',abortFromOuter,{once:true});
    try{
      throwIfCallerCancelled(outerSignal);
      if(!plannedRecovery)await notifyLifecycle(context,'PLANNED',{schema_version:plan.schema_version,query_plan_hash:plan.plan_hash,effective_as_of:plan.effective_as_of,domain_lens:plan.domain_lens,source_policy:plan.source_policy,primary_query_count:plan.primary_query_set.length,reinforcement_query_count:plan.reinforcement_query_set.length},{effective_as_of:plan.effective_as_of,query_plan_hash:plan.plan_hash});
      throwIfCallerCancelled(outerSignal);
      const informationProfile=resolveInformationProfile(plan,payload.overlays||[]);
      const resumedInitialSearch=Boolean(recovery?.stages?.INITIAL_SEARCH_COMPLETED);
      let initialProviders=[];
      let initialExecutions=[];
      let initialCandidates;
      let initialMeasurements;
      let initialProviderExecution;
      let initialQueryExecution;
      if(resumedInitialSearch){
        const checkpoint=recoveryStage(recovery,'INITIAL_SEARCH_COMPLETED');
        initialCandidates=recoveryArray(checkpoint,'candidates','INITIAL_SEARCH_COMPLETED');
        initialProviderExecution=recoveryArray(checkpoint,'provider_execution','INITIAL_SEARCH_COMPLETED');
        initialQueryExecution=recoveryArray(checkpoint,'query_execution','INITIAL_SEARCH_COMPLETED');
        if(!checkpoint.measurements||typeof checkpoint.measurements!=='object'||Array.isArray(checkpoint.measurements))throw recoveryArtifactError('INITIAL_SEARCH_COMPLETED');
        initialMeasurements=checkpoint.measurements;
      }else{
        initialProviders=this.registry.select(plan,'INITIAL');
        initialExecutions=await executePhase({providers:initialProviders,phase:'INITIAL',plan,context,scheduler:this.scheduler,querySet:plan.primary_query_set});
        throwIfCallerCancelled(outerSignal);
        initialQueryExecution=queryExecution(initialExecutions,plan.primary_query_set);
        const rawInitial=collectCandidates(initialExecutions);
        const selected=collectionOnly?selectCollectionCandidates(rawInitial,plan,initialQueryExecution):null;
        initialCandidates=selected?selected.candidates:deduplicateCandidates(rawInitial).slice(0,plan.maximum_results);
        initialMeasurements=buildMeasurements({candidates:initialCandidates,plan,executions:initialExecutions,selectedProviders:initialProviders,informationProfile});
        if(selected)initialMeasurements=Object.freeze({...initialMeasurements,collection_selection:{initial:selected.diagnostics}});
        initialProviderExecution=executionReports(initialExecutions);
        await notifyLifecycle(context,'INITIAL_SEARCH_COMPLETED',{candidates:initialCandidates,measurements:initialMeasurements,provider_execution:initialProviderExecution,query_execution:initialQueryExecution});
      }
      throwIfCallerCancelled(outerSignal);
      let initialQuality;
      if(recovery?.stages?.INITIAL_JUDGED){
        initialQuality=recoveredQuality(recoveryStage(recovery,'INITIAL_JUDGED'),'INITIAL_JUDGED',collectionOnly);
      }else{
        initialQuality=collectionOnly?collectionQuality('INITIAL',initialCandidates,plan,initialMeasurements):await invokeEvaluator(this.evaluator,buildEvaluationRequest({phase:'INITIAL',plan,payload,candidates:initialCandidates,measurements:initialMeasurements,reinforcementAttemptCount:0,newCorroborationCount:0}),context);
        throwIfCallerCancelled(outerSignal);
        await notifyLifecycle(context,'INITIAL_JUDGED',initialQuality,{initial_score_bp:initialQuality.score_bp});
      }
      throwIfCallerCancelled(outerSignal);
      let finalCandidates=initialCandidates;
      let finalMeasurements=initialMeasurements;
      let finalQuality=initialQuality;
      let newCorroborationCount=0;
      let reinforcementProviderExecution=[];
      let reinforcementQueryExecution=[];
      const supplement=initialQuality.status==='REINFORCEMENT_REQUIRED'||shouldSupplementCollection;
      if(supplement){
        if(recovery?.stages?.REINFORCEMENT_COMPLETED){
          const checkpoint=recoveryStage(recovery,'REINFORCEMENT_COMPLETED');
          finalCandidates=recoveryArray(checkpoint,'candidates','REINFORCEMENT_COMPLETED');
          reinforcementProviderExecution=recoveryArray(checkpoint,'provider_execution','REINFORCEMENT_COMPLETED');
          reinforcementQueryExecution=recoveryArray(checkpoint,'query_execution','REINFORCEMENT_COMPLETED');
          if(!checkpoint.measurements||typeof checkpoint.measurements!=='object'||Array.isArray(checkpoint.measurements)||!Number.isSafeInteger(checkpoint.new_corroboration_count))throw recoveryArtifactError('REINFORCEMENT_COMPLETED');
          finalMeasurements=checkpoint.measurements;
          newCorroborationCount=checkpoint.new_corroboration_count;
        }else{
          const reinforcementProviders=this.registry.select(plan,'REINFORCEMENT');
          const reinforcementExecutions=await executePhase({providers:reinforcementProviders,phase:'REINFORCEMENT',plan,context,scheduler:this.scheduler,querySet:reinforcementQueries});
          throwIfCallerCancelled(outerSignal);
          reinforcementQueryExecution=queryExecution(reinforcementExecutions,reinforcementQueries);
          const reinforcementCandidates=deduplicateCandidates(collectCandidates(reinforcementExecutions));
          const newCorroboration=selectNewCorroboration(initialCandidates,reinforcementCandidates,informationProfile);
          newCorroborationCount=newCorroboration.length;
          const selected=collectionOnly?selectCollectionCandidates([...initialCandidates,...reinforcementCandidates],plan,[...initialQueryExecution,...reinforcementQueryExecution]):null;
          finalCandidates=selected?selected.candidates:deduplicateCandidates([...initialCandidates,...reinforcementCandidates]).slice(0,plan.maximum_results);
          newCorroborationCount=newCorroboration.filter(item=>finalCandidates.some(retained=>retained.candidate_id===item.candidate_id)).length;
          const phaseMeasurements=buildMeasurements({candidates:finalCandidates,plan,executions:reinforcementExecutions,selectedProviders:reinforcementProviders,informationProfile});
          finalMeasurements=resumedInitialSearch
            ? Object.freeze({...phaseMeasurements,coverage:combineCoverage(initialMeasurements.coverage,phaseMeasurements.coverage)})
            : buildMeasurements({candidates:finalCandidates,plan,executions:[...initialExecutions,...reinforcementExecutions],selectedProviders:[...initialProviders,...reinforcementProviders],informationProfile});
          if(selected)finalMeasurements=Object.freeze({...finalMeasurements,collection_selection:{initial:initialMeasurements.collection_selection?.initial||null,final:selected.diagnostics}});
          reinforcementProviderExecution=executionReports(reinforcementExecutions);
          await notifyLifecycle(context,'REINFORCEMENT_COMPLETED',{candidates:finalCandidates,measurements:finalMeasurements,provider_execution:reinforcementProviderExecution,query_execution:reinforcementQueryExecution,new_corroboration_count:newCorroborationCount},{reinforcement_attempt_count:1});
        }
        throwIfCallerCancelled(outerSignal);
        if(recovery?.stages?.FINAL_JUDGED){
          finalQuality=recoveredQuality(recoveryStage(recovery,'FINAL_JUDGED'),'FINAL_JUDGED',collectionOnly);
        }else{
          finalQuality=collectionOnly?collectionQuality('FINAL',finalCandidates,plan,finalMeasurements):await invokeEvaluator(this.evaluator,buildEvaluationRequest({phase:'FINAL',plan,payload,candidates:finalCandidates,measurements:finalMeasurements,reinforcementAttemptCount:1,newCorroborationCount}),context);
          throwIfCallerCancelled(outerSignal);
          await notifyLifecycle(context,'FINAL_JUDGED',finalQuality,{final_score_bp:finalQuality.score_bp,reinforcement_attempt_count:1});
        }
      }else if(recovery?.stages?.FINAL_JUDGED){
        finalQuality=recoveredQuality(recoveryStage(recovery,'FINAL_JUDGED'),'FINAL_JUDGED',collectionOnly);
      }else{
        await notifyLifecycle(context,'FINAL_JUDGED',finalQuality,{final_score_bp:finalQuality.score_bp,reinforcement_attempt_count:0});
      }
      throwIfCallerCancelled(outerSignal);
      const allQueries=[...initialQueryExecution,...reinforcementQueryExecution];
      const collectionPartial=finalMeasurements.coverage.discovery_scope_state!=='COMPLETE_FOR_QUERY_SCOPE'||
        allQueries.some(q=>q.status==='RETRIEVAL_FAILED'||q.provider_records?.some(r=>r.failure_codes?.length))||
        (shouldSupplementCollection&&!reinforcementProviderExecution.length);
      const collection=collectionOnly?{
        decision_authority:'CALLER_AI',adoption_status:'ASSESSED',assessment:assessSources(finalCandidates,plan,finalMeasurements),
        status:finalCandidates.length?(collectionPartial?'PARTIAL':'COLLECTED'):(collectionPartial?'RETRIEVAL_FAILED':'NOT_FOUND'),
        candidate_count:finalCandidates.length,candidates:Object.freeze(finalCandidates),
        measurements:finalMeasurements,maximum_results:plan.maximum_results,
        result_limit_reached:finalCandidates.length>=plan.maximum_results
      }:null;
      const result={schema_version:'astera.evidence-search.result.v1',request_id:requestId,caller_id:callerId,status:collectionOnly?'COLLECTION_COMPLETE':finalQuality.status,execution_time:executionTime,effective_as_of:plan.effective_as_of,query_plan_hash:plan.plan_hash,duration_ms:Date.now()-startedAt,evidence:Object.freeze(collectionOnly?[]:finalCandidates),...(collectionOnly?{result_mode:'COLLECT_ONLY',collection}:{}),coverage:finalMeasurements.coverage,quality:Object.freeze({initial:initialQuality,final:finalQuality,reinforcement_attempt_count:supplement?1:0,new_corroboration_count:newCorroborationCount}),query_execution:Object.freeze({initial:initialQueryExecution,reinforcement:Object.freeze(reinforcementQueryExecution)}),provider_execution:Object.freeze({initial:initialProviderExecution,reinforcement:reinforcementProviderExecution}),paid_usage_reports:Object.freeze([]),ai_used:false,payment_executed:false};return deepFreeze({...result,result_hash:sha256(result)});
    }finally{clearTimeout(timer);outerSignal?.removeEventListener?.('abort',abortFromOuter);}
  }
}

module.exports={SearchOrchestrator,providerTaskTimeoutMs,queryExecution,validateProviderQueryBindings};
