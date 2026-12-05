// Declarative demo scenario for the task narrative:
//
// 1. One cluster has a default transport socket (TLS 1.2..1.3, h2 + http/1.1).
// 2. Endpoint ep-a overrides to TLS 1.0..1.2 / ALPN h2 / SNI a... with its own
//    socket options; endpoint ep-b overrides to TLS 1.3 only / http/1.1 / SNI b...
//    with different socket options.
// 3. Requests are routed first to ep-a (connection created and pooled), then to
//    ep-b. A cluster-keyed legacy pool wrongly reuses the ep-a connection:
//    TLS / ALPN / SNI / socket options all mismatch.
// 4. ep-a migrates to a new address and a new TLS profile (v2).
// 5. An old ep-a connection registered late (after migration) is detected.
// 6. A stale v1 endpoint upsert arrives out of order and is rejected.
// 7. New traffic to migrated ep-a gets a fresh matching connection.
//
// This file only builds plain data and runs the in-process simulation. It does
// not import node:tls / node:net and never establishes a real TLS connection.

import { SimulationEngine, resolveTransportProfile } from '../src/index.js';

export const CLUSTER_ID = 'payments-cluster';

export const clusterConfig = {
  id: CLUSTER_ID,
  transportSocket: {
    name: 'tls',
    tls: {
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      alpnProtocols: ['h2', 'http/1.1'],
    },
    socketOptions: {
      tcpNoDelay: true,
      tcpKeepAlive: { enabled: true, idleSeconds: 60, intervalSeconds: 10, probeCount: 3 },
    },
  },
};

const epAV1Override = {
  name: 'tls',
  tls: {
    minVersion: 'TLSv1.0',
    maxVersion: 'TLSv1.2',
    alpnProtocols: ['h2'],
    sni: 'a.payments.internal',
  },
  socketOptions: {
    tcpNoDelay: true,
    tcpKeepAlive: { enabled: true, idleSeconds: 30, intervalSeconds: 5, probeCount: 2 },
    recvBufferBytes: 65536,
  },
};

const epBV1Override = {
  name: 'tls',
  tls: {
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
    alpnProtocols: ['http/1.1'],
    sni: 'b.payments.internal',
  },
  socketOptions: {
    tcpNoDelay: false,
    tcpKeepAlive: false,
    sendBufferBytes: 131072,
  },
};

const epAV2Override = {
  name: 'tls',
  tls: {
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
    alpnProtocols: ['h2'],
    sni: 'a.payments.internal',
  },
  socketOptions: {
    tcpNoDelay: true,
    tcpKeepAlive: { enabled: true, idleSeconds: 15, intervalSeconds: 5, probeCount: 2 },
    userTimeoutMs: 5000,
  },
};

// The exact normalized profile the old late connection was built from.
export const oldEpAProfile = resolveTransportProfile({
  base: clusterConfig.transportSocket,
  override: epAV1Override,
  context: { host: 'a.payments.internal', address: '10.10.0.11:8443' },
});

export function createDemoSteps() {
  return [
    {
      kind: 'event',
      event: {
        type: 'endpoint.upsert',
        version: 1,
        endpoint: {
          id: 'ep-a',
          clusterId: CLUSTER_ID,
          address: '10.10.0.11:8443',
          host: 'a.payments.internal',
          profile: epAV1Override,
        },
      },
    },
    {
      kind: 'event',
      event: {
        type: 'endpoint.upsert',
        version: 1,
        endpoint: {
          id: 'ep-b',
          clusterId: CLUSTER_ID,
          address: '10.10.0.12:8443',
          host: 'b.payments.internal',
          profile: epBV1Override,
        },
      },
    },
    { kind: 'request', request: { id: 'req-1', endpointId: 'ep-a', protocol: 'h2' } },
    { kind: 'request', request: { id: 'req-2', endpointId: 'ep-b', protocol: 'http/1.1' } },
    { kind: 'request', request: { id: 'req-3', endpointId: 'ep-b', protocol: 'http/1.1' } },
    {
      kind: 'event',
      event: {
        type: 'endpoint.migrated',
        endpointId: 'ep-a',
        version: 2,
        address: '10.10.0.21:8443',
        host: 'a.payments.internal',
        reason: 'endpoint-pod-rescheduled',
        profile: epAV2Override,
      },
    },
    {
      kind: 'event',
      event: {
        type: 'connection.registered',
        connection: {
          id: 'conn-late-ep-a',
          clusterId: CLUSTER_ID,
          endpointId: 'ep-a',
          endpointAddress: '10.10.0.11:8443',
          endpointHost: 'a.payments.internal',
          profileVersion: 1,
          bornSeq: 2,
          state: 'idle',
          profile: oldEpAProfile,
        },
      },
    },
    {
      kind: 'event',
      event: {
        // Deliberately stale: v1 arrives after the v2 migration was applied.
        type: 'endpoint.upsert',
        version: 1,
        endpoint: {
          id: 'ep-a',
          clusterId: CLUSTER_ID,
          address: '10.10.0.11:8443',
          host: 'a.payments.internal',
          profile: epAV1Override,
        },
      },
    },
    { kind: 'request', request: { id: 'req-4', endpointId: 'ep-a', protocol: 'h2' } },
    { kind: 'request', request: { id: 'req-5', endpointId: 'ep-a', protocol: 'h2' } },
  ];
}

export function runDemo({ policy = 'cluster', autoRemediate = true } = {}) {
  const engine = new SimulationEngine({ cluster: clusterConfig, policy, autoRemediate });
  engine.run(createDemoSteps());
  return engine.report();
}

export function runBothPolicies() {
  return {
    legacyRemediated: runDemo({ policy: 'cluster', autoRemediate: true }),
    legacyNoRemediation: runDemo({ policy: 'cluster', autoRemediate: false }),
    fingerprintGuard: runDemo({ policy: 'fingerprint', autoRemediate: true }),
  };
}
