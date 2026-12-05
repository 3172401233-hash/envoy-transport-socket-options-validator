// Human-readable terminal report rendering for the demo CLI.

import { REASON_TEXT } from './reasons.js';
import { actionText } from './actions.js';
import { shortFingerprint, profileFingerprint } from './fingerprint.js';

const LINE = '─'.repeat(72);
const THICK = '='.repeat(72);

function pad(value, width) {
  return String(value ?? '').padEnd(width);
}

export function formatTextReport(report, { title = '连接复用可用性报告' } = {}) {
  const lines = [];
  lines.push(THICK);
  lines.push(` ${title}`);
  lines.push(` cluster=${report.cluster.id}  policy=${report.policy.initial} -> ${report.policy.current}`);
  lines.push(' 注意：本报告由确定性仿真生成，未建立任何真实 TLS / TCP 连接');
  lines.push(THICK);

  lines.push('');
  lines.push('【Endpoint 与 transport profile】');
  for (const endpoint of report.endpoints) {
    const tls = endpoint.profile?.tls;
    const tlsDesc = tls
      ? `${tls.minVersion}..${tls.maxVersion} ALPN=[${tls.alpnProtocols.join(',')}] SNI=${tls.sni ?? '-'}`
      : 'raw_buffer（无 TLS）';
    lines.push(`  - ${pad(endpoint.id, 8)} ${pad(endpoint.status, 8)} v${endpoint.version} ${endpoint.address ?? '-'}`);
    lines.push(`      fp=${shortFingerprint(endpoint.profile ? profileFingerprint(endpoint.profile) : null)} ${tlsDesc}`);
    if (endpoint.migrations.length > 0) {
      for (const migration of endpoint.migrations) {
        lines.push(`      migration@seq${migration.seq}: ${migration.fromAddress} -> ${migration.toAddress}`);
      }
    }
  }

  lines.push('');
  lines.push('【每次获取连接的可用性决策】');
  for (const decision of report.decisions) {
    const tag = decision.created ? '新建' : decision.reused ? '复用' : '无连接';
    const verdict = decision.usable ? 'USABLE  ' : 'UNUSABLE';
    lines.push(
      `  seq${pad(decision.seq, 2)} ${pad(decision.requestId ?? '-', 8)} -> ${pad(decision.endpointId, 8)} `
      + `[${pad(tag, 4)}] ${pad(decision.selectedConnectionId ?? '-', 12)} ${verdict} policy=${decision.policy}`,
    );
    if (decision.reasonCodes.length > 0) {
      lines.push(`      reasons: ${decision.reasonCodes.join(', ')}`);
      for (const reason of decision.reasons) {
        lines.push(`        · ${reason.code}: ${REASON_TEXT[reason.code] ?? reason.message ?? reason.code}`);
      }
    }
  }

  lines.push('');
  lines.push(`【错误复用】共 ${report.erroneousReuses.length} 次`);
  if (report.erroneousReuses.length === 0) {
    lines.push('  无：所有被复用的连接均通过身份匹配。');
  }
  for (const misuse of report.erroneousReuses) {
    lines.push(`  ! ${misuse.id} seq=${misuse.seq} request=${misuse.requestId} 复用连接=${misuse.connectionId} -> endpoint=${misuse.endpointId}`);
    lines.push(`      mismatch: ${misuse.reasonCodes.join(', ')}`);
  }

  lines.push('');
  lines.push(`【晚到旧连接】共 ${report.staleConnections.length} 个`);
  for (const finding of report.staleConnections) {
    lines.push(`  ! ${finding.id} conn=${finding.connectionId} endpoint=${finding.endpointId} codes=${finding.reasonCodes.join(', ')}`);
  }
  if (report.staleConnections.length === 0) lines.push('  无');

  lines.push('');
  lines.push(`【被拒绝的乱序 endpoint 事件】共 ${report.staleEndpointEvents.length} 条`);
  for (const stale of report.staleEndpointEvents) {
    lines.push(`  ! seq=${stale.seq} ${stale.type} endpoint=${stale.endpointId} version=${stale.version} reason=${stale.reason}`);
  }
  if (report.staleEndpointEvents.length === 0) lines.push('  无');

  lines.push('');
  lines.push(`【恢复动作】共 ${report.actions.length} 项（applied=${report.summary.actionsApplied}）`);
  for (const action of report.actions) {
    const target = action.connectionId ?? action.requestId ?? action.endpointId ?? '';
    lines.push(`  - [${pad(action.status, 8)}] ${pad(action.type, 38)} ${pad(target, 14)} ${actionText(action.type)}`);
  }

  lines.push('');
  lines.push(`【连接池终态】 ${JSON.stringify(report.poolStats)}`);
  lines.push('');
  lines.push('【汇总】');
  for (const [key, value] of Object.entries(report.summary)) {
    lines.push(`  ${pad(key, 26)} ${value}`);
  }
  lines.push(`  ${pad('healthy', 26)} ${report.healthy ? 'YES' : 'NO'}`);
  lines.push(LINE);
  return lines.join('\n');
}
