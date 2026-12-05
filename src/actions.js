// Recovery action planning. Actions are pure descriptors first; the engine
// records them and optionally executes the containment / remediation steps.

import { REASON } from './reasons.js';

export const ACTION = Object.freeze({
  ENABLE_PROFILE_AWARE_REUSE: 'ENABLE_PROFILE_AWARE_REUSE',
  DRAIN_CONNECTION: 'DRAIN_CONNECTION',
  CLOSE_CONNECTION: 'CLOSE_CONNECTION',
  EVICT_CONNECTION_FROM_POOL: 'EVICT_CONNECTION_FROM_POOL',
  RECONNECT_WITH_TARGET_PROFILE: 'RECONNECT_WITH_TARGET_PROFILE',
  RETRY_REQUEST: 'RETRY_REQUEST',
  REJECT_STALE_ENDPOINT_EVENT: 'REJECT_STALE_ENDPOINT_EVENT',
  CLOSE_STALE_CONNECTION: 'CLOSE_STALE_CONNECTION',
  WAIT_FOR_ENDPOINT: 'WAIT_FOR_ENDPOINT',
});

export const ACTION_TEXT = Object.freeze({
  [ACTION.ENABLE_PROFILE_AWARE_REUSE]: '将连接池切换为按 transport socket 指纹匹配的复用策略',
  [ACTION.DRAIN_CONNECTION]: '将失配连接标记为 draining，阻止新请求进入',
  [ACTION.CLOSE_CONNECTION]: '关闭并从连接池移除失配连接',
  [ACTION.EVICT_CONNECTION_FROM_POOL]: '将连接从连接池索引中驱逐',
  [ACTION.RECONNECT_WITH_TARGET_PROFILE]: '按目标 endpoint 的 TLS/ALPN/SNI/socket option 新建连接',
  [ACTION.RETRY_REQUEST]: '在新连接上重试当前请求',
  [ACTION.REJECT_STALE_ENDPOINT_EVENT]: '拒绝乱序旧 endpoint 事件，保留当前版本配置',
  [ACTION.CLOSE_STALE_CONNECTION]: '关闭晚到的旧代际连接并移出连接池',
  [ACTION.WAIT_FOR_ENDPOINT]: '等待 endpoint 注册或迁移完成后再路由',
});

// Ordering: guard first, then contain the bad connection, then replace/retry.
export function planMismatchActions({ decision, evaluation = null, seq = 0 } = {}) {
  const reasonCodes = evaluation?.reasonCodes ?? decision?.reasonCodes ?? [];
  const actions = [];

  actions.push({
    type: ACTION.ENABLE_PROFILE_AWARE_REUSE,
    seq,
    priority: 5,
    reasonCodes,
    detail: 'cluster-keyed reuse selected a connection whose identity does not match the target profile',
  });

  if (decision?.selectedConnectionId) {
    actions.push({
      type: ACTION.DRAIN_CONNECTION,
      connectionId: decision.selectedConnectionId,
      seq,
      priority: 10,
      reasonCodes,
    });
    actions.push({
      type: ACTION.CLOSE_CONNECTION,
      connectionId: decision.selectedConnectionId,
      seq,
      priority: 20,
      reasonCodes,
    });
  }

  actions.push({
    type: ACTION.RECONNECT_WITH_TARGET_PROFILE,
    clusterId: decision?.clusterId ?? null,
    endpointId: decision?.endpointId ?? null,
    targetPoolKey: decision?.targetPoolKey ?? null,
    targetFingerprint: evaluation?.targetFingerprint ?? null,
    seq,
    priority: 25,
    reasonCodes,
  });

  if (decision?.requestId) {
    actions.push({
      type: ACTION.RETRY_REQUEST,
      requestId: decision.requestId,
      endpointId: decision.endpointId ?? null,
      seq,
      priority: 30,
      reasonCodes,
    });
  }

  return actions.sort((left, right) => left.priority - right.priority);
}

export function planStaleConnectionActions({ finding, seq = 0 } = {}) {
  const connectionId = finding?.connectionId ?? null;
  const reasonCodes = finding?.reasonCodes ?? [REASON.LATE_OLD_CONNECTION];
  return [
    {
      type: ACTION.DRAIN_CONNECTION,
      connectionId,
      seq,
      priority: 10,
      reasonCodes,
    },
    {
      type: ACTION.CLOSE_STALE_CONNECTION,
      connectionId,
      seq,
      priority: 20,
      reasonCodes,
    },
  ];
}

export function actionText(type) {
  return ACTION_TEXT[type] ?? type;
}
