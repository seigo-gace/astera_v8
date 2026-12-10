'use strict';

function defaultWait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function retryAfterMilliseconds(headers, fallbackMs, nowMs) {
  const raw = headers?.['retry-after'];
  if (raw == null) return fallbackMs;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const absolute = Date.parse(String(raw));
  if (Number.isFinite(absolute)) return Math.max(0, absolute - nowMs);
  return fallbackMs;
}

function createPacedTransport(options = {}) {
  const transport = options.transport;
  if (typeof transport !== 'function') throw new TypeError('transport must be a function');
  const minimumIntervalMs = Math.max(0, Number(options.minimumIntervalMs || 0));
  const maximumAttempts = Math.max(1, Math.min(3, Number(options.maximumAttempts || 2)));
  const fallbackRetryDelayMs = Math.max(minimumIntervalMs, Number(options.fallbackRetryDelayMs || 3000));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const wait = typeof options.wait === 'function' ? options.wait : defaultWait;
  let queue = Promise.resolve();
  let nextStartAt = 0;

  return async function pacedTransport(...args) {
    let release;
    const previous = queue;
    queue = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      let lastResponse;
      for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
        const delay = Math.max(0, nextStartAt - now());
        if (delay > 0) await wait(delay);
        nextStartAt = now() + minimumIntervalMs;
        lastResponse = await transport(...args);
        if (Number(lastResponse?.status) !== 429 || attempt >= maximumAttempts) return lastResponse;
        const retryDelay = retryAfterMilliseconds(lastResponse?.headers, fallbackRetryDelayMs, now());
        nextStartAt = Math.max(nextStartAt, now() + retryDelay);
      }
      return lastResponse;
    } finally {
      release();
    }
  };
}

// Local admission for published public API quotas; actual server headers remain
// authoritative. No waiting beyond the request budget and no alternate identities.
function createQuotaBoundTransport({transport,now=Date.now,limits}){
  const states=new Map(Object.entries(limits).map(([name,rule])=>[name,{rule,times:[],blockedUntil:0}]));
  return async function quotaBound(url,options={}){
    const kind=new URL(url).pathname.startsWith('/search/')?'search':'detail';
    const state=states.get(kind);
    if(!state)throw Object.assign(new Error('unconfigured API route'),{code:'SOURCE_QUOTA_ROUTE_INVALID'});
    const time=now();
    if(options.signal?.aborted)throw Object.assign(new Error('source cancelled'),{code:'SEARCH_CANCELLED'});
    state.times=state.times.filter(t=>time-t<state.rule.window_ms);
    if(time<state.blockedUntil||state.times.length>=state.rule.maximum)throw Object.assign(new Error('public API quota admission denied'),{code:'SOURCE_LOCAL_RATE_LIMIT'});
    state.times.push(time);
    const response=await transport(url,options);
    const remaining=response?.headers?.['x-ratelimit-remaining'];
    if(response?.status===429||remaining==='0'||remaining===0){
      const reset=Number(response?.headers?.['x-ratelimit-reset']||0)*1000;
      state.blockedUntil=Math.max(state.blockedUntil,time+retryAfterMilliseconds(response?.headers,state.rule.window_ms,time),reset);
    }
    return response;
  };
}

module.exports = { createPacedTransport, retryAfterMilliseconds, createQuotaBoundTransport };
