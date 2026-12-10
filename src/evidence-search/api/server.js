'use strict';

const http = require('node:http');
const Logger = require('../../logger');
const { parseJsonStrict, maskSecrets } = require('../../safe-json');
const createEvidenceSearchModule = require('..');
const { leaseDurationForDeadline } = require('../recovery/job-manager');
const {
  ReplayNonceGuard,
  loadInternalServiceSecret,
  sha256,
  verifyInternalRequest
} = require('./internal-auth');

const MAX_REQUEST_BYTES = 256 * 1024;
const NON_MUTATING_RECOVERY_CONFLICTS = new Set([
  'EVIDENCE_RECOVERY_REQUEST_MISMATCH',
  'EVIDENCE_RECOVERY_PLAN_MISMATCH'
]);

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function statusForError(error) {
  const code = String(error?.code || '');
  if (code === 'SEARCH_CANCELLED') return 499;
  if (code === 'INTERNAL_AUTH_REQUIRED' || code === 'INTERNAL_SIGNATURE_INVALID') return 401;
  if (
    code === 'INTERNAL_SERVICE_FORBIDDEN'
    || code === 'INTERNAL_REPLAY_DETECTED'
    || code === 'INTERNAL_REQUEST_EXPIRED'
    || code === 'INTERNAL_BODY_HASH_MISMATCH'
  ) return 403;
  if (
    code === 'EVIDENCE_JOB_LEASE_CONFLICT'
    || code === 'EVIDENCE_JOB_CAS_CONFLICT'
    || code === 'EVIDENCE_RECOVERY_REQUEST_MISMATCH'
    || code === 'EVIDENCE_RECOVERY_PLAN_MISMATCH'
  ) return 409;
  if (
    code.startsWith('INVALID_')
    || code === 'NO_CORE_CONDITION'
    || code === 'PAID_SEARCH_DISABLED'
    || code === 'UNSUPPORTED_MODULE_SCHEMA'
    || code === 'UNSUPPORTED_MODULE_OPERATION'
  ) return 400;
  if (code === 'PROVIDER_TIMEOUT' || code === 'SEARCH_DEADLINE_EXCEEDED') return 504;
  const requested = Number(error?.status);
  return requested >= 400 && requested <= 599 ? requested : 500;
}

function cancellationForRequest(req, res) {
  const controller = new AbortController();
  const abortIfResponseIncomplete = () => {
    if (!res.writableFinished) controller.abort();
  };
  req.once('aborted', abortIfResponseIncomplete);
  res.once('close', abortIfResponseIncomplete);
  return {
    signal: controller.signal,
    cleanup() {
      req.removeListener('aborted', abortIfResponseIncomplete);
      res.removeListener('close', abortIfResponseIncomplete);
    }
  };
}

class EvidenceSearchApiServer {
  constructor(options = {}) {
    this.port = options.port === 0
      ? 0
      : positiveInteger(options.port || process.env.ASTERA_EVIDENCE_PORT, 7376);
    this.host = options.host || process.env.ASTERA_EVIDENCE_HOST || '127.0.0.1';
    this.logger = options.logger || new Logger();
    this.secret = loadInternalServiceSecret({
      secret: options.internalSecret,
      secretFile: options.internalSecretFile
    });
    this.nonceGuard = options.nonceGuard || new ReplayNonceGuard();
    this.module = options.module || createEvidenceSearchModule(options.moduleOptions || {});
    this.jobManager = options.jobManager || null;
    this.closeJobManagerOnStop = options.closeJobManagerOnStop !== false;

    this.server = http.createServer((req, res) => {
      const startedAt = Date.now();
      res.once('finish', () => {
        if (req.method === 'GET' && req.url === '/healthz' && res.statusCode < 400) return;
        this.logger.write({
          callerId: req.verifiedCallerId || 'internal-unverified',
          type: 'evidence_search_api_access',
          severity: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
          text: `${req.method} ${String(req.url || '').split('?')[0]} ${res.statusCode}`,
          payload: {
            request_id: req.verifiedRequestId || null,
            job_id: req.evidenceJobId || null,
            status: res.statusCode,
            duration_ms: Date.now() - startedAt
          }
        });
      });
      void this._handle(req, res);
    });

    this.server.headersTimeout = positiveInteger(process.env.ASTERA_HEADERS_TIMEOUT_MS, 10_000);
    this.server.requestTimeout = positiveInteger(process.env.ASTERA_REQUEST_TIMEOUT_MS, 10_000);
    this.server.keepAliveTimeout = positiveInteger(process.env.ASTERA_KEEPALIVE_TIMEOUT_MS, 5_000);
    this.server.maxRequestsPerSocket = positiveInteger(process.env.ASTERA_MAX_REQUESTS_PER_SOCKET, 1000);
  }

  start() {
    this.server.listen(this.port, this.host, () => {
      const address = this.server.address();
      const port = typeof address === 'object' && address ? address.port : this.port;
      this.logger.write({
        type: 'evidence_search_api_started',
        text: `Astera evidence search API listening at http://${this.host}:${port}`,
        payload: {
          host: this.host,
          port,
          durable_recovery: Boolean(this.jobManager)
        }
      });
    });
    return this.server;
  }

  async stop() {
    if (this.server.listening) {
      await new Promise((resolve) => this.server.close(resolve));
    }
    if (this.jobManager && this.closeJobManagerOnStop) {
      this.jobManager.close();
    }
    this.logger.write({
      type: 'evidence_search_api_stopped',
      text: 'Astera evidence search API stopped'
    });
    await this.logger.flush?.();
  }

  _headers(extra = {}) {
    return {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
      ...extra
    };
  }

  _json(res, status, payload) {
    res.writeHead(status, this._headers());
    res.end(JSON.stringify(maskSecrets(payload), null, 2));
  }

  async _readRawBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_REQUEST_BYTES) {
        const error = new Error('Payload too large');
        error.status = 413;
        throw error;
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks, total);
  }

  _terminalReplay(job) {
    const latest = this.jobManager.readLatestValidCheckpoint(job.job_id);
    const value = latest.checkpoint?.value;
    const expectedStage = job.state === 'COLLECTION_COMPLETE'
      ? 'COLLECTION_COMPLETE'
      : job.state === 'FINAL_VALID' ? 'FINAL_VALID'
      : job.state === 'REJECTED'
        ? 'REJECTED'
        : null;
    const terminalIdentityValid = Boolean(
      expectedStage
      && latest.artifact?.stage === expectedStage
      && (value?.status === expectedStage || (expectedStage==='REJECTED' && typeof value?.status==='string' && value.status.startsWith('REJECTED_')))
    );
    const terminalPayloadValid = Boolean(
      Array.isArray(value?.evidence)
      && value?.quality
      && typeof value.quality === 'object'
      && !Array.isArray(value.quality)
      && typeof value.query_plan_hash === 'string'
      && value.query_plan_hash.trim()
      && typeof value.effective_as_of === 'string'
      && value.effective_as_of.trim()
      && (expectedStage!=='COLLECTION_COMPLETE'||(value.result_mode==='COLLECT_ONLY'&&value.evidence.length===0&&Array.isArray(value.collection?.candidates)&&value.collection.candidate_count===value.collection.candidates.length&&value.collection.decision_authority==='CALLER_AI'&&value.collection.adoption_status==='ASSESSED'&&Array.isArray(value.collection.assessment?.accepted_candidate_ids)&&value.collection.assessment.accepted_candidate_ids.every(id=>value.collection.candidates.some(c=>c.candidate_id===id))))
    );
    if (!terminalIdentityValid || !terminalPayloadValid) {
      const error = new Error('completed evidence job has no valid terminal checkpoint');
      error.code = 'RECOVERY_ARTIFACT_INVALID';
      throw error;
    }
    return Object.freeze({
      ...value,
      job_id: job.job_id,
      idempotent_replay: true
    });
  }

  _errorTerminalReplay(job, requestId) {
    const latest = this.jobManager.readLatestValidCheckpoint(job.job_id);
    const value = latest.checkpoint?.value;
    const storedCode = typeof value?.error_code === 'string'
      ? value.error_code.trim()
      : '';
    const message = typeof value?.message === 'string'
      ? value.message
      : '';
    if (latest.artifact?.stage !== 'ERROR' || !storedCode || !message) {
      const error = new Error('failed evidence job has no valid ERROR checkpoint');
      error.code = 'RECOVERY_ARTIFACT_INVALID';
      throw error;
    }
    const code = storedCode === 'EVIDENCE_SEARCH_ERROR'
      ? 'INTERNAL_ERROR'
      : storedCode;
    const persistedStatus = Number(value.status);
    const status = persistedStatus >= 400 && persistedStatus <= 599
      ? persistedStatus
      : statusForError({ code });
    return Object.freeze({
      error: status >= 500 ? 'internal_error' : message,
      code,
      status,
      requestId,
      jobId: job.job_id,
      idempotent_replay: true
    });
  }

  async _handle(req, res) {
    let activeJob = null;
    let requestCancellation = null;
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (req.method === 'GET' && url.pathname === '/healthz') {
        const health = await this.module.execute({
          schema_version: 'astera.evidence-search.module-request.v1',
          operation: 'HEALTH'
        });
        const providerRecords = Array.isArray(health.result?.providers) ? health.result.providers : [];
        const activeProviderCount = providerRecords.filter((item) => item.certified === true && item.active_search_eligible === true).length;
        const searchAvailable = activeProviderCount > 0;
        return this._json(res, searchAvailable ? 200 : 503, {
          ok: searchAvailable,
          status: searchAvailable ? 'READY' : 'UNAVAILABLE_NO_ACTIVE_PROVIDER',
          service: 'astera-evidence-search-api',
          active_search_mode: 'FREE_ONLY',
          active_provider_count: activeProviderCount,
          durable_recovery: Boolean(this.jobManager),
          module: health.result,
          time: new Date().toISOString()
        });
      }

      if (req.method !== 'POST' || url.pathname !== '/internal/v1/evidence/search') {
        return this._json(res, 404, { error: 'not_found' });
      }

      requestCancellation = cancellationForRequest(req, res);

      const rawBody = await this._readRawBody(req);
      const identity = verifyInternalRequest({
        headers: req.headers,
        body: rawBody,
        secret: this.secret,
        nonceGuard: this.nonceGuard,
        expectedService: 'astera-main'
      });
      req.verifiedCallerId = identity.caller_id;
      req.verifiedRequestId = identity.request_id;

      const payload = parseJsonStrict(rawBody);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        const error = new Error('JSON body must be an object');
        error.code = 'INVALID_SEARCH_REQUEST';
        throw error;
      }
      if (payload.paid_search?.enabled === true) {
        const error = new Error('paid search is disabled; free providers only');
        error.code = 'PAID_SEARCH_DISABLED';
        throw error;
      }

      let lifecycle;
      let recovery = null;
      const executionTime = new Date().toISOString();
      if (this.jobManager) {
        const started = this.jobManager.begin({
          callerId: identity.caller_id,
          requestId: identity.request_id,
          idempotencyKey: payload.idempotency_key || identity.request_id,
          leaseDurationMs: leaseDurationForDeadline(payload.deadline_ms)
        });
        activeJob = started.job;
        req.evidenceJobId = activeJob.job_id;

        if (started.reusedTerminal) {
          if(activeJob.state==='COLLECTION_COMPLETE'||payload.result_mode==='COLLECT_ONLY'){
            const authArtifact=this.jobManager.store.listArtifacts(activeJob.job_id).find(a=>a.stage==='AUTHENTICATED');
            const authenticated=authArtifact?this.jobManager.spool.read(authArtifact).value:null;
            if(authenticated?.body_sha256!==sha256(rawBody))throw Object.assign(new Error('collection replay request mismatch'),{code:'EVIDENCE_RECOVERY_REQUEST_MISMATCH'});
          }
          if (activeJob.state === 'ERROR') {
            const replay = this._errorTerminalReplay(activeJob, identity.request_id);
            return this._json(res, replay.status, replay);
          }
          return this._json(res, 200, this._terminalReplay(activeJob));
        }

        if (started.reusedNonterminal && activeJob.state !== 'RECEIVED') {
          recovery = this.jobManager.readRecoverySnapshot(activeJob.job_id);
          const authenticated = recovery.stages.AUTHENTICATED;
          if (
            typeof authenticated?.body_sha256 !== 'string'
            || !/^[a-f0-9]{64}$/i.test(authenticated.body_sha256)
            || typeof (activeJob.effective_as_of || authenticated.execution_time) !== 'string'
          ) {
            const error = new Error('recovery AUTHENTICATED checkpoint is incomplete');
            error.code = 'RECOVERY_ARTIFACT_INVALID';
            throw error;
          }
          if (authenticated.body_sha256 !== sha256(rawBody)) {
            const error = new Error('recovery request does not match the authenticated request');
            error.code = 'EVIDENCE_RECOVERY_REQUEST_MISMATCH';
            throw error;
          }
        } else {
          activeJob = this.jobManager.checkpoint(
            activeJob,
            'AUTHENTICATED',
            {
              request_id: identity.request_id,
              caller_id: identity.caller_id,
              body_sha256: sha256(rawBody),
              execution_time: executionTime,
              domain_lens: payload.domain_lens || null,
              free_projection: payload.search?.free_projection !== false,
              free_current: payload.search?.free_current !== false
            },
            { effective_as_of: payload.as_of || executionTime }
          );
        }
        lifecycle = this.jobManager.lifecycle(activeJob);
      }

      const recoveryExecutionTime = recovery
        ? recovery.stages.AUTHENTICATED.execution_time || activeJob.effective_as_of
        : executionTime;
      const executionRequestId = recovery ? activeJob.request_id : identity.request_id;

      const response = await this.module.execute({
        schema_version: 'astera.evidence-search.module-request.v1',
        operation: 'SEARCH_EVIDENCE',
        context: {
          caller_id: identity.caller_id,
          request_id: executionRequestId,
          execution_time: recoveryExecutionTime,
          ...(recovery ? {
            effective_as_of: activeJob.effective_as_of,
            recovery
          } : {}),
          lifecycle,
          signal: requestCancellation.signal
        },
        payload: {
          ...payload,
          caller_id: identity.caller_id,
          request_id: executionRequestId,
          paid_search: { enabled: false }
        }
      });

      let completedJob = null;
      if (this.jobManager && activeJob) {
        completedJob = this.jobManager.complete(activeJob, response.result, {
          onTerminalCleanupFailure: ({ error: cleanupError, job: terminalJob }) => {
            this.logger.write({
              callerId: identity.caller_id,
              type: 'evidence_job_terminal_cleanup_failed',
              severity: 'error',
              text: 'Terminal evidence job committed but lease cleanup failed',
              payload: {
                request_id: identity.request_id,
                job_id: terminalJob.job_id,
                terminal_state: terminalJob.state,
                error_code: cleanupError.code || 'EVIDENCE_JOB_TERMINAL_CLEANUP_FAILED'
              }
            });
          }
        });
        activeJob = completedJob;
      }

      const result = Object.freeze({
        ...response.result,
        ...(completedJob ? { job_id: completedJob.job_id } : {})
      });

      this.logger.write({
        callerId: identity.caller_id,
        type: 'evidence_search_completed',
        text: `Evidence search returned ${result.status}`,
        payload: {
          request_id: identity.request_id,
          job_id: completedJob?.job_id || null,
          status: result.status,
          evidence_count: result.evidence.length,
          ...(result.collection?{collection_status:result.collection.status,candidate_count:result.collection.candidate_count}:{}),
          initial_score_bp: result.quality.initial.score_bp,
          final_score_bp: result.quality.final.score_bp,
          reinforcement_attempt_count: result.quality.reinforcement_attempt_count,
          duration_ms: result.duration_ms
        }
      });
      return this._json(res, 200, result);
    } catch (error) {
      const status = statusForError(error);
      const errorCode = error.code || 'INTERNAL_ERROR';
      if (this.jobManager && activeJob && !['FINAL_VALID', 'COLLECTION_COMPLETE', 'REJECTED', 'ERROR'].includes(activeJob.state)) {
        if (NON_MUTATING_RECOVERY_CONFLICTS.has(errorCode)) {
          try {
            activeJob = this.jobManager.release(activeJob);
          } catch (cleanupError) {
            this.logger.write({
              callerId: req.verifiedCallerId || 'internal-unverified',
              type: 'evidence_job_recovery_cleanup_failed',
              severity: 'error',
              text: 'Failed to release evidence job lease after recovery conflict',
              payload: {
                request_id: req.verifiedRequestId || null,
                job_id: req.evidenceJobId || null,
                error_code: cleanupError.code || 'EVIDENCE_JOB_LEASE_RELEASE_FAILED'
              }
            });
          }
        } else {
          try {
            activeJob = this.jobManager.fail(activeJob, error, {
              status,
              errorCode
            });
          } catch (jobError) {
            this.logger.write({
              callerId: req.verifiedCallerId || 'internal-unverified',
              type: 'evidence_job_failure_record_failed',
              severity: 'error',
              text: 'Failed to persist evidence job error state',
              payload: {
                request_id: req.verifiedRequestId || null,
                job_id: req.evidenceJobId || null,
                error_code: jobError.code || 'EVIDENCE_JOB_ERROR'
              }
            });
          }
        }
      }

      this.logger.write({
        callerId: req.verifiedCallerId || 'internal-unverified',
        type: 'evidence_search_api_failed',
        severity: status >= 500 ? 'error' : 'warn',
        text: `${req.method} ${String(req.url || '').split('?')[0]} failed`,
        payload: {
          request_id: req.verifiedRequestId || null,
          job_id: req.evidenceJobId || null,
          status,
          error_code: errorCode
        }
      });
      return this._json(res, status, {
        error: status >= 500 ? 'internal_error' : error.message,
        code: errorCode,
        status,
        requestId: req.verifiedRequestId || null,
        jobId: req.evidenceJobId || null
      });
    } finally {
      requestCancellation?.cleanup();
    }
  }
}

module.exports = EvidenceSearchApiServer;
