import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  SimulationEngine,
  REASON,
  ACTION,
} from '../src/index.js';
import {
  clusterConfig,
  createDemoSteps,
  runDemo,
  runBothPolicies,
} from '../examples/demo-scenario.js';

test('legacy cluster pool reproduces ALPN/SNI/TLS mismatch reuse with recovery', () => {
  const report = runDemo({ policy: 'cluster', autoRemediate: true });

  assert.equal(report.summary.erroneousReuseCount, 1);
  const misuse = report.erroneousReuses[0];
  assert.equal(misuse.requestId, 'req-2');
  assert.equal(misuse.endpointId, 'ep-b');
  for (const code of [
    REASON.TLS_VERSION_MISMATCH,
    REASON.ALPN_MISMATCH,
    REASON.SNI_MISMATCH,
    REASON.SOCKET_OPTION_MISMATCH,
    REASON.ENDPOINT_ID_MISMATCH,
  ]) {
    assert.ok(misuse.reasonCodes.includes(code), `missing ${code}`);
  }

  const req2 = report.requestOutcomes.find((outcome) => outcome.requestId === 'req-2');
  assert.equal(req2.status, 'served');
  assert.equal(req2.attempts.length, 2, 'req-2 should retry once after remediation');
  assert.equal(req2.attempts[0].reused, true);
  assert.equal(req2.attempts[0].usable, false);
  assert.equal(req2.attempts[1].reused, false);
  assert.equal(req2.attempts[1].created, true);
  assert.equal(req2.attempts[1].usable, true);
  assert.notEqual(req2.connectionId, misuse.connectionId);

  const actionTypes = report.actions.map((action) => action.type);
  assert.ok(actionTypes.includes(ACTION.ENABLE_PROFILE_AWARE_REUSE));
  assert.ok(actionTypes.includes(ACTION.DRAIN_CONNECTION));
  assert.ok(actionTypes.includes(ACTION.CLOSE_CONNECTION));
  assert.ok(actionTypes.includes(ACTION.RECONNECT_WITH_TARGET_PROFILE));
  assert.ok(actionTypes.includes(ACTION.RETRY_REQUEST));

  const closeBad = report.actions.find(
    (action) => action.type === ACTION.CLOSE_CONNECTION && action.connectionId === misuse.connectionId,
  );
  assert.equal(closeBad.status, 'applied');
  assert.equal(report.summary.unresolvedMisuseCount, 0);
  assert.equal(report.summary.served, 5);
});

test('fingerprint guard run never records an erroneous reuse', () => {
  const report = runDemo({ policy: 'fingerprint', autoRemediate: true });
  assert.equal(report.summary.erroneousReuseCount, 0);
  assert.equal(report.healthy, true);
  assert.equal(report.summary.served, 5);
  for (const outcome of report.requestOutcomes) {
    assert.equal(outcome.status, 'served');
    for (const decision of outcome.attempts) {
      if (decision.reused) assert.equal(decision.usable, true);
    }
  }
});

test('late old connection after endpoint migration is detected and closed', () => {
  const report = runDemo({ policy: 'fingerprint', autoRemediate: true });
  assert.equal(report.staleConnections.length, 1);
  const stale = report.staleConnections[0];
  assert.equal(stale.connectionId, 'conn-late-ep-a');
  assert.ok(stale.reasonCodes.includes(REASON.LATE_OLD_CONNECTION));
  assert.ok(stale.reasonCodes.includes(REASON.ENDPOINT_MIGRATED));
  assert.ok(stale.reasonCodes.includes(REASON.TLS_VERSION_MISMATCH));

  const closeAction = report.actions.find(
    (action) => action.type === ACTION.CLOSE_STALE_CONNECTION && action.connectionId === 'conn-late-ep-a',
  );
  assert.equal(closeAction.status, 'applied');
  assert.equal(report.poolStats.closedCount, 1);
  assert.equal(report.connections.find((conn) => conn.id === 'conn-late-ep-a'), undefined);
});

test('out-of-order stale endpoint event is rejected by version guard', () => {
  const report = runDemo({ policy: 'cluster', autoRemediate: true });
  assert.equal(report.staleEndpointEvents.length, 1);
  const staleEvent = report.staleEndpointEvents[0];
  assert.equal(staleEvent.type, 'endpoint.upsert');
  assert.equal(staleEvent.version, 1);
  assert.match(staleEvent.reason, /older than applied version 2/);

  const epA = report.endpoints.find((endpoint) => endpoint.id === 'ep-a');
  assert.equal(epA.version, 2);
  assert.equal(epA.address, '10.10.0.21:8443');
});

test('without remediation the legacy proxy keeps reusing the mismatched connection', () => {
  const reports = runBothPolicies();
  const untouched = reports.legacyNoRemediation;
  assert.ok(untouched.erroneousReuses.length >= 2, 'the buggy pool keeps selecting the bad connection');
  for (const misuse of untouched.erroneousReuses) {
    assert.ok(misuse.reasonCodes.includes(REASON.ALPN_MISMATCH)
      || misuse.reasonCodes.includes(REASON.ENDPOINT_MIGRATED));
  }
  const req2 = untouched.requestOutcomes.find((outcome) => outcome.requestId === 'req-2');
  assert.equal(req2.status, 'continued-on-mismatch');
  assert.equal(req2.attempts.length, 1);

  // The bad connection was released back to the pool instead of closed.
  const badConn = untouched.connections.find((conn) => conn.id === untouched.erroneousReuses[0].connectionId);
  assert.ok(badConn, 'mismatched connection remains in the pool');
  assert.notEqual(badConn.state, 'closed');

  // Recovery actions were planned but not executed.
  const closeActions = untouched.actions.filter((action) => action.type === ACTION.CLOSE_CONNECTION);
  assert.ok(closeActions.length > 0);
  assert.ok(closeActions.every((action) => action.status === 'planned'));
});

test('report is JSON-serializable and contains the requested input surfaces', () => {
  const report = runDemo({ policy: 'cluster', autoRemediate: true });
  const json = JSON.stringify(report);
  assert.equal(typeof json, 'string');
  const parsed = JSON.parse(json);
  assert.equal(parsed.meta.simulationOnly, true);
  assert.equal(parsed.meta.realTlsEstablished, false);
  assert.ok(parsed.cluster.transportSocket.tls);
  assert.ok(parsed.endpoints.length === 2);
  assert.ok(parsed.decisions.some((decision) => decision.reasonCodes.includes(REASON.SNI_MISMATCH)));
  assert.ok(parsed.actions.some((action) => action.type === ACTION.RETRY_REQUEST));
});

test('engine rejects construction without a cluster id and unknown steps throw', () => {
  assert.throws(() => new SimulationEngine({}), /cluster.id/);
  const engine = new SimulationEngine({ cluster: clusterConfig, policy: 'fingerprint' });
  assert.throws(() => engine.run([{ kind: 'mystery' }]), /unknown script step/);
});

test('createDemoSteps returns the full event/request script in order', () => {
  const steps = createDemoSteps();
  const kinds = steps.map((step) => step.kind);
  assert.deepEqual(kinds, [
    'event', 'event', 'request', 'request', 'request',
    'event', 'event', 'event', 'request', 'request',
  ]);
});
