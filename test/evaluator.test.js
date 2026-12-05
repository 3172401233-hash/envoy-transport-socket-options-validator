import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  REASON,
  establishConnection,
  evaluateAvailability,
  normalizeTransportProfile,
  diffSocketOptions,
  CONNECTION_STATE,
  SimulatedConnection,
} from '../src/index.js';

function profileA() {
  return normalizeTransportProfile({
    name: 'tls',
    tls: { minVersion: 'TLSv1.0', maxVersion: 'TLSv1.2', alpnProtocols: ['h2'], sni: 'a.cluster.internal' },
    socketOptions: {
      tcpNoDelay: true,
      tcpKeepAlive: { enabled: true, idleSeconds: 30, intervalSeconds: 5, probeCount: 2 },
      recvBufferBytes: 65536,
    },
  });
}

function profileB() {
  return normalizeTransportProfile({
    name: 'tls',
    tls: { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', alpnProtocols: ['http/1.1'], sni: 'b.cluster.internal' },
    socketOptions: {
      tcpNoDelay: false,
      tcpKeepAlive: { enabled: false },
      sendBufferBytes: 131072,
    },
  });
}

const endpointA = {
  id: 'ep-a', clusterId: 'cluster-x', address: '10.0.0.11:8443', host: 'a.cluster.internal',
  status: 'active', version: 1, lastMigrationSeq: null, profile: profileA(),
};

const endpointB = {
  id: 'ep-b', clusterId: 'cluster-x', address: '10.0.0.12:8443', host: 'b.cluster.internal',
  status: 'active', version: 1, lastMigrationSeq: null, profile: profileB(),
};

test('matching connection is usable with no reasons', () => {
  const connection = establishConnection({ id: 'c-a', clusterId: 'cluster-x', endpoint: endpointA, profile: endpointA.profile, seq: 1 });
  const result = evaluateAvailability(connection, { endpoint: endpointA, profile: endpointA.profile, seq: 2 });
  assert.equal(result.usable, true);
  assert.deepEqual(result.reasonCodes, []);
  assert.equal(result.fingerprintMatch, true);
  assert.equal(connection.handshake.tlsVersion, 'TLSv1.2');
  assert.equal(connection.handshake.alpn, 'h2');
  assert.equal(connection.handshake.sni, 'a.cluster.internal');
});

test('cross-endpoint reuse flags TLS, ALPN and SNI mismatch with details', () => {
  const connection = establishConnection({ id: 'c-a', clusterId: 'cluster-x', endpoint: endpointA, profile: endpointA.profile, seq: 1 });
  const result = evaluateAvailability(connection, { endpoint: endpointB, profile: endpointB.profile, seq: 2 });
  assert.equal(result.usable, false);
  for (const code of [
    REASON.ENDPOINT_ID_MISMATCH,
    REASON.TLS_VERSION_MISMATCH,
    REASON.ALPN_MISMATCH,
    REASON.SNI_MISMATCH,
    REASON.SOCKET_OPTION_MISMATCH,
    REASON.PROFILE_FINGERPRINT_MISMATCH,
  ]) {
    assert.ok(result.reasonCodes.includes(code), `expected reason ${code}, got ${result.reasonCodes.join(', ')}`);
  }

  const tlsReason = result.reasons.find((reason) => reason.code === REASON.TLS_VERSION_MISMATCH);
  assert.equal(tlsReason.expected, 'TLSv1.3');
  assert.equal(tlsReason.actual, 'TLSv1.2');

  const alpnReason = result.reasons.find((reason) => reason.code === REASON.ALPN_MISMATCH);
  assert.equal(alpnReason.expected, 'http/1.1');
  assert.equal(alpnReason.actual, 'h2');

  const sniReason = result.reasons.find((reason) => reason.code === REASON.SNI_MISMATCH);
  assert.equal(sniReason.expected, 'b.cluster.internal');
  assert.equal(sniReason.actual, 'a.cluster.internal');

  const optionsReason = result.reasons.find((reason) => reason.code === REASON.SOCKET_OPTION_MISMATCH);
  const paths = optionsReason.diffs.map((diff) => diff.path);
  assert.ok(paths.includes('tcpNoDelay'));
  assert.ok(paths.includes('tcpKeepAlive.enabled'));
  assert.ok(paths.includes('tcpKeepAlive.idleSeconds'));
  assert.ok(paths.includes('recvBufferBytes'));
  assert.ok(paths.includes('sendBufferBytes'));
});

test('request-level protocol override drives ALPN expectation', () => {
  const sharedProfile = normalizeTransportProfile({
    tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', alpnProtocols: ['h2', 'http/1.1'], sni: 'shared.example' },
  });
  const endpoint = { id: 'ep-shared', address: '10.0.0.1:443', host: 'shared.example', status: 'active', version: 1, profile: sharedProfile };
  const h2Connection = establishConnection({ id: 'c-h2', endpoint, profile: sharedProfile, seq: 1 });
  assert.equal(h2Connection.handshake.alpn, 'h2');

  const result = evaluateAvailability(h2Connection, {
    endpoint,
    profile: sharedProfile,
    request: { id: 'r', protocol: 'http/1.1' },
    seq: 2,
  });
  assert.equal(result.usable, false);
  const alpn = result.reasons.find((reason) => reason.code === REASON.ALPN_MISMATCH);
  assert.equal(alpn.expected, 'http/1.1');
  assert.equal(alpn.requiredBy, 'request');

  const matching = evaluateAvailability(h2Connection, { endpoint, profile: sharedProfile, request: { protocol: 'h2' }, seq: 2 });
  assert.equal(matching.usable, true);
});

test('connection lifecycle states block reuse', () => {
  const connection = establishConnection({ id: 'c', endpoint: endpointA, profile: endpointA.profile, seq: 1 });
  connection.close(5, 'test');
  let result = evaluateAvailability(connection, { endpoint: endpointA, profile: endpointA.profile });
  assert.ok(result.reasonCodes.includes(REASON.CONNECTION_CLOSED));

  const draining = establishConnection({ id: 'c2', endpoint: endpointA, profile: endpointA.profile, seq: 1 });
  draining.checkout(2);
  draining.markDraining(3, 'drain');
  result = evaluateAvailability(draining, { endpoint: endpointA, profile: endpointA.profile });
  assert.ok(result.reasonCodes.includes(REASON.CONNECTION_DRAINING));
  assert.equal(draining.state, CONNECTION_STATE.DRAINING);
});

test('endpoint address migration is detected for same endpoint id', () => {
  const oldEndpoint = { ...endpointA, address: '10.0.0.11:8443' };
  const connection = establishConnection({ id: 'c-old', endpoint: oldEndpoint, profile: endpointA.profile, seq: 1 });
  const migratedEndpoint = { ...endpointA, address: '10.0.0.21:8443', version: 2, lastMigrationSeq: 6 };
  const result = evaluateAvailability(connection, { endpoint: migratedEndpoint, profile: endpointA.profile, seq: 7 });
  assert.ok(result.reasonCodes.includes(REASON.ENDPOINT_MIGRATED));
});

test('late old connection arriving after migration gets LATE_OLD_CONNECTION', () => {
  const oldProfile = profileA();
  const newProfile = profileB();
  const migratedEndpoint = {
    ...endpointA,
    address: '10.0.0.21:8443',
    version: 2,
    lastMigrationSeq: 6,
    profile: newProfile,
  };
  const late = new SimulatedConnection({
    id: 'c-late',
    endpointId: 'ep-a',
    endpointAddress: '10.0.0.11:8443',
    profileVersion: 1,
    profile: oldProfile,
    bornSeq: 2,
    arrivedSeq: 7,
    state: CONNECTION_STATE.IDLE,
  });
  const result = evaluateAvailability(late, { endpoint: migratedEndpoint, profile: newProfile, seq: 7 });
  assert.ok(result.reasonCodes.includes(REASON.LATE_OLD_CONNECTION));
  const staleVersionReason = result.reasons.find((reason) => reason.code === REASON.LATE_OLD_CONNECTION);
  assert.equal(staleVersionReason.late, true);
  assert.equal(staleVersionReason.expectedVersion, 2);
  assert.equal(staleVersionReason.actualVersion, 1);
});

test('socket option diff handles nested keepalive', () => {
  const diffs = diffSocketOptions(
    { tcpNoDelay: true, tcpKeepAlive: { enabled: true, idleSeconds: 60, intervalSeconds: 10, probeCount: 3 } },
    { tcpNoDelay: true, tcpKeepAlive: { enabled: true, idleSeconds: 30, intervalSeconds: 10, probeCount: 3 } },
  );
  assert.deepEqual(diffs, [{ path: 'tcpKeepAlive.idleSeconds', expected: 60, actual: 30 }]);
});
