'use strict';

// Classify only known publisher-owned documentation locations, not arbitrary
// websites, search snippets or caller-provided labels.
function classifyOfficialDocument(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase(), p = url.pathname;
  if (host === 'nodejs.org' && /^(?:\/api\/|\/docs\/(?:latest(?:-v\d+\.x)?|v\d+\.\d+\.\d+)\/api\/|\/(?:dist|download\/release)\/(?:latest(?:-[\w.]+)?|v\d+\.\d+\.\d+)\/docs\/api\/)[a-z0-9_-]+\.html$/i.test(p)) return host;
  if (host === 'docs.python.org' && /^\/(?:\d+(?:\.\d+){0,2}|dev)\/(?:library|reference|tutorial|howto|c-api|using|whatsnew)\/[^/].*\.html$/i.test(p)) return host;
  if (host === 'docs.docker.com' && /^\/(?:engine|reference|compose|build|desktop|manuals)\/[^/]+/i.test(p) && !/(?:^|\/)search(?:\/|$)/i.test(p)) return host;
  if (host === 'docs.github.com' && /^\/(?:[a-z]{2}(?:-[a-z]{2})?)\/(?:actions|rest|graphql|repositories|pull-requests|git|issues|code-security|apps|packages|webhooks|copilot)\/[^/]+/i.test(p)) return host;
  return null;
}

function nodeDocumentationVersion(title) {
  return String(title || '').match(/\bNode\.js\s+v(\d+\.\d+\.\d+)\s+Documentation\b/i)?.[1] || null;
}

function nodeDocumentationRoute(target, query) {
  if (target?.kb !== 'Node.js API Documentation Search' || target.host !== 'nodejs.org') return null;
  const text = String(query || '');
  if (!/\b(?:node\.js|nodejs|node:[a-z_][a-z0-9_]*|node\s+v?\d+)\b/i.test(text)) return null;
  // Explicit built-in module names use documented API chapters; arbitrary
  // user-supplied strings never become destination paths.
  const chapters=new Set('assert async_hooks buffer child_process cluster console crypto dgram diagnostics_channel dns domain events fs http http2 https module net os path perf_hooks process punycode querystring readline repl sqlite stream string_decoder test timers tls trace_events tty url util v8 vm wasi worker_threads zlib'.split(' '));
  const explicit=[...new Set([...text.matchAll(/\bnode:([a-z_][a-z0-9_]*(?:\/[a-z_]+)?)/gi)].map(m=>m[1].toLowerCase().split('/')[0]))];
  if(/\b(?:test runner|test-runner)\b|--test\b|テストランナー/i.test(text)&&!explicit.includes('test'))explicit.push('test');
  if(explicit.length>1||explicit.some(x=>!chapters.has(x)))return null;
  const topic=explicit[0];
  if(!topic)return null;
  const versions = [...new Set([...text.matchAll(/(?:\bnode(?:\.js|js)?\s*(?:version\s*)?v?|\bv)(\d{1,3}(?:\.\d+){0,2})(?:\.x)?\b/gi)].map(m => m[1]))];
  if (versions.length > 1 || (versions[0] && versions[0].split('.').length === 2)) return Object.freeze({ error_code: 'OFFICIAL_DOCUMENT_VERSION_AMBIGUOUS' });
  const version = versions[0] || null;
  const prefix = !version ? 'https://nodejs.org/api/' : version.includes('.')
    ? 'https://nodejs.org/download/release/v' + version + '/docs/api/'
    : 'https://nodejs.org/download/release/latest-v' + version + '.x/docs/api/';
  return Object.freeze({ url: prefix + topic + '.html', version, topic });
}

function matchesNodeDocumentationVersion(requested, observed) {
  if (!observed) return false;
  return !requested || (requested.includes('.') ? requested === observed : observed.split('.')[0] === requested);
}
module.exports = { classifyOfficialDocument, nodeDocumentationVersion, nodeDocumentationRoute, matchesNodeDocumentationVersion };
