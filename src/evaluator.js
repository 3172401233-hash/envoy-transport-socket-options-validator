// Per-connection availability evaluation.
//
// Inputs: a SimulatedConnection (what the pooled connection actually is) and a
// target { endpoint, profile, request } (what the current request needs).
// Output: usable flag plus a list of machine-readable reasons with expected /
// actual details. This is the core "compute availability for each connection"
// requirement and is fully deterministic.

import { isDeepStrictEqual } from 'node:util';
import { REASON, REASON_TEXT } from './reasons.js';
import { profileFingerprint } from './fingerprint.js';
import { CONNECTION_STATE, simulateHandshake } from './connection.js';

export function diffSocketOptions(expected = {}, actual = {}) {
  const diffs = [];
  const keys = new Set([...Object.keys(expected ?? {}), ...Object.keys(actual ?? {})]);
  for (const path of keys) {
    const expectedValue = expected?.[path];
    const actualValue = actual?.[path];
    if (isDeepStrictEqual(expectedValue, actualValue)) continue;
    if (path === 'tcpKeepAlive' && isPlainObject(expectedValue) && isPlainObject(actualValue)) {
      const keepAliveKeys = new Set([...Object.keys(expectedValue), ...Object.keys(actualValue)]);
      for (const keepAliveKey of keepAliveKeys) {
        if (!isDeepStrictEqual(expectedValue[keepAliveKey], actualValue[keepAliveKey])) {
          diffs.push({
            path: `tcpKeepAlive.${keepAliveKey}`,
            expected: expectedValue[keepAliveKey] ?? null,
            actual: actualValue[keepAliveKey] ?? null,
          });
        }
      }
    } else {
      diffs.push({ path, expected: expectedValue ?? null, actual: actualValue ?? null });
    }
  }
  return diffs;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function evaluateAvailability(connection, target = {}) {
  const seq = target.seq ?? null;
  const checks = [];
  const reasons = [];

  const check = (checkCode, ok, details = {}, reasonCode = checkCode) => {
    checks.push({ code: checkCode, ok, ...details });
    if (!ok) {
      reasons.push({ code: reasonCode, message: REASON_TEXT[reasonCode] ?? reasonCode, ...details });
    }
  };

  if (!connection) {
    check('CONNECTION_PRESENT', false, {}, REASON.CONNECTION_CLOSED);
    return finalize({ checks, reasons, connectionId: null, targetFingerprint: null, seq });
  }

  switch (connection.state) {
    case CONNECTION_STATE.CLOSED:
      check('CONNECTION_STATE', false, { connectionState: connection.state, closeReason: connection.closeReason }, REASON.CONNECTION_CLOSED);
      break;
    case CONNECTION_STATE.DRAINING:
      check('CONNECTION_STATE', false, {
        connectionState: connection.state,
        drainReason: connection.drainReason,
        inFlight: connection.inFlight,
      }, REASON.CONNECTION_DRAINING);
      break;
    case CONNECTION_STATE.CONNECTING:
      check('CONNECTION_STATE', false, { connectionState: connection.state }, REASON.CONNECTION_NOT_READY);
      break;
    default:
      check('CONNECTION_STATE', true, { connectionState: connection.state, inFlight: connection.inFlight });
  }

  const endpoint = target.endpoint ?? null;
  if (!endpoint) {
    check('ENDPOINT_PRESENT', false, {}, REASON.ENDPOINT_NOT_FOUND);
  } else {
    if (endpoint.status === 'removed') {
      check('ENDPOINT_STATUS', false, { endpointId: endpoint.id, status: endpoint.status }, REASON.ENDPOINT_REMOVED);
    } else if (endpoint.status === 'draining') {
      check('ENDPOINT_STATUS', false, { endpointId: endpoint.id, status: endpoint.status }, REASON.ENDPOINT_DRAINING);
    } else {
      check('ENDPOINT_STATUS', true, { endpointId: endpoint.id, status: endpoint.status });
    }

    if (connection.endpointId !== endpoint.id) {
      check('ENDPOINT_IDENTITY', false, { expected: endpoint.id, actual: connection.endpointId }, REASON.ENDPOINT_ID_MISMATCH);
    } else if (connection.endpointAddress && endpoint.address && connection.endpointAddress !== endpoint.address) {
      check('ENDPOINT_ADDRESS', false, {
        expectedAddress: endpoint.address,
        actualAddress: connection.endpointAddress,
      }, REASON.ENDPOINT_MIGRATED);
    } else {
      check('ENDPOINT_ADDRESS', true, { address: endpoint.address });
    }

    const currentVersion = Number.isInteger(endpoint.version) ? endpoint.version : null;
    const actualVersion = Number.isInteger(connection.profileVersion) ? connection.profileVersion : null;
    if (currentVersion !== null && actualVersion !== null && actualVersion < currentVersion) {
      const arrivedAfterMigration = connection.arrivedSeq !== null
        && endpoint.lastMigrationSeq !== null
        && connection.arrivedSeq > endpoint.lastMigrationSeq;
      check(
        'ENDPOINT_PROFILE_VERSION',
        false,
        {
          expectedVersion: currentVersion,
          actualVersion,
          arrivedSeq: connection.arrivedSeq,
          lastMigrationSeq: endpoint.lastMigrationSeq,
          late: arrivedAfterMigration,
        },
        arrivedAfterMigration ? REASON.LATE_OLD_CONNECTION : REASON.PROFILE_VERSION_STALE,
      );
    } else {
      check('ENDPOINT_PROFILE_VERSION', true, { profileVersion: actualVersion, endpointVersion: currentVersion });
    }
  }

  const profile = target.profile ?? endpoint?.profile ?? null;
  const targetFingerprint = profile ? profileFingerprint(profile) : null;

  if (profile && connection.profile) {
    if (connection.profile.name !== profile.name) {
      check('TRANSPORT_SOCKET_KIND', false, { expected: profile.name, actual: connection.profile.name }, REASON.TRANSPORT_SOCKET_MISMATCH);
    } else {
      check('TRANSPORT_SOCKET_KIND', true, { name: profile.name });
    }

    const expectedHandshake = simulateHandshake(profile, endpoint ?? {});
    const actualHandshake = connection.handshake
      ?? simulateHandshake(connection.profile, { address: connection.endpointAddress, host: connection.endpointHost });

    if (expectedHandshake.transport === 'tls' || actualHandshake.transport === 'tls') {
      if (actualHandshake.tlsVersion !== expectedHandshake.tlsVersion) {
        check('TLS_VERSION', false, { expected: expectedHandshake.tlsVersion, actual: actualHandshake.tlsVersion }, REASON.TLS_VERSION_MISMATCH);
      } else {
        check('TLS_VERSION', true, { tlsVersion: actualHandshake.tlsVersion });
      }

      const requiredAlpn = target.request?.protocol ?? expectedHandshake.alpn;
      if (actualHandshake.alpn !== requiredAlpn) {
        check('ALPN', false, {
          expected: requiredAlpn,
          actual: actualHandshake.alpn,
          requiredBy: target.request?.protocol ? 'request' : 'profile',
        }, REASON.ALPN_MISMATCH);
      } else {
        check('ALPN', true, { alpn: actualHandshake.alpn });
      }

      const requiredSni = target.request?.sni ?? expectedHandshake.sni;
      if (actualHandshake.sni !== requiredSni) {
        check('SNI', false, { expected: requiredSni, actual: actualHandshake.sni }, REASON.SNI_MISMATCH);
      } else {
        check('SNI', true, { sni: actualHandshake.sni });
      }
    } else {
      check('TLS_IDENTITY', true, { transport: 'raw_buffer' });
    }

    const optionDiffs = diffSocketOptions(profile.socketOptions ?? {}, connection.socketOptions ?? connection.profile?.socketOptions ?? {});
    if (optionDiffs.length > 0) {
      check('SOCKET_OPTIONS', false, { diffs: optionDiffs }, REASON.SOCKET_OPTION_MISMATCH);
    } else {
      check('SOCKET_OPTIONS', true, { diffCount: 0 });
    }

    const fingerprintMatch = connection.fingerprint === targetFingerprint;
    check('PROFILE_FINGERPRINT', fingerprintMatch, {
      expectedFingerprint: targetFingerprint,
      actualFingerprint: connection.fingerprint,
    }, REASON.PROFILE_FINGERPRINT_MISMATCH);
  }

  return finalize({ checks, reasons, connectionId: connection.id, targetFingerprint, seq });
}

function finalize({ checks, reasons, connectionId, targetFingerprint, seq }) {
  return {
    usable: reasons.length === 0,
    connectionId,
    targetFingerprint,
    fingerprintMatch: !reasons.some((reason) => reason.code === REASON.PROFILE_FINGERPRINT_MISMATCH),
    checks,
    reasons,
    reasonCodes: reasons.map((reason) => reason.code),
    seq,
  };
}
