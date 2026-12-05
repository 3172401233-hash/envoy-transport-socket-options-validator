# envoy-transport-socket-options-validator

针对 Envoy/代理场景的 **transport socket 连接复用可用性仿真与校验器**（Node.js 24.16.0，零依赖，纯 ESM）。

> **重要：本项目不建立任何真实 TLS 连接，也不打开真实 TCP socket。**
> 所有“握手结果”（TLS 版本 / ALPN / SNI）都是由输入配置做的确定性投影；代码只使用 `node:crypto` 计算配置指纹、`node:test` 跑测试。源码中没有 `node:tls` / `node:net` 的导入。它是一个可嵌入代理控制面/测试流水线的决策模型与回归工具，而不是 TLS 客户端。

## 解决的问题

同一个 cluster 的 transport socket 在不同 endpoint 上可能启用不同的 TLS 版本、ALPN、SNI 和 socket option。若连接池只按 cluster 聚合（遗留行为），一个到 `ep-a`（TLS 1.2 / `h2` / SNI `a.internal`）的空闲连接可能被拿去服务路由到 `ep-b`（TLS 1.3 / `http/1.1` / SNI `b.internal`）的请求：

- 复用后 ALPN 与请求协议不匹配（`h2` vs `http/1.1`）；
- SNI 与目标 endpoint 不匹配（证书、虚拟主机、路由全部错位）；
- TLS 版本范围/协商结果与目标配置不一致；
- `tcpNoDelay`、keepalive、缓冲区等 socket option 生效值不一致；
- endpoint 迁移后连接仍指向旧地址；
- 旧连接的注册/就绪事件晚于迁移到达，被错误地放回池中。

本工具把上述输入建模为纯数据，对**每一次连接获取**计算可用性，输出结构化的**错误复用记录**与**恢复动作**，并用 `node:test` 锁定 TLS 差异与连接池行为。

## 快速开始

```bash
node -v          # 期望 v24.16.0（代码兼容 Node >= 20）
npm test         # 运行 node:test 全套（42 个用例）
npm run demo     # 运行内置场景，打印中文文本报告（遗留错误复用 + 自动恢复 vs 指纹感知策略）
npm run demo:json
```

无需 `npm install`（没有第三方依赖）。

## 输入模型

| 输入面 | 位置 | 说明 |
| --- | --- | --- |
| Transport socket | `cluster.transportSocket.name` | `tls`（默认）或 `raw_buffer`；完整 profile 经 `normalizeTransportProfile` 归一化 |
| TLS | `transportSocket.tls.minVersion/maxVersion` | 支持 `TLSv1.0..TLSv1.3` 与 `TLS1.2`、`tls1_3`、`TLS13` 等别名；校验 min ≤ max |
| ALPN | `tls.alpnProtocols`，请求级 `request.protocol` | 有序偏好列表（顺序参与指纹）；请求可覆盖期望协议 |
| SNI | `tls.sni` → `endpoint.host` → `endpoint.address` 主机名；`request.sni` 可覆盖 | 支持 `host:port` 与 `[ipv6]:port` |
| Socket option | `transportSocket.socketOptions` | `tcpNoDelay`、`tcpKeepAlive{enabled,idleSeconds,intervalSeconds,probeCount}`、`tcpFastOpen`、`reuseAddress`、`reusePort`、`recvBufferBytes`、`sendBufferBytes`、`userTimeoutMs` |
| 连接池 | `ConnectionPool({ policy, maxConnectionsPerCluster })` | `policy: "fingerprint"`（安全）或 `"cluster"`（复现遗留 bug） |
| Endpoint 事件 | `EndpointRegistry.applyEvent(event, seq)` / `engine.applyEvent(event)` | `endpoint.upsert`、`endpoint.profile-updated`、`endpoint.migrated`、`endpoint.removed`、`endpoint.drain`、`connection.registered` |

选项默认值在 `src/defaults.js` 集中定义：未提供的字段递归回落到 cluster 基线与内置默认值（例如 TLS 默认 `TLSv1.2..TLSv1.3`、ALPN 默认 `['h2','http/1.1']`、`tcpNoDelay=true`、keepalive `60s/10s/3`）。endpoint 的部分覆盖通过 `resolveTransportProfile({ base, override, context })` 与 cluster 配置逐层合并。

## 判定流程

1. **归一化**：合并默认值与 cluster/endpoint 覆盖，得到规范化 profile。
2. **指纹**：`profileFingerprint(profile)` 对键排序后的 canonical JSON 取 SHA-256 前缀；指纹是连接身份与池键的一部分（`cluster::endpoint::fingerprint`）。
3. **握手投影**：`simulateHandshake(profile, endpoint)` 确定性地给出连接身份 `{ transport, tlsVersion, alpn, sni }`（TLS 取启用的最高版本，ALPN 取首选 token）。
4. **逐连接评估**：`evaluateAvailability(connection, { endpoint, profile, request, seq })` 依次检查连接状态、endpoint 状态/身份/地址/代际、transport 类型、TLS、ALPN、SNI、socket option 深差异、配置指纹，返回 `usable` 与带 `expected/actual/diffs` 的原因列表。
5. **池选择**：
   - `fingerprint`：只在 `usable` 候选中按最近使用排序复用；无匹配则按目标 profile 新建连接。
   - `cluster`：只按 cluster 取最近使用的空闲连接（遗留行为）；引擎仍对选择结果做评估并记录错误复用。
6. **事件时序**：引擎维护单调逻辑序号 `seq`；endpoint 带 `version` 守卫，旧版本事件（如迁移后晚到的 v1 upsert）被拒绝并记录 `STALE_VERSION`；`connection.registered` 携带旧 `profileVersion`/旧地址与 `arrivedSeq`，若晚于 `lastMigrationSeq` 则标记 `LATE_OLD_CONNECTION`。
7. **恢复动作**：`planMismatchActions` / `planStaleConnectionActions` 生成有序动作，引擎可执行（`autoRemediate`）或仅输出计划：
   - `ENABLE_PROFILE_AWARE_REUSE`：切换到指纹感知池；
   - `DRAIN_CONNECTION` / `CLOSE_CONNECTION` / `CLOSE_STALE_CONNECTION` / `EVICT_CONNECTION_FROM_POOL`：隔离并移除失配/晚到连接；
   - `RECONNECT_WITH_TARGET_PROFILE`：按目标身份新建连接；
   - `RETRY_REQUEST`：在正确连接上重试；
   - `REJECT_STALE_ENDPOINT_EVENT`：拒绝乱序旧事件；`WAIT_FOR_ENDPOINT`：等待 endpoint 就绪。

## 可用性原因码

| 代码 | 含义 |
| --- | --- |
| `CONNECTION_CLOSED` / `CONNECTION_DRAINING` / `CONNECTION_NOT_READY` | 连接生命周期不可复用 |
| `ENDPOINT_NOT_FOUND` / `ENDPOINT_REMOVED` / `ENDPOINT_DRAINING` | 目标 endpoint 不可路由 |
| `ENDPOINT_ID_MISMATCH` | 连接属于同 cluster 的另一个 endpoint（跨 endpoint 借用） |
| `ENDPOINT_MIGRATED` | 同 endpoint id 但地址已迁移 |
| `PROFILE_VERSION_STALE` / `LATE_OLD_CONNECTION` | 连接基于旧配置；旧连接事件晚于迁移到达 |
| `TRANSPORT_SOCKET_MISMATCH` | `tls` 与 `raw_buffer` 类型不一致 |
| `TLS_VERSION_MISMATCH` | TLS 版本不一致（详情含 expected/actual） |
| `ALPN_MISMATCH` | ALPN 不一致（区分 profile 选择与 request 强制协议） |
| `SNI_MISMATCH` | SNI 不一致 |
| `SOCKET_OPTION_MISMATCH` | socket option 深比较差异（含 `tcpKeepAlive.*` 路径） |
| `PROFILE_FINGERPRINT_MISMATCH` | 完整配置指纹不一致（保守复用键） |
| `POOL_CAPACITY_EXCEEDED` | 池容量满且无可用候选 |
| `STALE_ENDPOINT_EVENT` | 乱序旧 endpoint 事件被版本守卫拒绝 |

## 编程用法

```js
import { SimulationEngine } from './src/index.js';

const engine = new SimulationEngine({
  cluster: {
    id: 'payments',
    transportSocket: {
      tls: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3', alpnProtocols: ['h2', 'http/1.1'] },
      socketOptions: { tcpNoDelay: true },
    },
  },
  policy: 'cluster',        // 复现遗留 bug；生产守卫用 'fingerprint'
  autoRemediate: true,       // 检出后执行 drain/close/切换策略/重试
});

engine.applyEvent({ type: 'endpoint.upsert', version: 1, endpoint: {
  id: 'ep-a', clusterId: 'payments', address: '10.0.0.11:8443', host: 'a.internal',
  profile: { tls: { maxVersion: 'TLSv1.2', alpnProtocols: ['h2'], sni: 'a.internal' } },
} });

engine.submitRequest({ id: 'r1', endpointId: 'ep-a', protocol: 'h2' });
const report = engine.report();

console.log(report.erroneousReuses); // 结构化错误复用（原因 + expected/actual）
console.log(report.actions);         // 恢复动作及 applied/planned 状态
console.log(report.summary);         // 计数与 healthy 标志
```

也可以不经过引擎，直接组合 `EndpointRegistry` + `ConnectionPool` + `evaluateAvailability` 嵌入已有代理。

## 内置场景输出（摘要）

`npm run demo` 会运行三组对照：

- **遗留策略 + 不恢复**：`req-2` 起连续 4 次错误复用（TLS/ALPN/SNI/option 全失配，以及迁移后旧连接复用），请求状态为 `continued-on-mismatch`，直观复现“代理继续把请求复用在该连接上”。
- **遗留策略 + 自动恢复**：首次失配即记录 1 次错误复用，执行策略切换、drain/close 失配连接、按 `ep-b` 指纹新建并重试，5/5 请求成功，`unresolvedMisuseCount=0`。
- **指纹感知策略**：0 次错误复用，5/5 成功；晚到的 `conn-late-ep-a` 被识别为 `LATE_OLD_CONNECTION` 并关闭；迁移后晚到的 v1 `endpoint.upsert` 被版本守卫拒绝。

## 项目结构

```
src/
  defaults.js            # 默认值、TLS/ALPN/SNI/socket option 归一化与校验
  fingerprint.js         # canonical JSON 与配置指纹
  reasons.js              # 原因码与中文说明
  connection.js           # 仿真连接状态机 + 确定性握手投影 + 旧连接恢复
  endpoint-registry.js   # endpoint 注册表、版本守卫、迁移/上下线事件
  evaluator.js           # evaluateAvailability：每次连接可用性与差异详情
  pool.js                 # ConnectionPool：fingerprint / cluster 两种选择策略
  actions.js              # 错误复用与晚到连接的恢复动作规划
  engine.js               # SimulationEngine：脚本编排、错误复用记录、动作执行、报告
  report.js               # 终端中文文本报告
  index.js                # 公共 API 导出
examples/
  demo-scenario.js        # 任务场景的声明式输入与三种对照运行
  scenario.js             # `npm run demo` / `--json` 入口
test/
  defaults.test.js       # 选项默认值、别名、合并、校验
  fingerprint.test.js    # 指纹稳定性与差异敏感性
  evaluator.test.js      # TLS/ALPN/SNI/socket option/迁移/晚到判定
  pool.test.js           # 连接池复用、淘汰、drain、容量、策略切换
  endpoint-events.test.js
  engine-scenario.test.js # 端到端错误复用、恢复链、晚到事件、不恢复对照
```

## 测试

```bash
npm test
```

42 个 `node:test` 用例全部通过，覆盖：

- TLS 版本差异（`TLSv1.2` vs `TLSv1.3`、版本范围校验、别名）；
- ALPN 与 SNI 不匹配的 expected/actual 细节、请求级协议覆盖；
- socket option 嵌套差异与默认值合并；
- 连接池匹配复用、跨 endpoint 借用、LRU 选择、drain/close、容量上限、运行时策略切换；
- endpoint 迁移、版本守卫拒绝乱序事件、旧连接晚到；
- 端到端错误复用计数、恢复动作链与重试结果、JSON 可序列化。

## 与真实代理的关系

本仓库是**决策模型与回归测试层**：它定义了“连接身份必须包含哪些 transport socket 维度”以及“何时必须拒绝复用/触发恢复”。接入真实实现时，可以把 `evaluateAvailability` 的判定映射为连接池获取前的守卫：池键使用 `profileFingerprint`（或等价的 TLS 版本 + ALPN + SNI + socket option 规范化元组），在 endpoint 事件版本变化时 drain 旧代际连接，并对晚到的注册事件做代际校验。仿真层不替代真实 TLS 握手与证书校验，真实环境仍需使用 `node:tls`/代理自身的 transport 栈完成握手与验证。

## License

MIT
