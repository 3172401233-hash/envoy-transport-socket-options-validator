import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ConfigError,
  DEFAULT_SOCKET_OPTIONS,
  normalizeTlsVersion,
  normalizeTransportProfile,
  normalizeSocketOptions,
  resolveTransportProfile,
  hostnameFromAddress,
} from '../src/index.js';

test('normalizeTransportProfile applies documented defaults', () => {
  const profile = normalizeTransportProfile({});
  assert.equal(profile.name, 'tls');
  assert.deepEqual(profile.tls.minVersion, 'TLSv1.2');
  assert.deepEqual(profile.tls.maxVersion, 'TLSv1.3');
  assert.deepEqual(profile.tls.alpnProtocols, ['h2', 'http/1.1']);
  assert.equal(profile.tls.sni, null);
  assert.equal(profile.socketOptions.tcpNoDelay, true);
  assert.equal(profile.socketOptions.tcpFastOpen, false);
  assert.deepEqual(profile.socketOptions.tcpKeepAlive, {
    enabled: true,
    idleSeconds: 60,
    intervalSeconds: 10,
    probeCount: 3,
  });
});

test('TLS version aliases are normalized to canonical names', () => {
  assert.equal(normalizeTlsVersion('TLSv1.2'), 'TLSv1.2');
  assert.equal(normalizeTlsVersion('TLS1.2'), 'TLSv1.2');
  assert.equal(normalizeTlsVersion('tls1_3'), 'TLSv1.3');
  assert.equal(normalizeTlsVersion('TLS10'), 'TLSv1.0');
  assert.throws(() => normalizeTlsVersion('TLSv2.0'), ConfigError);
});

test('TLS min/max ordering is validated', () => {
  assert.throws(
    () => normalizeTransportProfile({ tls: { minVersion: 'TLSv1.3', maxVersion: 'TLSv1.2' } }),
    /must not be newer/,
  );
});

test('SNI falls back to explicit context host then address hostname', () => {
  const fromHost = normalizeTransportProfile({}, { host: 'api.example.com', address: '10.0.0.1:8443' });
  assert.equal(fromHost.tls.sni, 'api.example.com');

  const fromAddress = normalizeTransportProfile({}, { address: '10.0.0.1:8443' });
  assert.equal(fromAddress.tls.sni, '10.0.0.1');

  const ipv6 = normalizeTransportProfile({}, { address: '[2001:db8::1]:8443' });
  assert.equal(ipv6.tls.sni, '2001:db8::1');

  const explicit = normalizeTransportProfile({ tls: { sni: 'sni.example' } }, { host: 'other.example' });
  assert.equal(explicit.tls.sni, 'sni.example');

  assert.equal(hostnameFromAddress('api.example:443'), 'api.example');
});

test('socket options merge partial objects and keepalive booleans', () => {
  const profile = normalizeTransportProfile({
    socketOptions: {
      tcpNoDelay: false,
      tcpKeepAlive: { idleSeconds: 30 },
      recvBufferBytes: 65536,
    },
  });
  assert.equal(profile.socketOptions.tcpNoDelay, false);
  assert.equal(profile.socketOptions.tcpKeepAlive.enabled, true);
  assert.equal(profile.socketOptions.tcpKeepAlive.idleSeconds, 30);
  assert.equal(profile.socketOptions.tcpKeepAlive.intervalSeconds, 10);
  assert.equal(profile.socketOptions.recvBufferBytes, 65536);
  assert.equal(profile.socketOptions.sendBufferBytes, null);

  const disabled = normalizeSocketOptions({ tcpKeepAlive: false });
  assert.equal(disabled.tcpKeepAlive.enabled, false);
  assert.equal(disabled.tcpKeepAlive.idleSeconds, DEFAULT_SOCKET_OPTIONS.tcpKeepAlive.idleSeconds);

  assert.throws(() => normalizeSocketOptions({ tcpNoDelay: 'yes' }), ConfigError);
  assert.throws(() => normalizeSocketOptions({ recvBufferBytes: -1 }), ConfigError);
  assert.throws(() => normalizeSocketOptions({ tcpKeepAlive: { probeCount: 0 } }), ConfigError);
});

test('endpoint override inherits cluster defaults field by field', () => {
  const clusterBase = {
    name: 'tls',
    tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', alpnProtocols: ['h2', 'http/1.1'] },
    socketOptions: { tcpNoDelay: true, tcpKeepAlive: { enabled: true, idleSeconds: 60 } },
  };
  const endpointOverride = {
    tls: { minVersion: 'TLSv1.3', alpnProtocols: ['http/1.1'] },
    socketOptions: { tcpNoDelay: false, tcpKeepAlive: { idleSeconds: 15 } },
  };
  const resolved = resolveTransportProfile({
    base: clusterBase,
    override: endpointOverride,
    context: { host: 'b.internal', address: '10.0.0.2:8443' },
  });
  assert.equal(resolved.tls.minVersion, 'TLSv1.3');
  assert.equal(resolved.tls.maxVersion, 'TLSv1.3');
  assert.deepEqual(resolved.tls.alpnProtocols, ['http/1.1']);
  assert.equal(resolved.tls.sni, 'b.internal');
  assert.equal(resolved.socketOptions.tcpNoDelay, false);
  assert.equal(resolved.socketOptions.tcpKeepAlive.idleSeconds, 15);
  assert.equal(resolved.socketOptions.tcpKeepAlive.intervalSeconds, 10);
});

test('raw_buffer transport socket has no TLS identity', () => {
  const profile = normalizeTransportProfile({ name: 'raw_buffer', socketOptions: { reusePort: true } });
  assert.equal(profile.name, 'raw_buffer');
  assert.equal(profile.tls, null);
  assert.equal(profile.socketOptions.reusePort, true);
  assert.throws(() => normalizeTransportProfile({ name: 'custom_socket' }), ConfigError);
});

test('ALPN lists are validated and de-duplicated while preserving order', () => {
  const profile = normalizeTransportProfile({ tls: { alpnProtocols: ['h2', ' h2 ', 'http/1.1'] } });
  assert.deepEqual(profile.tls.alpnProtocols, ['h2', 'http/1.1']);
  assert.throws(() => normalizeTransportProfile({ tls: { alpnProtocols: [] } }), ConfigError);
});
