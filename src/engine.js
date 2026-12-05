// Simulation orchestrator: wires the endpoint registry, connection pool and
// availability evaluator together and produces the trace/report consumed by
// tests, the demo CLI and (potentially) an outer proxy integration.
//
// The engine only models decisions. It never creates real TLS sockets.

import { ConfigError } from './defaults.js';
import { REASON } from './reasons.js';
import { EndpointRegistry, ENDPOINT_EVENT_TYPES } from './endpoint-registry.js';
import { ConnectionPool } from './pool.js';
import { evaluateAvailability } from './evaluator.js';
import { restoreConnection, CONNECTION_STATE } from './connection.js';
import { ACTION, planMismatchActions, planStaleConnectionActions } from './actions.js';

const ENGINE_VERSION = '1.0.0';
const MAX_ATTEMPTS = 3;

export class SimulationEngine {
  constructor({ cluster, policy = 'fingerprint', autoRemediate = true, maxAttempts = MAX_ATTEMPTS } = {}) {
    if (!cluster || typeof cluster.id !== 'string' || cluster.id === '') {
      throw new ConfigError('SimulationEngine requires cluster.id and cluster.transportSocket');
    }
    this.cluster = cluster;
    this.initialPolicy = policy;
    this.autoRemediate = autoRemediate;
    this.maxAttempts = maxAttempts;
    this.registry = new EndpointRegistry({ baseTransportSocket: cluster.transportSocket ?? null });
    this.pool = new ConnectionPool({ policy });
    this.seq = 0;
    this.timeline = [];
    this.erroneousReuses = [];
    this.staleConnections = [];
    this.staleEndpointEvents = [];
    this.actions = [];
    this.policyTransitions = [{ seq: 0, from: null, to: policy, reason: 'initial-policy' }];
    this.requestOutcomes = [];
    this._misuseSerial = 0;
    this._staleSerial = 0;
    this._actionSerial = 0;
  }

  nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  _recordAction(action, status = 'planned', extra = {}) {
    this._actionSerial += 1;
    const record = {
      id: `act-${String(this._actionSerial).padStart(3, '0')}`,
      ...action,
      status,
      recordedSeq: this.seq,
      ...extra,
    };
    this.actions.push(record);
    return record;
  }

  applyEvent(event) {
    const seq = this.nextSeq();
    this.timeline.push({ seq, kind: 'event', type: event?.type ?? null });

    if (ENDPOINT_EVENT_TYPES.includes(event?.type)) {
      const result = this.registry.applyEvent(event, seq);
      if (!result.ok && result.code === 'STALE_VERSION') {
        this.staleEndpointEvents.push({
          seq,
          type: event.type,
          endpointId: result.endpointId ?? event.endpointId ?? event.endpoint?.id ?? null,
          version: event.version ?? null,
          currentVersion: result.currentVersion ?? null,
          reason: result.reason ?? result.code,
        });
        this._recordAction(
          {
            type: ACTION.REJECT_STALE_ENDPOINT_EVENT,
            seq,
            endpointId: event.endpointId ?? event.endpoint?.id ?? null,
          },
          'applied',
          { result: { code: result.code, currentVersion: result.currentVersion } },
        );
      } else if (!result.ok) {
        this.staleEndpointEvents.push({
          seq,
          type: event.type,
          endpointId: event.endpointId ?? event.endpoint?.id ?? null,
          reason: result.code,
        });
      }
      return { seq, ...result };
    }

    if (event?.type === 'connection.registered') {
      return { seq, ...this._registerLateConnection(event, seq) };
    }

    return { seq, ok: false, code: 'UNKNOWN_EVENT_TYPE', type: event?.type ?? null };
  }

  _registerLateConnection(event, seq) {
    const snapshot = event.connection ?? {};
    const endpointId = snapshot.endpointId ?? event.endpointId ?? null;
    const endpoint = this.registry.get(endpointId);
    const connection = restoreConnection({
      ...snapshot,
      endpointId,
      arrivedSeq: seq,
      state: snapshot.state ?? CONNECTION_STATE.IDLE,
    });
    this.pool.add(connection);

    const evaluation = endpoint
      ? evaluateAvailability(connection, { endpoint, profile: endpoint.profile, seq })
      : {
          usable: false,
          connectionId: connection.id,
          targetFingerprint: null,
          fingerprintMatch: false,
          checks: [],
          reasons: [{ code: REASON.ENDPOINT_NOT_FOUND, message: '目标 endpoint 不存在' }],
          reasonCodes: [REASON.ENDPOINT_NOT_FOUND],
          seq,
        };

    this._staleSerial += 1;
    const finding = {
      id: `stale-conn-${String(this._staleSerial).padStart(3, '0')}`,
      seq,
      connectionId: connection.id,
      endpointId,
      lateArrival: true,
      usable: evaluation.usable,
      reasonCodes: evaluation.reasonCodes,
      reasons: evaluation.reasons,
    };

    if (!evaluation.usable) {
      this.staleConnections.push(finding);
      for (const action of planStaleConnectionActions({ finding, seq })) {
        const record = this._recordAction(action, 'planned');
        if (this.autoRemediate) {
          const execution = this._executeAction(record, { connection, seq });
          record.status = execution.status;
          record.result = execution.detail ?? null;
        }
      }
    }
    return finding;
  }

  submitRequest(request) {
    const seq = this.nextSeq();
    const requestId = request?.id ?? null;
    const endpointId = request?.endpointId ?? null;
    this.timeline.push({ seq, kind: 'request', requestId, endpointId });

    const outcome = {
      requestId,
      seq,
      endpointId,
      status: 'failed',
      connectionId: null,
      attempts: [],
      erroneousReuseIds: [],
      actionIds: [],
    };

    const endpoint = this.registry.get(endpointId);
    if (!endpoint) {
      outcome.status = 'endpoint-not-found';
      const action = this._recordAction({ type: ACTION.WAIT_FOR_ENDPOINT, requestId, endpointId, seq }, 'planned');
      outcome.actionIds.push(action.id);
      this.requestOutcomes.push(outcome);
      return outcome;
    }

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const acquired = this.pool.acquire({ request, endpoint, seq });
      const { decision, connection, evaluation } = acquired;
      decision.attempt = attempt;
      outcome.attempts.push(decision);

      if (decision.usable && connection) {
        this.pool.release(connection.id, seq);
        outcome.status = 'served';
        outcome.connectionId = connection.id;
        break;
      }

      if (decision.reused) {
        this._misuseSerial += 1;
        const misuse = {
          id: `misuse-${String(this._misuseSerial).padStart(3, '0')}`,
          seq,
          attempt,
          requestId,
          connectionId: decision.selectedConnectionId,
          endpointId: decision.endpointId,
          policy: decision.policy,
          reasonCodes: decision.reasonCodes,
          reasons: decision.reasons,
          decision,
        };
        this.erroneousReuses.push(misuse);
        outcome.erroneousReuseIds.push(misuse.id);
      }

      const plannedActions = planMismatchActions({ decision, evaluation, seq });
      for (const action of plannedActions) {
        const record = this._recordAction(action, 'planned');
        outcome.actionIds.push(record.id);
        if (!this.autoRemediate) continue;
        const execution = this._executeAction(record, { decision, connection, endpoint, request, seq });
        record.status = execution.status;
        record.result = execution.detail ?? null;
      }

      if (!this.autoRemediate) {
        if (connection) this.pool.release(connection.id, seq);
        outcome.status = decision.reused ? 'continued-on-mismatch' : 'unavailable';
        break;
      }

      const hasRetry = plannedActions.some((action) => action.type === ACTION.RETRY_REQUEST);
      if (!hasRetry) {
        outcome.status = 'unavailable';
        break;
      }
    }

    if (outcome.status === 'failed') outcome.status = 'exhausted-retries';
    this.requestOutcomes.push(outcome);
    return outcome;
  }

  _executeAction(record, context = {}) {
    const seq = context.seq ?? this.seq;
    switch (record.type) {
      case ACTION.ENABLE_PROFILE_AWARE_REUSE: {
        if (this.pool.policy !== 'fingerprint') {
          const from = this.pool.policy;
          this.pool.setPolicy('fingerprint', seq);
          this.policyTransitions.push({ seq, from, to: 'fingerprint', reason: 'mismatch-detected' });
        }
        return { status: 'applied', detail: { policy: this.pool.policy } };
      }
      case ACTION.DRAIN_CONNECTION: {
        const state = this.pool.drain(record.connectionId, seq, 'transport-profile-mismatch');
        return { status: 'applied', detail: { connectionId: record.connectionId, state } };
      }
      case ACTION.CLOSE_CONNECTION:
      case ACTION.CLOSE_STALE_CONNECTION: {
        const closed = this.pool.close(record.connectionId, seq, 'transport-profile-mismatch');
        return closed
          ? { status: 'applied', detail: { connectionId: record.connectionId, closed: true } }
          : { status: 'skipped', detail: { connectionId: record.connectionId, reason: 'connection-absent' } };
      }
      case ACTION.EVICT_CONNECTION_FROM_POOL: {
        const removed = this.pool.remove(record.connectionId);
        return { status: removed ? 'applied' : 'skipped', detail: { connectionId: record.connectionId, removed: Boolean(removed) } };
      }
      case ACTION.RECONNECT_WITH_TARGET_PROFILE:
        return { status: 'applied', detail: { note: 'the retry acquire opens a replacement matching the target fingerprint' } };
      case ACTION.RETRY_REQUEST:
        return { status: 'applied', detail: { nextAttempt: true } };
      case ACTION.REJECT_STALE_ENDPOINT_EVENT:
        return { status: 'applied', detail: { rejected: true } };
      case ACTION.WAIT_FOR_ENDPOINT:
        return { status: 'planned', detail: { reason: 'endpoint unavailable' } };
      default:
        return { status: 'skipped', detail: { reason: 'unknown-action' } };
    }
  }

  // Steps are either { kind: 'event', event } / { kind: 'request', request }
  // wrappers or bare event / request objects.
  run(steps) {
    for (const step of steps ?? []) {
      if (step.kind === 'request' || step.request) {
        this.submitRequest(step.request ?? step);
      } else if (step.kind === 'event' || step.event || typeof step.type === 'string') {
        this.applyEvent(step.event ?? step);
      } else {
        throw new ConfigError('unknown script step; expected an event or a request');
      }
    }
    return this.report();
  }

  report() {
    const outcomes = this.requestOutcomes;
    const served = outcomes.filter((outcome) => outcome.status === 'served').length;
    const unresolvedMisuses = this.erroneousReuses.filter((misuse) => {
      const outcome = outcomes.find((candidate) => candidate.requestId === misuse.requestId);
      return !outcome || outcome.status !== 'served';
    }).length;
    const stats = this.pool.stats();

    return {
      meta: {
        name: 'envoy-transport-socket-options-validator',
        engineVersion: ENGINE_VERSION,
        simulationOnly: true,
        realTlsEstablished: false,
        runtime: process.version,
        clock: 'monotonic logical sequence',
      },
      cluster: {
        id: this.cluster.id,
        transportSocket: this.cluster.transportSocket ?? null,
      },
      policy: {
        initial: this.initialPolicy,
        current: this.pool.policy,
        transitions: this.policyTransitions,
      },
      endpoints: [...this.registry.endpoints.values()].map((endpoint) => ({
        id: endpoint.id,
        clusterId: endpoint.clusterId,
        address: endpoint.address,
        host: endpoint.host,
        status: endpoint.status,
        version: endpoint.version,
        lastMigrationSeq: endpoint.lastMigrationSeq,
        migrations: endpoint.migrations,
        profile: endpoint.profile,
      })),
      timeline: this.timeline,
      decisions: this.pool.decisions,
      requestOutcomes: outcomes,
      erroneousReuses: this.erroneousReuses,
      staleConnections: this.staleConnections,
      staleEndpointEvents: this.staleEndpointEvents,
      actions: this.actions,
      connections: this.pool.listConnections().map((connection) => connection.snapshot()),
      poolStats: stats,
      summary: {
        timelineSteps: this.timeline.length,
        requests: outcomes.length,
        served,
        erroneousReuseCount: this.erroneousReuses.length,
        unresolvedMisuseCount: unresolvedMisuses,
        staleConnectionCount: this.staleConnections.length,
        staleEndpointEventCount: this.staleEndpointEvents.length,
        actionsTotal: this.actions.length,
        actionsApplied: this.actions.filter((action) => action.status === 'applied').length,
        connectionsCreated: stats.createdCount,
        connectionsClosed: stats.closedCount,
      },
      healthy: this.erroneousReuses.length === 0 && unresolvedMisuses === 0,
    };
  }
}
