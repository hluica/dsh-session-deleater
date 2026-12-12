# 适配 DSH 0.3.0-rc.1（投影缓存读面与版本门槛）

## 2026-12-12 升级到 0.3.0-rc.1

### 目的与范围

- **问题**：升级到 `0.3.0-rc.1` 后 bundle 因
  `requirements: {"@deepseek-ai/dsh":"~0.2.2-rc.3"}` 被报
  `incompatible-version` 并停用；同时删除预览读取标题所依赖的
  `sessionProjectionCache.cachedSnapshot()` 在 0.3 已被移除（读取门面删除，
  改为活动注册表的零 I/O 读取）。
- **目标**：恢复删除预览的真实标题，并声明正确的 DSH 版本要求；其余私有面
  按 0.3 源码逐项复核。
- **边界**：改 `lib/service.js` 的 `cachedTitle`、`tests/deletion.test.mjs`
  的 ctx 替身与 `package.json`；删除流程、journal、隔离区与媒体清理不变。

### 可行性

- 0.3 的 `SessionProjectionRegistry.getProjectionsFromCache(
  header, keys?, { acceptLowerFormatVersion? })` 返回
  `ProjectionSnapshot | undefined`（`values` / `meta` / `asOfSeq`）。核心的
  `dsh-api-session-controller/src/list.ts` 正是
  `getProjectionsFromCache(header, keys) ?? getProjectionsFromCache(header,
  ['title'], { acceptLowerFormatVersion: true })` 的读法，本轮照抄该模式。
- `sessionProjectionCache.requireTable()` 在 0.3 仍在（`src/index.ts`，标注为
  private，运行时可用），`storageDomain.get('session_projcache').table('sessions')`
  退化路径也仍在；因此 `probeCapabilities()` 的 `cacheTable` / `cacheTombstone`
  不会被这次重构打断，热删除不会因缓存表而 503。
- 其余私有面按 0.3 源码复核：`sessions.store`（`dsh-session-store`）、
  `agents.store` 与 `agents.detachEntered(entry)`（`dsh-agent`，参数是
  AgentEntry，本插件传的正是 `store.get(id)` 的条目）、
  `sessionPersistence.stat/tracker`、`schedule.catalog/edit`、
  `spillStore.root`、`workspaceRegistry` 均仍存在。

### 核心进路

- 选定方案：`cachedTitle(header)` 改读
  `ctx.get('sessionProjections')?.getProjectionsFromCache`；先按
  `summaryKeys()` 读当前格式，失败再回落 `['title']` + 低格式接受，
  与 Session 列表保持一致。保留全部 `try/catch` 与 `undefined` 降级语义。
- 测试替身补 `sessionProjections`（`summaryKeys()` 与
  `getProjectionsFromCache()` 桩），并新增
  `preview.displayTitle === '测试会话'` 断言，防止该读取再次静默退化。
- 版本要求：增加 `engines.dsh: "^0.3.0-rc.1"` 并把 peer 从最窄的
  `~0.2.2-rc.3` 同步为该范围（`0.2.3-rc.*` 这类预发布本来也不满足它）。
  插件版本提升为 `0.1.4`。
- 与预期进路一致；原计划中「若 `requireTable` 消失则降级 tombstone」的分支
  经实测不需要。

### 问题与解决办法

- **实际发现**：`cachedSnapshot` 走可选链，旧调用不会抛错，只会返回
  `undefined`；Host 预览因此把 `displayTitle` 赋成会话 id，而客户端
  `preview?.displayTitle ?? displayTitle ?? sessionId` 会让该 id 优先于 slot
  传入的真实标题——用户在看不清标题的情况下确认不可逆删除。测试替身原先也
  只桩了 `requireTable`，所以这次退化不会被既有用例发现。
- **格式回落的理由**：本插件会删「旧格式写入的会话」，按 header 自身格式读
  通常足够；再加一层 `acceptLowerFormatVersion` 只是与核心列表的既有做法对齐，
  代价可忽略。
- **验证**：`npm test` 4 项通过（含新标题断言）；`npm run build` 全绿。
- **运行期验证（已在本会话完成）**：重新启用后插件管理器返回
  `application: applied`，Host 行 `include:dsh-session-deleater` 为
  `fiberPhase: active`（启动 journal 重放未报错）；客户端
  `conversation.session.header.actions` 的 `session-deleater-header` active；
  `GET /session-deleater/api/health` 已挂载（未授权请求返回 401 而非 404）。
  私有面能力值需由已授权页面读取，建议下次冷启动后用 `/health` 复核
  `capabilities` 是否为全 `true`。
