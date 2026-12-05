// Simulated pooled connections. Nothing here touches the network: the "handshake"
// is a deterministic projection of the normalized transport profile, used to
// compute the identity (TLS version / ALPN / SNI) a real connection would carry.

import { profileFingerprint } from './fingerprint.js';
import { hostnameFromAddress } from './defaults.js';

export const CONNECTION_STATE = Object.freeze({
  CONNECTING: 'connecting',
  IDLE: 'idle',
  ACTIVE: 'active',
  DRAINING: 'draining',
  CLOSED: 'closed',
});

// Deterministic handshake projection.
// - TLS version: highest enabled version (the simulated endpoint accepts the
//   whole configured range; no server capability model is needed for the
//   reuse-identity analysis).
// - ALPN: first advertised token, i.e. client preference in this simulation.
// - SNI: explicit tls.sni, then endpoint context, then the address hostname.
export function simulateHandshake(profile, endpoint = {}) {
  if (!profile || profile.name === 'raw_buffer' || profile.tls === null || profile.tls === undefined) {
    return { transport: 'raw_buffer', tlsVersion: null, alpn: null, sni: null };
  }
  const tls = profile.tls;
  const sni = tls.sni ?? endpoint.sni ?? endpoint.host ?? hostnameFromAddress(endpoint.address) ?? null;
  return {
    transport: 'tls',
    tlsVersion: tls.maxVersion ?? null,
    alpn: Array.isArray(tls.alpnProtocols) && tls.alpnProtocols.length > 0 ? tls.alpnProtocols[0] : null,
    sni,
  };
}

export class SimulatedConnection {
  constructor(spec) {
    if (!spec || typeof spec.id !== 'string' || spec.id === '') {
      throw new Error('SimulatedConnection requires an id');
    }
    this.id = spec.id;
    this.clusterId = spec.clusterId ?? null;
    this.endpointId = spec.endpointId ?? null;
    this.endpointAddress = spec.endpointAddress ?? null;
    this.endpointHost = spec.endpointHost ?? null;
    this.profileVersion = spec.profileVersion ?? 1;
    this.profile = spec.profile ?? null;
    this.fingerprint = spec.fingerprint ?? (this.profile ? profileFingerprint(this.profile) : null);
    this.handshake = spec.handshake ?? simulateHandshake(this.profile, {
      address: this.endpointAddress,
      host: this.endpointHost,
    });
    this.socketOptions = spec.socketOptions ?? this.profile?.socketOptions ?? null;
    this.state = spec.state ?? CONNECTION_STATE.IDLE;
    this.inFlight = spec.inFlight ?? 0;
    this.bornSeq = spec.bornSeq ?? 0;
    this.readySeq = spec.readySeq ?? this.bornSeq;
    this.arrivedSeq = spec.arrivedSeq ?? null;
    this.lastUsedSeq = spec.lastUsedSeq ?? this.bornSeq;
    this.lateArrival = spec.lateArrival ?? false;
    this.closeSeq = null;
    this.closeReason = null;
    this.drainSeq = null;
    this.drainReason = null;
    this.history = [];
  }

  _transition(nextState, seq, note = null) {
    this.history.push({ seq, from: this.state, to: nextState, note });
    this.state = nextState;
  }

  checkout(seq) {
    if (this.state === CONNECTION_STATE.CLOSED) {
      throw new Error(`connection ${this.id} is closed and cannot be checked out`);
    }
    if (this.state === CONNECTION_STATE.DRAINING) {
      throw new Error(`connection ${this.id} is draining and cannot take new requests`);
    }
    if (this.state === CONNECTION_STATE.CONNECTING) {
      throw new Error(`connection ${this.id} is still connecting`);
    }
    this.inFlight += 1;
    this._transition(CONNECTION_STATE.ACTIVE, seq, 'checkout');
    this.lastUsedSeq = seq;
    return this;
  }

  release(seq) {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (this.state === CONNECTION_STATE.ACTIVE && this.inFlight === 0) {
      this._transition(CONNECTION_STATE.IDLE, seq, 'release');
    }
    if (this.state === CONNECTION_STATE.DRAINING && this.inFlight === 0) {
      this.close(seq, this.drainReason ?? 'drained');
    }
    return this;
  }

  markDraining(seq, reason = 'drain requested') {
    if (this.state === CONNECTION_STATE.CLOSED) return this.state;
    this.drainSeq = seq;
    this.drainReason = reason;
    this._transition(CONNECTION_STATE.DRAINING, seq, reason);
    if (this.inFlight === 0) this.close(seq, reason);
    return this.state;
  }

  close(seq, reason = 'closed') {
    if (this.state === CONNECTION_STATE.CLOSED) return this.state;
    this.closeSeq = seq;
    this.closeReason = reason;
    this._transition(CONNECTION_STATE.CLOSED, seq, reason);
    return this.state;
  }

  snapshot() {
    return {
      id: this.id,
      clusterId: this.clusterId,
      endpointId: this.endpointId,
      endpointAddress: this.endpointAddress,
      endpointHost: this.endpointHost,
      profileVersion: this.profileVersion,
      fingerprint: this.fingerprint,
      handshake: { ...this.handshake },
      socketOptions: this.socketOptions ? structuredCloneSafe(this.socketOptions) : null,
      state: this.state,
      inFlight: this.inFlight,
      bornSeq: this.bornSeq,
      readySeq: this.readySeq,
      arrivedSeq: this.arrivedSeq,
      lastUsedSeq: this.lastUsedSeq,
      lateArrival: this.lateArrival,
      closeSeq: this.closeSeq,
      closeReason: this.closeReason,
      drainReason: this.drainReason,
    };
  }
}

function structuredCloneSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

let connectionSerial = 0;

export function nextConnectionSerial() {
  connectionSerial += 1;
  return connectionSerial;
}

export function establishConnection({ id, clusterId, endpoint, profile, seq = 0, state = CONNECTION_STATE.IDLE }) {
  const connectionId = id ?? `conn-${String(nextConnectionSerial()).padStart(4, '0')}`;
  return new SimulatedConnection({
    id: connectionId,
    clusterId,
    endpointId: endpoint?.id ?? null,
    endpointAddress: endpoint?.address ?? null,
    endpointHost: endpoint?.host ?? null,
    profileVersion: endpoint?.version ?? 1,
    profile,
    bornSeq: seq,
    readySeq: seq,
    state,
  });
}

// Rehydrate a connection that was created elsewhere (e.g. an older pool/worker)
// and arrives late via a `connection.registered` event. The profile snapshot is
// treated as the exact normalized transport socket the old connection used.
export function restoreConnection(snapshot) {
  return new SimulatedConnection({
    ...snapshot,
    state: snapshot.state ?? CONNECTION_STATE.IDLE,
    lateArrival: snapshot.lateArrival ?? true,
  });
}
