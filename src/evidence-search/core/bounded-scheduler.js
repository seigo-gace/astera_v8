'use strict';

const { ProviderResilienceController } = require('./provider-resilience');

function withTimeout(run, ms, label, context) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    const parent = context.signal;
    const deadline = Math.min(Date.now()+ms, context.deadline_at || Infinity);
    let settled = false, timer;
    const finish = (error, value) => {
      if (settled) return;
      settled=true; clearTimeout(timer); parent?.removeEventListener?.('abort',abort);
      if (error) { controller.abort(error); reject(error); } else resolve(value);
    };
    const abort=()=>finish(Object.assign(new Error(label+' cancelled'),{code:'SEARCH_CANCELLED'}));
    if(parent?.aborted) return abort();
    parent?.addEventListener?.('abort',abort,{once:true});
    timer=setTimeout(()=>finish(Object.assign(new Error(label+' timed out'),{code:'PROVIDER_TIMEOUT'})),Math.max(1,deadline-Date.now()));
    Promise.resolve().then(()=>{
      if(controller.signal.aborted) throw controller.signal.reason;
      return run(Object.freeze({...context,signal:controller.signal,deadline_at:deadline,remaining_ms:()=>Math.max(1,deadline-Date.now())}));
    }).then(value=>finish(null,value),error=>finish(error));
  });
}

function transportOutcome(value) {
  const rows=Array.isArray(value?.query_results)?value.query_results:[];
  if(!rows.length || rows.some(row=>row.retrieval_status!=='RETRIEVAL_FAILED')) return null;
  const codes=rows.flatMap(row=>[row.error_code,...(row.failure_codes||[])]).filter(Boolean);
  const retryable=codes.find(code=>/(?:TIMEOUT|ECONN|ENOTFOUND|EAI_AGAIN|RESET|NETWORK|HTTP_429|HTTP_5\d\d|SEARCH_CHALLENGE)/i.test(code));
  return retryable ? Object.assign(new Error('all provider queries failed'),{code:retryable}) : null;
}

class BoundedScheduler {
  constructor(options = {}) {
    this.globalConcurrency = Math.max(1, Number(options.globalConcurrency || 8));
    this.perProviderConcurrency = Math.max(1, Number(options.perProviderConcurrency || 2));
    this.resilience = options.resilienceController || new ProviderResilienceController({
      failureThreshold: Number(options.failureThreshold || process.env.ASTERA_SEARCH_BREAKER_FAILURE_THRESHOLD || 3),
      openMs: Number(options.openMs || process.env.ASTERA_SEARCH_BREAKER_OPEN_MS || 30_000)
    });
  }

  health() {
    return this.resilience.health();
  }

  async run(tasks, context = {}) {
    const queue = [...tasks];
    const activeByProvider = new Map();
    const results = [];
    let active = 0;
    return new Promise((resolve) => {
      const drain = () => {
        if (!queue.length && active === 0) return resolve(results);
        let started = false;
        for (let i = 0; i < queue.length && active < this.globalConcurrency;) {
          const task = queue[i];
          const providerId = task.provider.provider_id;
          const current = activeByProvider.get(providerId) || 0;
          if (current >= this.perProviderConcurrency) { i += 1; continue; }

          const admission = this.resilience.before(providerId);
          if (!admission.allowed) {
            queue.splice(i, 1);
            const error = new Error(`${providerId} circuit is open`);
            error.code = 'PROVIDER_CIRCUIT_OPEN';
            error.retry_after_ms = admission.retry_after_ms;
            results.push({
              status: 'REJECTED', provider: task.provider, error, duration_ms: 0,
              circuit: admission.circuit
            });
            started = true;
            continue;
          }

          queue.splice(i, 1);
          started = true;
          active += 1;
          activeByProvider.set(providerId, current + 1);
          const startedAt = Date.now();
          const timeoutMs = Math.max(1, Math.min(task.timeout_ms, context.remaining_ms?.() || task.timeout_ms));
          withTimeout(task.run, timeoutMs, providerId, context)
            .then((value) => results.push({
              status: 'FULFILLED', provider: task.provider, value, duration_ms: Date.now() - startedAt,
              circuit: transportOutcome(value) ? this.resilience.failure(providerId,transportOutcome(value)) : this.resilience.success(providerId)
            }))
            .catch((error) => results.push({
              status: 'REJECTED', provider: task.provider, error, duration_ms: Date.now() - startedAt,
              circuit: this.resilience.failure(providerId, error)
            }))
            .finally(() => {
              active -= 1;
              activeByProvider.set(providerId, Math.max(0, (activeByProvider.get(providerId) || 1) - 1));
              drain();
            });
        }
        if (!queue.length && active === 0) return resolve(results);
        if (!started && active === 0 && queue.length) {
          const impossible = queue.shift();
          results.push({ status: 'REJECTED', provider: impossible.provider, error: Object.assign(new Error('scheduler deadlock prevented'), { code: 'SCHEDULER_DEADLOCK' }), duration_ms: 0, circuit: null });
          drain();
        }
      };
      drain();
    });
  }
}

module.exports = { BoundedScheduler };
