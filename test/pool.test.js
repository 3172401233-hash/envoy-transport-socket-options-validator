import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ConnectionPool,
  EndpointRegistry,
  SimulationEngine,
  REASON,
  normalizeTransportProfile,
} from '../src/index.js';

const cluster = {
  id: 'c',
  transportSocket: {
    name: 'tls',
    tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', alpnProtocols: ['h2', 'http/1.1'] },
    socketOptions: {},
  },
};

function makeRegistry() {
  const registry = new EndpointRegistry({ baseTransportSocket: cluster.transportSocket });
  registry.applyEvent({
    type: 'endpoint.upsert',
    version: 1,
    endpoint: {
      id: 'ep-a', clusterId: 'c', address: '10.0.0.11:8443', host: 'a.internal',
      profile: { tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', alpnProtocols: ['h2'], sni: 'a.internal' } },
    },
  }, 1);
  registry.applyEvent({
    type: 'endpoint.upsert',
    version: 1,
    endpoint: {
      id: 'ep-b', clusterId: 'c', address: '10.0.0.12:8443', host: 'b.internal',
      profile: { tls: { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', alpnProtocols: ['http/1.1'], sni: 'b.internal' } },
    },
  }, 2);
  return registry;
}

test('fingerprint pool reuses a matching idle connection and creates otherwise', () => {
  const registry = makeRegistry();
  const pool = new ConnectionPool({ policy: 'fingerprint' });
  const epA = registry.get('ep-a');
  const epB = registry.get('ep-b');

  const first = pool.acquire({ request: { id: 'r1' }, endpoint: epA, seq: 3 });
  assert.equal(first.decision.reused, false);
  assert.equal(first.decision.created, true);
  assert.equal(first.decision.usable, true);
  pool.release(first.connection.id, 4);

  const second = pool.acquire({ request: { id: 'r2' }, endpoint: epA, seq: 5 });
  assert.equal(second.decision.reused, true);
  assert.equal(second.connection.id, first.connection.id);
  assert.equal(second.decision.usable, true);
  pool.release(second.connection.id, 6);

  const forB = pool.acquire({ request: { id: 'r3' }, endpoint: epB, seq: 7 });
  assert.equal(forB.decision.reused, false);
  assert.equal(forB.decision.created, true);
  assert.equal(forB.connection.endpointId, 'ep-b');
  assert.equal(forB.decision.usable, true);

  const crossCandidate = forB.decision.candidates.find((candidate) => candidate.connectionId === first.connection.id);
  assert.equal(crossCandidate.usable, false);
  assert.ok(crossCandidate.reasonCodes.includes(REASON.ENDPOINT_ID_MISMATCH));
});

test('legacy cluster pool reuses mismatched connection and reports unusable decision', () => {
  const registry = makeRegistry();
  const pool = new ConnectionPool({ policy: 'cluster' });
  const epA = registry.get('ep-a');
  const epB = registry.get('ep-b');

  const toA = pool.acquire({ request: { id: 'r1' }, endpoint: epA, seq: 1 });
  pool.release(toA.connection.id, 2);

  const toB = pool.acquire({ request: { id: 'r2' }, endpoint: epB, seq: 3 });
  assert.equal(toB.decision.reused, true);
  assert.equal(toB.connection.id, toA.connection.id);
  assert.equal(toB.decision.usable, false);
  assert.ok(toB.decision.reasonCodes.includes(REASON.TLS_VERSION_MISMATCH));
  assert.ok(toB.decision.reasonCodes.includes(REASON.ALPN_MISMATCH));
  assert.ok(toB.decision.reasonCodes.includes(REASON.SNI_MISMATCH));
});

test('draining and closed connections are excluded from candidates', () => {
  const registry = makeRegistry();
  const pool = new ConnectionPool({ policy: 'fingerprint' });
  const epA = registry.get('ep-a');

  const acquired = pool.acquire({ request: { id: 'r1' }, endpoint: epA, seq: 1 });
  pool.release(acquired.connection.id, 2);
  pool.drain(acquired.connection.id, 3, 'test drain');

  const next = pool.acquire({ request: { id: 'r2' }, endpoint: epA, seq: 4 });
  assert.equal(next.decision.reused, false);
  assert.equal(next.decision.created, true);
  assert.notEqual(next.connection.id, acquired.connection.id);

  pool.close(next.connection.id, 5, 'test close');
  assert.equal(pool.get(next.connection.id), null);
  assert.equal(pool.stats().closedCount, 1);
});

test('cluster policy selects most recently used idle connection', () => {
  const registry = makeRegistry();
  const pool = new ConnectionPool({ policy: 'cluster' });
  const epA = registry.get('ep-a');
  const epB = registry.get('ep-b');

  const connA = pool.acquire({ request: { id: 'a' }, endpoint: epA, seq: 1 });
  pool.release(connA.connection.id, 2);
  const connB = pool.acquire({ request: { id: 'b' }, endpoint: epB, seq: 3 });
  pool.release(connB.connection.id, 4);

  const selected = pool.acquire({ request: { id: 'c' }, endpoint: epA, seq: 9 });
  assert.equal(selected.connection.id, connB.connection.id);
});

test('maxConnectionsPerCluster blocks creation when capacity is full', () => {
  const registry = makeRegistry();
  const pool = new ConnectionPool({ policy: 'fingerprint', maxConnectionsPerCluster: 1 });
  const epA = registry.get('ep-a');
  const epB = registry.get('ep-b');

  const first = pool.acquire({ request: { id: 'r1' }, endpoint: epA, seq: 1 });
  pool.release(first.connection.id, 2);

  const second = pool.acquire({ request: { id: 'r2' }, endpoint: epB, seq: 3 });
  assert.equal(second.connection, null);
  assert.equal(second.decision.usable, false);
  assert.ok(second.decision.reasonCodes.includes(REASON.POOL_CAPACITY_EXCEEDED));
});

test('pool policy can switch at runtime and records transition', () => {
  const pool = new ConnectionPool({ policy: 'cluster' });
  pool.setPolicy('fingerprint', 7);
  assert.equal(pool.policy, 'fingerprint');
  assert.deepEqual(pool.policyChanges, [{ seq: 7, from: 'cluster', to: 'fingerprint' }]);
  assert.throws(() => pool.setPolicy('bogus'), /unknown pool policy/);
});

test('engine guard run keeps every reuse matching and serves all requests', () => {
  const engine = new SimulationEngine({ cluster, policy: 'fingerprint', autoRemediate: true });
  engine.applyEvent({
    type: 'endpoint.upsert', version: 1,
    endpoint: { id: 'ep-a', clusterId: 'c', address: '10.0.0.11:8443', profile: { tls: { maxVersion: 'TLSv1.2', alpnProtocols: ['h2'] } } },
  });
  engine.applyEvent({
    type: 'endpoint.upsert', version: 1,
    endpoint: { id: 'ep-b', clusterId: 'c', address: '10.0.0.12:8443', profile: { tls: { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', alpnProtocols: ['http/1.1'] } } },
  });
  const o1 = engine.submitRequest({ id: 'r1', endpointId: 'ep-a', protocol: 'h2' });
  const o2 = engine.submitRequest({ id: 'r2', endpointId: 'ep-b', protocol: 'http/1.1' });
  const o3 = engine.submitRequest({ id: 'r3', endpointId: 'ep-b', protocol: 'http/1.1' });

  assert.equal(o1.status, 'served');
  assert.equal(o2.status, 'served');
  assert.equal(o3.status, 'served');
  assert.equal(engine.erroneousReuses.length, 0);
  const reusedDecisions = engine.report().decisions.filter((decision) => decision.reused);
  assert.ok(reusedDecisions.length >= 1);
  for (const decision of reusedDecisions) assert.equal(decision.usable, true);
});

test('normalizeTransportProfile is exported and usable directly by pool inputs', () => {
  const profile = normalizeTransportProfile({ tls: { alpnProtocols: ['h2'] } });
  assert.equal(profile.tls.alpnProtocols[0], 'h2');
});
