// Canonical serialization + stable fingerprints for transport socket profiles.
// The fingerprint is the pool identity key: two connections may only be shared
// when their normalized profiles produce the same fingerprint.

import { createHash } from 'node:crypto';

function canonicalReplacer(_key, value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = value[key];
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(value, canonicalReplacer);
}

export function profileFingerprint(profile) {
  if (profile === null || profile === undefined) return 'fp_null';
  const digest = createHash('sha256').update(canonicalJson(profile)).digest('hex');
  return `fp_${digest.slice(0, 16)}`;
}

export function shortFingerprint(fingerprint) {
  return typeof fingerprint === 'string' && fingerprint.startsWith('fp_')
    ? fingerprint.slice(0, 10)
    : fingerprint;
}
