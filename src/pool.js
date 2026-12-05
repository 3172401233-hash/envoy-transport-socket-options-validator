// Connection pool with two selection policies:
//
// - "fingerprint": identity-aware safe reuse. A candidate is selected only when
//   evaluateAvailability() reports usable, which requires the same endpoint
//   generation and the same normalized transport-socket fingerprint.
// - "cluster": the legacy/buggy behavior reproduced by this task. The pool is
//   keyed only by cluster id and reuses the most recently used idle connection
//   regardless of TLS / ALPN / SNI / socket-option identity. The engine still
//   evaluates the choice and records every erroneous reuse.

import { ConfigError } from './defaults.js';
import { REASON } from './reasons.js';
import { profileFingerprint } from './fingerprint.js';
import { evaluateAvailability } from './evaluator.js';
import { CONNECTION_STATE, establishConnection, nextConnectionSerial } from './connection.js';

export function poolKeyFor(clusterId, endpointId, fingerprint) {
  return `${clusterId ?? '?'}::${endpointId ?? '?'}::${fingerprint ?? '?'}`;
}

export class ConnectionPool {
  constructor({ policy = 'fingerprint', maxConnectionsPerCluster = null, evaluate = evaluateAvailability } = {}) {
    if (policy !== 'fingerprint' && policy !== 'cluster') {
      throw new ConfigError(`pool policy must be "fingerprint" or "cluster", received ${String(policy)}`);
    }
    if (maxConnectionsPerCluster !== null && (!Number.isInteger(maxConnectionsPerCluster) || maxConnectionsPerCluster <= 0)) {
      throw new ConfigError('maxConnectionsPerCluster must be a positive integer or null');
    }
    this.policy = policy;
    this.maxConnectionsPerCluster = maxConnectionsPerCluster;
    this._evaluate = evaluate;
    this.connections = new Map();
    this.clusterIndex = new Map();
    this.decisions = [];
    this.policyChanges = [];
    this.createdCount = 0;
    this.closedCount = 0;
  }

  setPolicy(policy, seq = 0) {
    if (policy !== 'fingerprint' && policy !== 'cluster') {
      throw new ConfigError(`unknown pool policy ${String(policy)}`);
    }
    const previous = this.policy;
    this.policy = policy;
    this.policyChanges.push({ seq, from: previous, to: policy });
    return this;
  }

  add(connection) {
    this.connections.set(connection.id, connection);
    if (connection.clusterId) {
      if (!this.clusterIndex.has(connection.clusterId)) this.clusterIndex.set(connection.clusterId, new Set());
      this.clusterIndex.get(connection.clusterId).add(connection.id);
    }
    return connection;
  }

  get(connectionId) {
    return this.connections.get(connectionId) ?? null;
  }

  remove(connectionId) {
    const connection = this.connections.get(connectionId);
    if (!connection) return null;
    this.connections.delete(connectionId);
    if (connection.clusterId) {
      const index = this.clusterIndex.get(connection.clusterId);
      index?.delete(connectionId);
      if (index && index.size === 0) this.clusterIndex.delete(connection.clusterId);
    }
    return connection;
  }

  listConnections({ clusterId, endpointId, state } = {}) {
    return [...this.connections.values()].filter((connection) => {
      if (clusterId !== undefined && connection.clusterId !== clusterId) return false;
      if (endpointId !== undefined && connection.endpointId !== endpointId) return false;
      if (state !== undefined && connection.state !== state) return false;
      return true;
    });
  }

  _clusterSize(clusterId) {
    return this.clusterIndex.get(clusterId)?.size ?? 0;
  }

  _idleCandidates(clusterId) {
    const ids = this.clusterIndex.get(clusterId);
    if (!ids) return [];
    return [...ids]
      .map((id) => this.connections.get(id))
      .filter((connection) => connection && (connection.state === CONNECTION_STATE.IDLE || connection.state === CONNECTION_STATE.READY));
  }

  acquire({ request = null, endpoint, profile = null, seq = 0 }) {
    if (!endpoint) throw new ConfigError('pool.acquire requires an endpoint record');
    const clusterId = endpoint.clusterId ?? request?.clusterId ?? null;
    const targetProfile = profile ?? endpoint.profile;
    const requestId = request?.id ?? null;

    const candidates = this._idleCandidates(clusterId);
    const evaluations = candidates.map((connection) => ({
      connectionId: connection.id,
      ...this._evaluate(connection, { endpoint, profile: targetProfile, request, seq }),
    }));

    let selected = null;
    let selectedEvaluation = null;
    let reused = false;
    let created = false;

    if (this.policy === 'fingerprint') {
      const usable = evaluations
        .filter((evaluation) => evaluation.usable)
        .sort((left, right) => {
          const leftConn = this.get(left.connectionId);
          const rightConn = this.get(right.connectionId);
          return (rightConn?.lastUsedSeq ?? 0) - (leftConn?.lastUsedSeq ?? 0);
        });
      if (usable.length > 0) {
        selectedEvaluation = usable[0];
        selected = this.get(selectedEvaluation.connectionId);
        reused = true;
      }
    } else if (candidates.length > 0) {
      candidates.sort((left, right) => right.lastUsedSeq - left.lastUsedSeq);
      selected = candidates[0];
      selectedEvaluation = evaluations.find((evaluation) => evaluation.connectionId === selected.id) ?? null;
      reused = true;
    }

    if (!selected) {
      if (this.maxConnectionsPerCluster !== null && this._clusterSize(clusterId) >= this.maxConnectionsPerCluster) {
        const decision = this._buildDecision({
          seq, requestId, clusterId, endpoint, targetProfile, policy: this.policy,
          candidates, evaluations, selected: null, selectedEvaluation: null, reused: false, created: false,
          extraReasons: [{ code: REASON.POOL_CAPACITY_EXCEEDED, message: '连接池容量已满', limit: this.maxConnectionsPerCluster }],
        });
        this.decisions.push(decision);
        return { decision, connection: null, evaluation: null };
      }
      selected = establishConnection({
        id: `conn-${String(nextConnectionSerial()).padStart(4, '0')}`,
        clusterId,
        endpoint,
        profile: targetProfile,
        seq,
      });
      this.add(selected);
      this.createdCount += 1;
      selectedEvaluation = this._evaluate(selected, { endpoint, profile: targetProfile, request, seq });
      created = true;
    }

    selected.checkout(seq);
    const decision = this._buildDecision({
      seq, requestId, clusterId, endpoint, targetProfile, policy: this.policy,
      candidates, evaluations, selected, selectedEvaluation, reused, created,
    });
    this.decisions.push(decision);
    return { decision, connection: selected, evaluation: selectedEvaluation };
  }

  _buildDecision({ seq, requestId, clusterId, endpoint, targetProfile, policy, candidates, evaluations, selected, selectedEvaluation, reused, created, extraReasons = [] }) {
    const reasons = selectedEvaluation?.reasons ?? extraReasons;
    return {
      seq,
      requestId,
      clusterId,
      endpointId: endpoint.id,
      policy,
      reused,
      created,
      usable: selectedEvaluation?.usable ?? false,
      selectedConnectionId: selected?.id ?? null,
      poolKey: selected ? poolKeyFor(clusterId, endpoint.id, selected.fingerprint) : null,
      targetPoolKey: poolKeyFor(clusterId, endpoint.id, targetProfile ? profileFingerprint(targetProfile) : null),
      reasonCodes: selectedEvaluation?.reasonCodes ?? extraReasons.map((reason) => reason.code),
      reasons,
      candidateCount: candidates.length,
      candidates: evaluations.map((evaluation) => ({
        connectionId: evaluation.connectionId,
        usable: evaluation.usable,
        reasonCodes: evaluation.reasonCodes,
        fingerprintMatch: evaluation.fingerprintMatch,
      })),
      evaluations: evaluations.map((evaluation) => ({
        connectionId: evaluation.connectionId,
        usable: evaluation.usable,
        reasonCodes: evaluation.reasonCodes,
        reasons: evaluation.reasons,
      })),
    };
  }

  release(connectionId, seq = 0) {
    return this.get(connectionId)?.release(seq) ?? null;
  }

  drain(connectionId, seq = 0, reason = 'drain requested') {
    return this.get(connectionId)?.markDraining(seq, reason) ?? null;
  }

  close(connectionId, seq = 0, reason = 'closed') {
    const connection = this.get(connectionId);
    if (!connection) return null;
    connection.close(seq, reason);
    this.remove(connectionId);
    this.closedCount += 1;
    return connection;
  }

  drainEndpoint(endpointId, seq = 0, reason = 'endpoint draining') {
    return this.listConnections({ endpointId }).map((connection) => {
      connection.markDraining(seq, reason);
      return connection.id;
    });
  }

  stats() {
    const byState = {};
    for (const connection of this.connections.values()) {
      byState[connection.state] = (byState[connection.state] ?? 0) + 1;
    }
    const byCluster = {};
    for (const [clusterId, ids] of this.clusterIndex) byCluster[clusterId] = ids.size;
    return {
      policy: this.policy,
      total: this.connections.size,
      byState,
      byCluster,
      createdCount: this.createdCount,
      closedCount: this.closedCount,
      decisionCount: this.decisions.length,
      policyChangeCount: this.policyChanges.length,
    };
  }
}
