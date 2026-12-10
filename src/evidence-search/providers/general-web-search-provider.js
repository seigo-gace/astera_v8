'use strict';

const crypto = require('node:crypto');
const https = require('node:https');
const { secureGet, resolvePublicAddress, createPinnedLookup } = require('./secure-http-transport');
const { boundedMap } = require('../utils/bounded-map');
const {rankDiscoveryResults,topicMatch}=require('../evidence/deduplicator');
const { classifyOfficialDocument, nodeDocumentationVersion, nodeDocumentationRoute } = require('./official-document-source');

const SEARCH_ROUTES = Object.freeze([
  Object.freeze({
    engine: 'DUCKDUCKGO_HTML',
    host: 'html.duckduckgo.com',
    buildUrl: (query) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
  }),
  Object.freeze({
    engine: 'DUCKDUCKGO_LITE',
    host: 'lite.duckduckgo.com',
    buildUrl: (query) => `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`
  })
]);

const SEARCH_HOSTS = new Set(['duckduckgo.com', 'www.duckduckgo.com', 'html.duckduckgo.com', 'lite.duckduckgo.com']);
const MWMBL_HOST='api.mwmbl.org';
const PURILI_HOST='puri.li';
const MWMBL_SEARCH_URL='https://api.mwmbl.org/api/v2/search/';
const MAX_SEARCH_BYTES = 900 * 1024;
const MAX_PAGE_BYTES = 900 * 1024;
const MAX_PAGE_REDIRECTS = 2;

function sha256(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function decodeHtml(value) {
  const named = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    ndash: '–', mdash: '—', hellip: '…'
  };
  return String(value || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
    const key = String(entity).toLowerCase();
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : match;
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : match;
    }
    return Object.hasOwn(named, key) ? named[key] : match;
  });
}

function stripHtml(value) {
  return decodeHtml(String(value || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<template\b[^>]*>[\s\S]*?<\/template>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function attributeValue(attributes, name) {
  const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const quoted = String(attributes || '').match(new RegExp(`\\b${escaped}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i'));
  if (quoted) return decodeHtml(quoted[2]);
  const bare = String(attributes || '').match(new RegExp(`\\b${escaped}\\s*=\\s*([^\\s>]+)`, 'i'));
  return bare ? decodeHtml(bare[1]) : '';
}

function normalizeResultUrl(rawHref) {
  let href = decodeHtml(rawHref).trim();
  if (!href) return null;
  if (href.startsWith('//')) href = `https:${href}`;
  if (href.startsWith('/')) href = `https://duckduckgo.com${href}`;
  let parsed;
  try { parsed = new URL(href); } catch { return null; }
  const host = parsed.hostname.toLowerCase();
  if (SEARCH_HOSTS.has(host)) {
    const uddg = parsed.searchParams.get('uddg');
    if (!uddg) return null;
    try { parsed = new URL(uddg); } catch { return null; }
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (SEARCH_HOSTS.has(parsed.hostname.toLowerCase()) || [MWMBL_HOST,PURILI_HOST].includes(parsed.hostname.toLowerCase())) return null;
  parsed.hash = '';
  return parsed.toString();
}

function parseDuckDuckGoResults(html, engine) {
  const results = [];
  const seen = new Set();
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorPattern.exec(String(html || ''))) !== null) {
    const attrs = match[1] || '';
    const className = attributeValue(attrs, 'class').toLowerCase();
    if (!className.includes('result__a') && !className.includes('result-link')) continue;
    const url = normalizeResultUrl(attributeValue(attrs, 'href'));
    if (!url || seen.has(url)) continue;
    const title = stripHtml(match[2]).slice(0, 600);
    if (!title) continue;
    seen.add(url);
    results.push(Object.freeze({ engine, url, title, rank: results.length + 1 }));
    if (results.length >= 12) break;
  }
  return Object.freeze(results);
}

function validateGeneralPageUrl(rawUrl) {
  const url = new URL(String(rawUrl || ''));
  if (url.protocol !== 'https:') {
    const error = new Error('general web evidence page must use HTTPS');
    error.code = 'GENERAL_WEB_PROTOCOL_FORBIDDEN';
    throw error;
  }
  if (url.username || url.password) {
    const error = new Error('general web URL credentials are forbidden');
    error.code = 'GENERAL_WEB_URL_CREDENTIALS_FORBIDDEN';
    throw error;
  }
  if (SEARCH_HOSTS.has(url.hostname.toLowerCase()) || [MWMBL_HOST,PURILI_HOST].includes(url.hostname.toLowerCase())) {
    const error = new Error('search-engine result pages cannot be used as evidence');
    error.code = 'GENERAL_WEB_SEARCH_ENGINE_RESULT_FORBIDDEN';
    throw error;
  }
  return url;
}

function requestPublicPageOnce(url, address, options) {
  return new Promise((resolve, reject) => {
    const request = https.request({
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port || 443,
      method: 'GET',
      path: `${url.pathname}${url.search}`,
      servername: url.hostname,
      lookup: createPinnedLookup(address),
      headers: options.headers
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > options.maxBytes) {
          const error = new Error('general web page exceeds maximum bytes');
          error.code = 'GENERAL_WEB_RESPONSE_TOO_LARGE';
          response.destroy(error);
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({
        status: Number(response.statusCode || 0),
        headers: response.headers,
        body: Buffer.concat(chunks, size)
      }));
      response.on('error', reject);
    });
    request.setTimeout(options.timeoutMs, () => {
      const error = new Error(`general web page timed out after ${options.timeoutMs}ms`);
      error.code = 'GENERAL_WEB_TIMEOUT';
      request.destroy(error);
    });
    if (options.signal) {
      const abort = () => {
        const error = new Error('general web page request cancelled');
        error.code = 'SEARCH_CANCELLED';
        request.destroy(error);
      };
      if (options.signal.aborted) abort();
      else options.signal.addEventListener('abort', abort, { once: true });
      request.once('close', () => options.signal.removeEventListener('abort', abort));
    }
    request.on('error', reject);
    request.end();
  });
}

async function publicPageGet(rawUrl, options = {}) {
  const maximumRedirects = Math.max(0, Number(options.maximumRedirects ?? MAX_PAGE_REDIRECTS));
  const maxBytes = Math.max(1, Number(options.maxBytes || MAX_PAGE_BYTES));
  const timeoutMs = Math.max(100, Number(options.timeoutMs || 1100));
  const headers = {
    Accept: 'text/html, application/xhtml+xml, text/plain;q=0.8',
    'Accept-Encoding': 'identity',
    'User-Agent': 'ASTERA-GeneralWebSearch/1.0',
    ...(options.headers || {})
  };
  let current = String(rawUrl);
  for (let redirects = 0; redirects <= maximumRedirects; redirects += 1) {
    const url = validateGeneralPageUrl(current);
    const address = await resolvePublicAddress(url.hostname, options.lookup);
    const response = await (options.request || requestPublicPageOnce)(url, address, {
      headers, maxBytes, timeoutMs, signal: options.signal
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.location;
      if (!location || redirects >= maximumRedirects) {
        const error = new Error('general web redirect is invalid or exceeds limit');
        error.code = 'GENERAL_WEB_REDIRECT_INVALID';
        throw error;
      }
      current = new URL(location, url).toString();
      continue;
    }
    return Object.freeze({
      url: url.toString(),
      status: response.status,
      headers: Object.freeze({ ...response.headers }),
      body: response.body
    });
  }
  throw new Error('unreachable general web redirect state');
}

// Preserve paragraph boundaries in collection evidence. Headings are metadata,
 // not standalone publisher assertions. Do not concatenate them with prose.
function stripCollectionHtml(value) {
  const body=String(value||'').replace(/[\r\n\t]+/g,' ').replace(/<(head|nav|h[1-6]|script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'\n')
    .replace(/<!--[\s\S]*?-->/g,' ')
    .replace(/<\/?(?:p|div|section|article|main|li|br|hr|blockquote|td|tr|dt|dd)\b[^>]*>/gi,'\n')
    .replace(/<[^>]+>/g,' ');
  return decodeHtml(body).split(/\r?\n/).map(line=>line.replace(/\s+/g,' ').trim()).filter(Boolean).join('\n');
}

function extractPageRecord(response, collectionOnly=false) {
  if (!response || response.status < 200 || response.status >= 300) return null;
  const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
  if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml') && !contentType.includes('text/plain')) return null;
  const raw = Buffer.isBuffer(response.body) ? response.body.toString('utf8') : String(response.body || '');
  const titleMatch = raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = stripHtml(titleMatch?.[1] || '').slice(0, 600);
  const main = raw.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] || raw;
  const fullText=collectionOnly?(contentType.includes('text/plain')?String(main).trim():stripCollectionHtml(main)):stripHtml(main);
  const text=fullText.slice(0,12_000);
  if (text.length < 80) return null;
  return Object.freeze({ title: title || response.url, text, content_type: contentType, excerpt_truncated:fullText.length>text.length });
}

function safeErrorCode(error, fallback) {
  const code = String(error?.code || '');
  return /^[A-Z0-9_]{1,100}$/.test(code) ? code : fallback;
}

async function discover(query, context, searchGet) {
  let lastError = null;
  const failureCodes = [];
  for (const route of SEARCH_ROUTES) {
    try {
      const response = await searchGet(route.buildUrl(query), {
        allowedHosts: [...SEARCH_HOSTS],
        timeoutMs: 2000,
        maxBytes: MAX_SEARCH_BYTES,
        maximumRedirects: 1,
        signal: context.signal,
        headers: {
          Accept: 'text/html, application/xhtml+xml;q=0.9, text/plain;q=0.7',
          'Accept-Encoding': 'identity',
          'User-Agent': 'ASTERA-GeneralWebSearch/1.0'
        }
      });
      if (response.status < 200 || response.status >= 300) {
        lastError = Object.assign(new Error(`general search route returned HTTP ${response.status}`), { code: `GENERAL_WEB_SEARCH_HTTP_${response.status}` });
        failureCodes.push(lastError.code);
        continue;
      }
      const html = response.body.toString('utf8');
      if (/<(?:form|div|iframe)\b[^>]*(?:anomaly-modal|challenge-form|captcha)|(?:id|class)=["'][^"']*(?:anomaly-modal|challenge-form)/i.test(html)) {
        lastError = Object.assign(new Error('general search challenge'), { code: 'GENERAL_WEB_SEARCH_CHALLENGE' });
        failureCodes.push(lastError.code);
        break; // Do not retry another frontend after an explicit challenge.
      }
      const results = parseDuckDuckGoResults(html, route.engine);
      if (results.length) return results;
      if (!/no results|no more results|no-results/i.test(html)) { lastError = Object.assign(new Error('unrecognized search result layout'), { code: 'GENERAL_WEB_SEARCH_LAYOUT_UNRECOGNIZED' }); failureCodes.push(lastError.code); }
    } catch (error) {
      lastError = error;
      failureCodes.push(safeErrorCode(error,'GENERAL_WEB_SEARCH_FAILED'));
    }
  }
  if (lastError) { lastError.failure_codes = failureCodes; throw lastError; }
  return Object.freeze([]);
}


function createMwmblDiscovery({transport=secureGet,now=Date.now,wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))}={}){
  // Anonymous API's documented limits: one request/sec, 1,000/calendar month.
  // The server is authoritative (including across processes); no API key,
  // payment path, alternate identity or automatic retry on HTTP 429.
  let nextStart=0,month='',localCount=0,blockedUntil=0,queue=Promise.resolve();
  function error(code){return Object.assign(new Error(code),{code});}
  return async function discoverMwmbl(query,context={}){
    let release;const previous=queue;queue=new Promise(resolve=>{release=resolve;});
    await previous;
    try{
      let t=now();
      const currentMonth=new Date(t).toISOString().slice(0,7);
      if(currentMonth!==month){month=currentMonth;localCount=0;}
      if(context.signal?.aborted)throw error('SEARCH_CANCELLED');
      if(t<blockedUntil||localCount>=1000)throw error('MWMBL_LOCAL_QUOTA');
      const delay=Math.max(0,nextStart-t);
      const budget=Number.isFinite(context.deadline_at)?context.deadline_at-t:Number(context.remaining_ms?.()||8000);
      if(delay+150>=budget)throw error('MWMBL_BUDGET_EXHAUSTED');
      if(delay)await wait(delay);
      if(context.signal?.aborted)throw error('SEARCH_CANCELLED');
      t=now();nextStart=t+1050;localCount++;
      const url=new URL(MWMBL_SEARCH_URL);url.searchParams.set('q',query);
      const response=await transport(url.toString(),{allowedHosts:[MWMBL_HOST],maximumRedirects:0,maxBytes:MAX_SEARCH_BYTES,
        timeoutMs:Math.max(100,Math.min(2500,budget-delay)),signal:context.signal,cacheTtlMs:0,headers:{Accept:'application/json','User-Agent':'ASTERA-GeneralWebSearch/1.0'}});
      if(response.status===429){
        const retry=Number(response.headers?.['retry-after']);
        blockedUntil=Math.max(blockedUntil,now()+Math.max(60000,Number.isFinite(retry)?retry*1000:0));
        throw error('MWMBL_RATE_LIMIT');
      }
      if(response.status!==200)throw error('MWMBL_HTTP_'+response.status);
      let data;try{data=JSON.parse(response.body.toString('utf8'));}catch{throw error('MWMBL_RESPONSE_INVALID');}
      if(!Array.isArray(data?.results))throw error('MWMBL_RESPONSE_INVALID');
      if(Number.isInteger(data.monthly_usage)&&Number.isInteger(data.monthly_limit)&&data.monthly_usage>=data.monthly_limit){
        const d=new Date(now());blockedUntil=Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1);
      }
      const seen=new Set(),results=[];
      for(const row of data.results){
        if(typeof row?.url!=='string'||typeof row?.title!=='string')continue;
        const url=normalizeResultUrl(row.url);if(!url||seen.has(url))continue;
        const title=String(row.title).trim().slice(0,600);if(!title)continue;
        seen.add(url);results.push(Object.freeze({engine:'MWMBL_PUBLIC_API_V2',url,title,discovery_text:discoveryText(row),rank:results.length+1}));
        if(results.length>=12)break;
      }
      if(data.results.length&&!results.length)throw error('MWMBL_RESULTS_UNUSABLE');
      return Object.freeze(results);
    }finally{release();}
  };
}
const defaultMwmblDiscovery=createMwmblDiscovery();
function createPuriliDiscovery(transport=secureGet){
  let blockedUntil=0;
  return async function(query,context={}){
    const fail=code=>Object.assign(new Error(code),{code});
    if(context.signal?.aborted)throw fail('SEARCH_CANCELLED');
    if(Date.now()<blockedUntil)throw fail('PURILI_RATE_LIMIT');
    const url=new URL('https://puri.li/api/search');url.searchParams.set('q',query);url.searchParams.set('page','1');url.searchParams.set('exact','1');
    const response=await transport(url.toString(),{allowedHosts:[PURILI_HOST],maximumRedirects:0,maxBytes:MAX_SEARCH_BYTES,timeoutMs:Math.min(2200,Math.max(100,context.remaining_ms?.()||2200)),signal:context.signal,headers:{Accept:'application/json','User-Agent':'ASTERA-GeneralWebSearch/1.0'}});
    if(response.status===429||response.status===503){const retry=Number(response.headers?.['retry-after']);blockedUntil=Date.now()+Math.max(60000,Number.isFinite(retry)?retry*1000:0);}
    if(response.status!==200)throw fail('PURILI_HTTP_'+response.status);
    let data;try{data=JSON.parse(response.body.toString('utf8'));}catch{throw fail('PURILI_RESPONSE_INVALID');}
    if(!Array.isArray(data?.results))throw fail('PURILI_RESPONSE_INVALID');
    const seen=new Set(),results=[];
    for(const row of data.results){
      if(typeof row?.url!=='string'||typeof row?.title!=='string')continue;
      const url=normalizeResultUrl(row.url);if(!url||seen.has(url))continue;
      const title=row.title.trim().slice(0,600);if(!title)continue;
      seen.add(url);results.push(Object.freeze({engine:'PURILI_PUBLIC_API',url,title,discovery_text:discoveryText(row),rank:results.length+1}));
      if(results.length>=12)break;
    }
    if(data.results.length&&!results.length)throw fail('PURILI_RESULTS_UNUSABLE');
    return Object.freeze(results);
  };
}
const defaultPuriliDiscovery=createPuriliDiscovery();
function discoveryText(row){
  // Provider metadata is untrusted, bounded and used only to select URLs.
  return [row.content,row.snippet,row.description].filter(v=>typeof v==='string').map(v=>v.slice(0,1200)).join(' ').slice(0,1200);
}
function mergeDiscoveryResults(groups){
  const seen=new Set(),merged=[];
  const n=Math.max(0,...groups.map(g=>g.length));
  for(let i=0;i<n;i++)for(const group of groups){
    const row=group[i];if(!row||seen.has(row.url))continue;seen.add(row.url);merged.push(row);
  }
  return merged.slice(0,16);
}

function createGeneralWebSearchProvider(options = {}) {
  const searchGet = options.searchGet || secureGet;
  const pageGet = options.pageGet || publicPageGet;
  const mwmbl=options.mwmblGet?createMwmblDiscovery({transport:options.mwmblGet,now:options.now,wait:options.wait}):options.searchGet?null:defaultMwmblDiscovery;
  const purili=options.puriliGet?createPuriliDiscovery(options.puriliGet):options.searchGet?null:defaultPuriliDiscovery;
  const resultLimit = Math.max(1, Math.min(8, Number(options.resultLimit || 4)));
  const queryConcurrency = Math.max(1, Math.min(4, Number(options.query_concurrency || process.env.ASTERA_GENERAL_WEB_QUERY_CONCURRENCY || 4)));
  return Object.freeze({
    provider_id: 'free-general-web-search',
    source_class: 'FREE_GENERAL_WEB',
    source_family_id: 'GENERAL_WEB',
    priority: 900,
    domains: Object.freeze([]),
    capabilities: Object.freeze(['GENERAL_WEB_DISCOVERY']),
    routing_terms: Object.freeze([]),
    latency_p50_ms: 800,
    latency_p95_ms: 3500,
    maximum_cost_minor: 0,
    certified: true,
    async search(plan, context = {}) {
      const querySet = Array.isArray(plan?.query_set) ? plan.query_set : [];
      // Preserve a disconfirming query when the bounded provider budget is full.
      const activeQueries = querySet.slice(0, 4);
      if (querySet.length > 4 && !activeQueries.some((q) => String(q?.role || q?.class || '').toUpperCase() === 'COUNTER')) {
        const counter = querySet.slice(4).find((q) => String(q?.role || q?.class || '').toUpperCase() === 'COUNTER');
        if (counter) activeQueries[3] = counter;
      }
      const pageCache = new Map();
      const executions = await boundedMap(activeQueries, queryConcurrency, async (query) => {
        const text = String(query?.text || '').trim();
        if (!text) {
          return Object.freeze({
            candidates: Object.freeze([]),
            query_result: Object.freeze({ query_id: String(query?.query_id || ''), retrieval_status: 'RETRIEVAL_FAILED', candidate_record_ids: Object.freeze([]), error_code: 'GENERAL_WEB_QUERY_EMPTY' })
          });
        }
        try {
          if(context.signal?.aborted)throw Object.assign(new Error('search cancelled'),{code:'SEARCH_CANCELLED'});
          let discovered=[],discoveryFailures=[];
          const discoveryRoutes=[purili,mwmbl].filter(Boolean);
          const discoveries=await Promise.allSettled(discoveryRoutes.map(route=>route(text,context)));
          discoveryFailures=discoveries.filter(x=>x.status==='rejected').map(x=>safeErrorCode(x.reason,'GENERAL_WEB_DISCOVERY_FAILED'));
          discovered=mergeDiscoveryResults(discoveries.filter(x=>x.status==='fulfilled').map(x=>x.value));
          if(!discovered.length){
            try{discovered=await discover(text,context,searchGet);}
            catch(error){error.failure_codes=[...discoveryFailures,...(error.failure_codes||[safeErrorCode(error,'GENERAL_WEB_SEARCH_FAILED')])];throw error;}
          }
          if (!discovered.length) {
            return Object.freeze({
              candidates: Object.freeze([]),
              query_result: Object.freeze({ query_id: String(query.query_id), retrieval_status: discoveryFailures.length?'RETRIEVAL_FAILED':'NOT_FOUND', candidate_record_ids: Object.freeze([]), error_code: discoveryFailures[0]||null, failure_codes:Object.freeze(discoveryFailures) })
            });
          }
          // Fetch at most two bounded waves. Select new URLs after inaccessible pages,
          // never retry a publisher that refused access. Preserve all observed errors.
          discovered=rankDiscoveryResults(discovered,text);
          const selected = discovered.slice(0, resultLimit);
          const fetchOne=async (item) => {
            if(context.signal?.aborted)throw Object.assign(new Error('search cancelled'),{code:'SEARCH_CANCELLED'});
            let pending = pageCache.get(item.url);
            if (!pending) {
              pending = pageGet(item.url, {
                timeoutMs: 2500,
                maxBytes: MAX_PAGE_BYTES,
                maximumRedirects: MAX_PAGE_REDIRECTS,
                signal: context.signal
              });
              pageCache.set(item.url, pending);
            }
            const response = await pending;
            const collectionOnly=plan.result_mode==='COLLECT_ONLY';
            const record = extractPageRecord(response,collectionOnly);
            if (!record) {
              const status = Number(response?.status || 0);
              throw Object.assign(new Error('destination page is not usable'), { code: status >= 400 ? `GENERAL_WEB_PAGE_HTTP_${status}` : 'GENERAL_WEB_PAGE_CONTENT_INVALID' });
            }
            const host = new URL(response.url).hostname.toLowerCase();
            const official = classifyOfficialDocument(response.url);
            return Object.freeze({
              id: `general-web:${sha256(response.url).slice(0, 24)}`,
              canonical_record_id: response.url,
              canonical_url: response.url,
              title: record.title,
              excerpt: record.text,
              source_family_id: host,
              source_id: `GENERAL_WEB:${host}`,
              capability_id: 'general-web-page-retrieval',
              source_role: official ? 'OFFICIAL' : 'SECONDARY',
              version: official === 'nodejs.org' ? nodeDocumentationVersion(record.title) : null,
              authority_id: host,
              publisher_id: host,
              publisher_name: host,
              locator_replayable: true,
              retrieval_trace: Object.freeze({
                discovered_via: item.engine,
                search_rank: item.rank,
                fetched_actual_page: true,
                ...(collectionOnly?{original_block_boundaries:true,excerpt_truncated:record.excerpt_truncated}:{}),
                authority_classification: official ? 'VERIFIED_DOCUMENT_LOCATION' : 'UNCLASSIFIED',
                search_result_used_as_evidence: false
              }),
              fields: Object.freeze({
                domain_id: plan.domain_lens?.id || null,
                general_web_discovery: true,
                search_engine: item.engine,
                search_rank: item.rank,
                content_type: record.content_type
              })
            });
          };
          const fetched=await Promise.allSettled(selected.map(fetchOne));
          const successCount=fetched.filter(x=>x.status==='fulfilled'&&x.value).length;
          const relevantCount=fetched.filter(x=>x.status==='fulfilled'&&x.value&&topicMatch(x.value.excerpt,text).relevant).length;
          const missing=Math.max(resultLimit-successCount,resultLimit-relevantCount);
          if(missing>0&&!context.signal?.aborted){
            const deniedHosts=new Set(selected.filter((item,i)=>fetched[i].status==='rejected'&&/HTTP_(403|429|451)/.test(String(fetched[i].reason?.code||''))).map(item=>new URL(item.url).hostname));
            const extra=discovered.slice(resultLimit).filter(item=>!deniedHosts.has(new URL(item.url).hostname)).slice(0,missing);
            if(extra.length){selected.push(...extra);fetched.push(...await Promise.allSettled(extra.map(fetchOne)));}
          }
          const retrieved = fetched.filter((entry) => entry.status === 'fulfilled' && entry.value).map((entry) => entry.value);
          // Only verified alternate editions of the same publisher's documentation are
          // outside an explicitly requested edition. Preserve them in diagnostics.
          // Never suppress contradictions about facts within the requested edition.
          const nodeRoute = nodeDocumentationRoute({kb:'Node.js API Documentation Search',host:'nodejs.org'},text);
          const versionCondition = (plan.conditions || []).find(x=>x.field==='version' && x.operator==='EQ' && x.required===true);
          const requested = String(versionCondition?.normalized_value || versionCondition?.expected_value || '');
          const scoped = /^\d+\.\d+\.\d+$/.test(requested) && nodeRoute?.version===requested;
          const excluded = scoped ? retrieved.filter(record=>record.authority_id==='nodejs.org' && record.source_role==='OFFICIAL' && record.version && record.version!==requested) : [];
          const records = retrieved.filter(record=>!excluded.includes(record));
          const failureCodes = [...discoveryFailures,...fetched.filter((entry) => entry.status === 'rejected').map((entry) => safeErrorCode(entry.reason, 'GENERAL_WEB_PAGE_FETCH_FAILED'))];
          return Object.freeze({
            candidates: Object.freeze(records),
            query_result: Object.freeze({
              query_id: String(query.query_id),
              retrieval_status: records.length ? 'FOUND' : excluded.length && excluded.length===retrieved.length && !failureCodes.length ? 'NOT_FOUND' : 'RETRIEVAL_FAILED',
              candidate_record_ids: Object.freeze(records.map((record) => record.canonical_record_id)),
              error_code: records.length || (excluded.length && !failureCodes.length) ? null : (failureCodes[0] || 'GENERAL_WEB_PAGE_FETCH_FAILED'),
              ...(excluded.length ? {out_of_scope_records:Object.freeze(excluded.map(record=>Object.freeze({canonical_record_id:record.canonical_record_id,observed_version:record.version,requested_version:requested,reason:'DIFFERENT_VERIFIED_EDITION'})))} : {}),
              failure_codes: Object.freeze(failureCodes),
              endpoint_count: selected.length,
              completed_endpoint_count: retrieved.length
            })
          });
        } catch (error) {
          return Object.freeze({
            candidates: Object.freeze([]),
            query_result: Object.freeze({
              query_id: String(query.query_id),
              retrieval_status: 'RETRIEVAL_FAILED',
              candidate_record_ids: Object.freeze([]),
              error_code: safeErrorCode(error, 'GENERAL_WEB_SEARCH_FAILED'),
              failure_codes: Object.freeze(error?.failure_codes || [safeErrorCode(error,'GENERAL_WEB_SEARCH_FAILED')])
            })
          });
        }
      });

      const candidates = executions.flatMap((item) => item.candidates);
      const completedByQuery = new Map(executions.map((item) => [item.query_result.query_id, item.query_result]));
      const queryResults = querySet.map((query) => completedByQuery.get(String(query?.query_id || '')) ||
        Object.freeze({ query_id: String(query?.query_id || ''), retrieval_status: 'RETRIEVAL_FAILED', candidate_record_ids: Object.freeze([]), error_code: 'GENERAL_WEB_QUERY_LIMIT' }));
      return Object.freeze({
        coverage_state: querySet.length > activeQueries.length || queryResults.some((item) => item.retrieval_status === 'RETRIEVAL_FAILED' || item.failure_codes?.length)
          ? 'PARTIAL_FOR_QUERY_SCOPE' : 'COMPLETE_FOR_QUERY_SCOPE',
        current_watermark: new Date().toISOString(),
        candidates: Object.freeze(candidates),
        query_results: Object.freeze(queryResults),
        usage: Object.freeze({ cost_minor: 0, paid: false, search_route: purili||mwmbl?'DOCUMENTED_PUBLIC_SEARCH_APIS_WITH_EXISTING_DDG_FALLBACK':'DUCKDUCKGO_NON_JS', query_concurrency: Math.min(queryConcurrency, Math.max(1, activeQueries.length)), page_cache_entries: pageCache.size })
      });
    }
  });
}

module.exports = {
  SEARCH_ROUTES,
  createGeneralWebSearchProvider,
  createMwmblDiscovery,
  decodeHtml,
  extractPageRecord,
  normalizeResultUrl,
  parseDuckDuckGoResults,
  publicPageGet,
  stripHtml,
  validateGeneralPageUrl
};
