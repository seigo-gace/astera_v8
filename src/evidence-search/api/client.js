'use strict';

const {
  createInternalHeaders,
  loadInternalServiceSecret
} = require('./internal-auth');

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

class EvidenceSearchClient {
  constructor(options = {}) {
    this.baseUrl = String(
      options.baseUrl
      || process.env.ASTERA_EVIDENCE_URL
      || `http://${process.env.ASTERA_EVIDENCE_HOST || '127.0.0.1'}:${process.env.ASTERA_EVIDENCE_PORT || 7376}`
    ).replace(/\/+$/, '');
    this.timeoutMs = positiveInteger(
      options.timeoutMs || process.env.ASTERA_EVIDENCE_CLIENT_TIMEOUT_MS,
      8500
    );
    this.secret = loadInternalServiceSecret({
      secret: options.internalSecret,
      secretFile: options.internalSecretFile
    });
    this.fetch = options.fetch || globalThis.fetch;
    if (typeof this.fetch !== 'function') {
      throw new Error('EvidenceSearchClient requires fetch');
    }
  }

  async search(payload, context = {}) {
    const body = JSON.stringify(payload);
    const controller = new AbortController();
    const externalSignal = context.signal || null;
    let timedOut = false;
    let externallyCancelled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const onExternalAbort = () => {
      externallyCancelled = true;
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) onExternalAbort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      const headers = createInternalHeaders({
        body,
        secret: this.secret,
        service: 'astera-main',
        callerId: context.callerId,
        requestId: context.requestId,
        ttlMs: Math.min(this.timeoutMs + 5000, 60_000)
      });
      const response = await this.fetch(
        `${this.baseUrl}/internal/v1/evidence/search`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...headers
          },
          body,
          signal: controller.signal
        }
      );
      const text = await response.text();
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        const error = new Error('evidence search API returned invalid JSON');
        error.code = 'EVIDENCE_API_INVALID_RESPONSE';
        error.status = 502;
        throw error;
      }
      if (!response.ok) {
        const error = new Error(parsed.error || 'evidence search API request failed');
        error.code = parsed.code || 'EVIDENCE_API_REQUEST_FAILED';
        error.status = response.status;
        error.details = parsed;
        throw error;
      }
      return parsed;
    } catch (error) {
      if (error?.name === 'AbortError') {
        if (externallyCancelled || externalSignal?.aborted) {
          const cancelled = new Error('evidence search API cancelled by caller');
          cancelled.code = 'EVIDENCE_API_CANCELLED';
          cancelled.status = 499;
          throw cancelled;
        }
        if (timedOut) {
          const timeout = new Error('evidence search API timed out');
          timeout.code = 'EVIDENCE_API_TIMEOUT';
          timeout.status = 504;
          throw timeout;
        }
      }
      throw error;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  // Explicit caller-owned collection; the existing search() adoption contract is unchanged.
  async collect(payload, context = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        (payload.result_mode !== undefined && payload.result_mode !== 'COLLECT_ONLY')) {
      throw Object.assign(new Error('collection request mode is invalid'), { code: 'EVIDENCE_COLLECTION_REQUEST_INVALID' });
    }
    const result = await this.search({ ...payload, result_mode: 'COLLECT_ONLY' }, context);
    const collection = result?.collection, assessment = collection?.assessment;
    const candidates = Array.isArray(collection?.candidates) ? collection.candidates : [];
    const ids = new Set(candidates.map(c => c?.candidate_id));
    const accepted = assessment?.accepted_candidate_ids;
    const decisions = assessment?.candidate_decisions;
    const invalid = result?.schema_version !== 'astera.evidence-search.result.v1' ||
      result?.status !== 'COLLECTION_COMPLETE' || result?.result_mode !== 'COLLECT_ONLY' ||
      result?.ai_used !== false || result?.payment_executed !== false ||
      !Array.isArray(result?.evidence) || result.evidence.length !== 0 ||
      collection?.decision_authority !== 'CALLER_AI' || collection?.adoption_status !== 'ASSESSED' ||
      !['COLLECTED','PARTIAL','NOT_FOUND','RETRIEVAL_FAILED'].includes(collection?.status) ||
      !Array.isArray(collection?.candidates) || collection.candidate_count !== candidates.length ||
      ids.size !== candidates.length || [...ids].some(id => typeof id !== 'string' || !id) ||
      (['COLLECTED','PARTIAL'].includes(collection.status) !== (candidates.length > 0)) ||
      assessment?.decision_authority !== 'CALLER_AI' || assessment?.semantic_truth_confirmed !== false ||
      !Array.isArray(accepted) || new Set(accepted).size !== accepted.length ||
      accepted.some(id => !ids.has(id)) || !Array.isArray(decisions) ||
      decisions.length !== candidates.length || new Set(decisions.map(d => d?.candidate_id)).size !== ids.size ||
      decisions.some(d => !ids.has(d?.candidate_id) ||
        d.status !== (accepted.includes(d.candidate_id) ? 'ACCEPTED_AS_SOURCE' : 'REFERENCE_ONLY'));
    if (invalid) throw Object.assign(new Error('collection response violates caller decision contract'), {
      code: 'EVIDENCE_COLLECTION_RESPONSE_INVALID', status: 502
    });
    // Preserve all original material and diagnostics, including unsuccessful searches.
    return result;
  }

  async health() {
    const response = await this.fetch(`${this.baseUrl}/healthz`, {
      method: 'GET',
      signal: AbortSignal.timeout(Math.min(this.timeoutMs, 3000))
    });
    if (!response.ok) return null;
    return response.json();
  }
}

module.exports = EvidenceSearchClient;
