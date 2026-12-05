#!/usr/bin/env node
// Demo entry point: `npm run demo` (text report) or `npm run demo:json`.

import { runBothPolicies } from './demo-scenario.js';
import { formatTextReport } from '../src/report.js';

const asJson = process.argv.includes('--json');
const reports = runBothPolicies();

if (asJson) {
  process.stdout.write(`${JSON.stringify(reports, null, 2)}\n`);
} else {
  process.stdout.write(formatTextReport(reports.legacyRemediated, {
    title: '场景 A：遗留集群级连接池 + 检测与自动恢复（复现任务描述的错误复用）',
  }));
  process.stdout.write('\n');
  process.stdout.write(formatTextReport(reports.fingerprintGuard, {
    title: '场景 B：transport-socket 指纹感知连接池（正确实现，0 次错误复用）',
  }));
  process.stdout.write('\n');
  const legacy = reports.legacyRemediated.summary;
  const guard = reports.fingerprintGuard.summary;
  const untouched = reports.legacyNoRemediation;
  process.stdout.write('对比结论：\n');
  process.stdout.write(
    `  - 遗留策略（不恢复）：错误复用 ${untouched.erroneousReuses.length} 次，`
      + `首个失配请求结果=${untouched.requestOutcomes[1]?.status ?? 'n/a'}（代理继续复用失配连接）。\n`,
  );
  process.stdout.write(
    `  - 遗留策略 + 自动恢复：错误复用 ${legacy.erroneousReuseCount} 次（被检出并修复），`
      + `未解决误用 ${legacy.unresolvedMisuseCount}，应用恢复动作 ${legacy.actionsApplied} 项。\n`,
  );
  process.stdout.write(
    `  - 指纹感知策略：错误复用 ${guard.erroneousReuseCount} 次，服务请求 ${guard.served}/${guard.requests}。\n`,
  );
  process.stdout.write('\n提醒：以上全部为确定性仿真，未建立真实 TLS 连接。\n');
}
