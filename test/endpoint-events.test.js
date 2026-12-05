import { test } from 'node:test';
import assert from 'node:assert/strict';

import { EndpointRegistry, REASON } from '../src/index.js';

const base = {
  id: 'cluster',
  transportSocket: {
    tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', alpnProtocols: ['h2', 'http/1.1'] },
    socketOptions: { tcpNoDelay: true },
  },
};

function registry() {
  return new EndpointRegistry({ baseTransportSocket: base.transportSocket });
}

test('upsert normalizes endpoint profile with cluster defaults', () => {
  const reg = registry();
  const result = reg.applyEvent({
    type: 'endpoint.upsert',
    version: 1,
    endpoint: {
      id: 'ep-a', clusterId: 'cluster', address: '10.0.0.1:8443',
      profile: { tls: { maxVersion: 'TLSv1.2', alpnProtocols: ['h2'] } },
    },
  }, 1);
  assert.equal(result.ok, true);
  const endpoint = reg.get('ep-a');
  assert.equal(endpoint.version, 1);
  assert.equal(endpoint.profile.tls.minVersion, 'TLSv1.2');
  assert.equal(endpoint.profile.tls.maxVersion, 'TLSv1.2');
  assert.deepEqual(endpoint.profile.tls.alpnProtocols, ['h2']);
  assert.equal(endpoint.profile.tls.sni, '10.0.0.1');
  assert.equal(endpoint.profile.socketOptions.tcpNoDelay, true);
});

test('stale version event is rejected and cannot roll back state', () => {
  const reg = registry();
  reg.applyEvent({
    type: 'endpoint.upsert', version: 2,
    endpoint: { id: 'ep-a', address: '10.0.0.2:8443', profile: { tls: { maxVersion: 'TLSv1.3' } } },
  }, 5);
  const stale = reg.applyEvent({
    type: 'endpoint.upsert', version: 1,
    endpoint: { id: 'ep-a', address: '10.0.0.1:8443', profile: { tls: { maxVersion: 'TLSv1.2' } } },
  }, 6);
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE_VERSION');
  assert.equal(reg.rejectedEvents.length, 1);
  const endpoint = reg.get('ep-a');
  assert.equal(endpoint.version, 2);
  assert.equal(endpoint.address, '10.0.0.2:8443');
  assert.equal(endpoint.profile.tls.maxVersion, 'TLSv1.3');
});

test('profile-updated bumps generation and replaces fingerprint', () => {
  const reg = registry();
  reg.applyEvent({ type: 'endpoint.upsert', version: 1, endpoint: { id: 'ep-a', address: 'h:1', profile: { tls: { maxVersion: 'TLSv1.2', alpnProtocols: ['h2'] } } } }, 1);
  const before = reg.get('ep-a').profile;
  const result = reg.applyEvent({
    type: 'endpoint.profile-updated', endpointId: 'ep-a', version: 2,
    profile: { tls: { maxVersion: 'TLSv1.3', alpnProtocols: ['http/1.1'] } },
  }, 4);
  assert.equal(result.ok, true);
  const after = reg.get('ep-a');
  assert.equal(after.version, 2);
  assert.notEqual(after.profile, before);
  assert.equal(after.profile.tls.maxVersion, 'TLSv1.3');
  assert.deepEqual(after.profile.tls.alpnProtocols, ['http/1.1']);
});

test('migration records address transition and new profile', () => {
  const reg = registry();
  reg.applyEvent({ type: 'endpoint.upsert', version: 1, endpoint: { id: 'ep-a', address: '10.0.0.11:8443', host: 'a.internal' } }, 1);
  const result = reg.applyEvent({
    type: 'endpoint.migrated', endpointId: 'ep-a', version: 2,
    address: '10.0.0.21:8443', host: 'a.internal', reason: 'rescheduled',
    profile: { tls: { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' } },
  }, 6);
  assert.equal(result.ok, true);
  const endpoint = reg.get('ep-a');
  assert.equal(endpoint.address, '10.0.0.21:8443');
  assert.equal(endpoint.lastMigrationSeq, 6);
  assert.equal(endpoint.migrations.length, 1);
  assert.deepEqual(endpoint.migrations[0].fromAddress, '10.0.0.11:8443');
  assert.deepEqual(endpoint.migrations[0].toAddress, '10.0.0.21:8443');
  assert.equal(endpoint.profile.tls.minVersion, 'TLSv1.3');
});

test('removed and drain events update status; unknown endpoint is rejected', () => {
  const reg = registry();
  reg.applyEvent({ type: 'endpoint.upsert', version: 1, endpoint: { id: 'ep-a', address: 'h:1' } }, 1);
  assert.equal(reg.applyEvent({ type: 'endpoint.drain', endpointId: 'ep-a' }, 2).ok, true);
  assert.equal(reg.get('ep-a').status, 'draining');
  assert.equal(reg.applyEvent({ type: 'endpoint.removed', endpointId: 'ep-a', version: 2 }, 3).ok, true);
  assert.equal(reg.get('ep-a').status, 'removed');
  const missing = reg.applyEvent({ type: 'endpoint.removed', endpointId: 'ghost', version: 1 }, 4);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'ENDPOINT_NOT_FOUND');
});

test('registry lists endpoints by cluster', () => {
  const reg = registry();
  reg.applyEvent({ type: 'endpoint.upsert', version: 1, endpoint: { id: 'a', clusterId: 'c1', address: 'h:1' } }, 1);
  reg.applyEvent({ type: 'endpoint.upsert', version: 1, endpoint: { id: 'b', clusterId: 'c2', address: 'h:2' } }, 2);
  assert.equal(reg.list({ clusterId: 'c1' }).map((e) => e.id).join(','), 'a');
  assert.equal(reg.list().length, 2);
});

test('REASON catalog covers late connection and stale event codes', () => {
  assert.equal(REASON.LATE_OLD_CONNECTION, 'LATE_OLD_CONNECTION');
  assert.equal(REASON.STALE_ENDPOINT_EVENT, 'STALE_ENDPOINT_EVENT');
});
