// Stable reason codes and human-readable (Chinese) explanations for every
// availability check. Codes are part of the report/test contract.

export const REASON = Object.freeze({
  CONNECTION_CLOSED: 'CONNECTION_CLOSED',
  CONNECTION_DRAINING: 'CONNECTION_DRAINING',
  CONNECTION_NOT_READY: 'CONNECTION_NOT_READY',
  ENDPOINT_NOT_FOUND: 'ENDPOINT_NOT_FOUND',
  ENDPOINT_REMOVED: 'ENDPOINT_REMOVED',
  ENDPOINT_DRAINING: 'ENDPOINT_DRAINING',
  ENDPOINT_MIGRATED: 'ENDPOINT_MIGRATED',
  ENDPOINT_ID_MISMATCH: 'ENDPOINT_ID_MISMATCH',
  PROFILE_VERSION_STALE: 'PROFILE_VERSION_STALE',
  LATE_OLD_CONNECTION: 'LATE_OLD_CONNECTION',
  TRANSPORT_SOCKET_MISMATCH: 'TRANSPORT_SOCKET_MISMATCH',
  TLS_VERSION_MISMATCH: 'TLS_VERSION_MISMATCH',
  ALPN_MISMATCH: 'ALPN_MISMATCH',
  SNI_MISMATCH: 'SNI_MISMATCH',
  SOCKET_OPTION_MISMATCH: 'SOCKET_OPTION_MISMATCH',
  PROFILE_FINGERPRINT_MISMATCH: 'PROFILE_FINGERPRINT_MISMATCH',
  POOL_CAPACITY_EXCEEDED: 'POOL_CAPACITY_EXCEEDED',
  STALE_ENDPOINT_EVENT: 'STALE_ENDPOINT_EVENT',
});

export const REASON_TEXT = Object.freeze({
  [REASON.CONNECTION_CLOSED]: '连接已关闭，不能复用',
  [REASON.CONNECTION_DRAINING]: '连接正在排空（drain），不再接受新请求',
  [REASON.CONNECTION_NOT_READY]: '连接仍在建立中，尚未就绪',
  [REASON.ENDPOINT_NOT_FOUND]: '请求指向的 endpoint 在注册表中不存在',
  [REASON.ENDPOINT_REMOVED]: '目标 endpoint 已被下线（removed）',
  [REASON.ENDPOINT_DRAINING]: '目标 endpoint 正在排空，不应分配新流量',
  [REASON.ENDPOINT_MIGRATED]: 'endpoint 已迁移地址，连接仍指向旧地址',
  [REASON.ENDPOINT_ID_MISMATCH]: '连接属于同一 cluster 的另一个 endpoint，属于跨 endpoint 借用',
  [REASON.PROFILE_VERSION_STALE]: '连接基于旧版本 transport socket / TLS / socket option 配置建立',
  [REASON.LATE_OLD_CONNECTION]: '旧连接的注册/就绪事件晚于 endpoint 迁移或配置更新到达',
  [REASON.TRANSPORT_SOCKET_MISMATCH]: 'transport socket 类型不一致（tls 与 raw_buffer）',
  [REASON.TLS_VERSION_MISMATCH]: '连接协商的 TLS 版本与目标 endpoint 启用的版本不一致',
  [REASON.ALPN_MISMATCH]: '连接协商的 ALPN 与目标协议要求不一致，复用会导致协议错位',
  [REASON.SNI_MISMATCH]: '握手发送的 SNI 与目标 endpoint 的 SNI 不一致，证书/路由会错位',
  [REASON.SOCKET_OPTION_MISMATCH]: '连接生效的 socket option 与目标配置不一致',
  [REASON.PROFILE_FINGERPRINT_MISMATCH]: 'transport socket 配置指纹不一致，连接身份不匹配',
  [REASON.POOL_CAPACITY_EXCEEDED]: '连接池容量已满且没有可用连接',
  [REASON.STALE_ENDPOINT_EVENT]: '乱序到达的旧 endpoint 事件被版本守卫拒绝',
});

export function reasonText(code) {
  return REASON_TEXT[code] ?? code;
}
