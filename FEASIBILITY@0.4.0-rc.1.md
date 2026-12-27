# 适配 DSH 0.4.0-rc.1（版本门槛、服务键与会话停止请求）

## 2026-12-27 升级适配（v0.1.6）

### 目的与范围

- **问题**：DSH 升级到 `0.4.0-rc.1` 后，本 bundle 因 `engines.dsh: ^0.3.0-rc.1` 不匹配而被 `incompatible-version` 拒绝；同时 `workspace/session-stop` 的请求改为 `{ sessionIds }`。
- **范围**：版本范围；Host 注入键；`workspace/session-stop` 发送载荷；host-contract 与删除测试断言；注释与 README。删除范围、预览、媒体清理与 HTTP 参数不变。

### 可行性

- 安装的 `@deepseek-ai/dsh` 清单版本为 `0.4.0-rc.1`；0.4 安装的 `@deepseek-ai/dsh-workspace/lib/index.js` 在归档与永久删除路径都以 `{ sessionIds }` 派发 `workspace/session-stop`（与《综合更新指南》§3.2 一致）；`workspace/session-activity` 仍使用 `{ sessionId }`。
- 《综合更新指南》§5.1 要求迁移 `connection.authentication`；本插件未使用工作区环境、定时任务、Workspace Files、sessionSearch、Forge、PTC 等其余迁移项。

### 核心进路

- `package.json`：`engines.dsh` 与 `peerDependencies["@deepseek-ai/dsh"]` 改为 `^0.4.0-rc.1`，插件版本提升为 `0.1.6`。
- `index.js`：模块级 `inject` 中 `connection.authentication` 改为 `connection:authentication`，同步注释。
- `lib/service.js`：`stopTarget(target)` 的停止事件改为 `ctx.parallel('workspace/session-stop', { sessionIds: [id] })`，每个目标仍发送单元素列表。
- `scripts/host-contract.mjs`：必须注入数组断言加入新键；`tests/deletion.test.mjs` 的三个场景记录并断言停止请求载荷为 `{ sessionIds: [id] }`。
- README：版本契约、文件说明与 Harness 版本声明同步。

### 问题与解决办法

- 原测试的 `parallel()` 是空实现，无法发现字段改名；已改为记录停止请求并在冷删除、热删除与媒体清理测试中断言。
- `npm run verify` 全绿（Host 契约探针与 `node --test tests/*.test.mjs`）；验证前清理了系统自动重建的 `.DS_Store`。`plugin_manager.list_bundles` 显示本 bundle 为 `enabled: true` 且无 `error`。
- **运行期验证（2026-12-27 重启后）**：`plugin_manager.list_plugins` 中 `include:dsh-session-deleater` 为 `enabled: true`、`fiberPhase: active`、无错误；`list_bundles` 中本 bundle 版本 `0.1.6`、`enabled: true`、`error: null`；`/session-deleater/api/health` 探测返回 `401 unauthorized`；用户确认 UI 无错误。未实际执行破坏性删除操作，停止请求的新载荷由测试覆盖。
