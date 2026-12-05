import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canonicalJson, profileFingerprint } from '../src/index.js';

test('canonical JSON is key-order independent', () => {
  assert.equal(canonicalJson({ a: 1, b: { y: 2, x: 3 } }), canonicalJson({ b: { x: 3, y: 2 }, a: 1 }));
  assert.notEqual(canonicalJson({ a: 1 }), canonicalJson({ a: 2 }));
});

test('fingerprint is stable and prefixed', () => {
  const profile = { name: 'tls', tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', alpnProtocols: ['h2'], sni: 'a' }, socketOptions: {} };
  const first = profileFingerprint(profile);
  const second = profileFingerprint(JSON.parse(JSON.stringify(profile)));
  assert.match(first, /^fp_[0-9a-f]{16}$/);
  assert.equal(first, second);
});

test('TLS version, ALPN order and socket options change the fingerprint', () => {
  const base = {
    name: 'tls',
    tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', alpnProtocols: ['h2', 'http/1.1'], sni: 'a' },
    socketOptions: { tcpNoDelay: true },
  };
  const tlsChanged = structuredClone(base);
  tlsChanged.tls.maxVersion = 'TLSv1.2';
  const alpnOrderChanged = structuredClone(base);
  alpnOrderChanged.tls.alpnProtocols = ['http/1.1', 'h2'];
  const sniChanged = structuredClone(base);
  sniChanged.tls.sni = 'b';
  const optionsChanged = structuredClone(base);
  optionsChanged.socketOptions.tcpNoDelay = false;

  const baseFp = profileFingerprint(base);
  assert.notEqual(profileFingerprint(tlsChanged), baseFp);
  assert.notEqual(profileFingerprint(alpnOrderChanged), baseFp);
  assert.notEqual(profileFingerprint(sniChanged), baseFp);
  assert.notEqual(profileFingerprint(optionsChanged), baseFp);
});

test('different transport socket kinds produce different fingerprints', () => {
  const tls = { name: 'tls', tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', alpnProtocols: ['h2'], sni: 'a' }, socketOptions: {} };
  const raw = { name: 'raw_buffer', tls: null, socketOptions: {} };
  assert.notEqual(profileFingerprint(tls), profileFingerprint(raw));
});
