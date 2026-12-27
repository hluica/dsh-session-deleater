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

# 原生删除迁移与私有面公开化（一次性更新计划）

## 2026-12-27 公开方法替换与完整迁移方案（仅计划）

### 目的与范围

- **问题**：插件使用了 DSH 的私有方法、内部字段和直接文件删除路径；0.4.0-rc.1 已提供原生删除及部分公开替身，但原生自身也有覆盖不到的崩溃恢复与插件数据清理职责。
- **目标**：在**一次插件更新**内，把所有存在公开替身的内部调用迁移到公开 API；确实不存在安全公开替代的路径缩到最小的 fail-closed 后备，且不降低原有安全要求。
- **必须保持的原始安全要求**：确认后才有写动作；身份、目录归属、生命周期与存活状态先验证；不能误删其他会话；并发写者必须被跨进程锁挡住；删除不可见后才报告成功；缓存/媒体/计划任务/客户端状态与日志最终一致；进程在任一点崩溃后能够依据日志幂等恢复；共享附件与其他会话引用仍保留；不删 provider、导出、备份或工作区文件。
- **范围**：Host 删除引擎、缓存清理、Workspace 清理、live 释放、journal/恢复、预览与 Client 提示、测试和 README。本轮只写计划，不改代码、不改版本、不提交。

### 可行性

- **原生分两层**。持久化层 `reserveDeletion(id)` 取得进程内写 claim 和内核写锁；`reservation.delete()` 将会话目录重命名为同项目目录下的 `~deleting-*` 残留，清除内存/header 缓存并发出 `session-persistence/flush`，释放锁后删除残留。WorkspaceRegistry 负责把根及 `subagent`/`side` 后代组成删除集、停止、逐成员取得 reservation、后代优先删除、清理 Workspace header/成员/pin/archive，并发出 `workspace/session-deleted`。这部分可整体替换插件的直接 `rename`/`rm` 与手工 Workspace 清理。
- **HTTP 准入、`sessionPersistence.stat/list/open/reserveDeletion`、`workspaceRegistry.deleteSession`/list/unpin/unarchive、Workspace 实体方法、schedule catalog/edit、Client 的 `sessions.list`/`refresh`、`workspaces.list`、`uiWorkspace` 方法与三个 Slot 都是对外声明的接口**，继续使用，不属于待清除的私有面。
- **逐项替换与保留结论**：

| 当前内部调用 | 公开替身 | 结论 |
|---|---|---|
| 直接 `rename`/`rm` 会话目录、自行算级联集 | `workspaceRegistry.deleteSession(rootId)`，底层 `sessionPersistence.reserveDeletion` | 全部新路径替换；新路径不再直接删除会话目录 |
| 手工遍历 Workspace 执行 detach/pin/archive 清理 | 原生成功路径已负责；崩溃后的补偿用公开 `Workspace.detachSession`、`workspaceRegistry.unpinSession/unarchiveSession` | 替换；正常成功不重复写注册表 |
| `sessionProjectionCache.requireTable()` | `ctx.get('storageDomain').get('session_projcache').table('sessions')`；`DomainFacility.get`、`Domain.table`、`KvTable.get/delete` 均为公开方法（`get` 文档定位为 diagnostic surface） | 替换；不再读取缓存服务的 TypeScript private 方法 |
| 覆写 `table.put` 安装内存 tombstone | `ctx.on('domain/changed', …)` 公开事件 + 同一公开表句柄的 `delete`：发现受保护 key 被再次 `put` 且 lifecycle 匹配即再次删除，TTL 与原实现一致 | 替换；延时写会被撤销，不再 monkey-patch 第三方对象 |
| `sessionProjections.getProjectionsFromCache()`/`summaryKeys()` | 已是公开方法 | 保持 |
| `sessions.store.get(...).detach()`、`agents.store.get(...)`、`agents.detachEntered(...)`、`sessionPersistence.tracker.writers/openHandles` 与 writer `close()` | **0.4.0-rc.1 没有公开的按 ID 释放 live 根 Agent、获取其 `AgentHandle`、关闭其写句柄或 detach Session 的接口**；`workspace/session-stop` 只让根 Agent `cancel`，不释放其写句柄 | 仅保留为 live 后备桥；不用于冷会话、不做文件删除 |
| `spillStore.root`、附件/上传索引/缓存文件的磁盘布局、Client localStorage 键 | 没有对应的高层公开删除接口；`LocalSpillStore.root` 是其公开字段，但不在抽象 spill 服务上 | 不属于私有方法替换；保持能力探针与数据格式契约，不冒充公开方法 |

- **不能公开化替代的部分**：普通 live 根会话若直接调用原生 `deleteSession()`，`dsh-agent` 的 stop 监听器只调用 `agent.cancel({ kind: 'user' })`，写 claim/内核锁仍由当前进程持有，reservation 会失败。`AgentHandle.dispose()` 只在创建/恢复的返回对象上提供，插件按 ID 取不到；`agent.ctx.fiber` 也不是公开的 Agent 释放通道。因此要保留“可删除 live 根”这项既有功能，就必须保留一个很窄的私有释放桥。若要求零私有调用，则只能取消 live 删除功能或等待上游公开释放 API，二者必选其一。
- **原生不能接管的安全职责**：原生不清投影缓存、附件/上传索引、localStorage，也不按 secure 模式清理暂停/结束的计划任务；当前源码中 `workspace/session-deleted` 没有消费者，stop 阶段只移除 active 计划任务。WorkspaceRegistry 文档明确不恢复进程中断造成的 registry/owner 清理。由此必须保留插件 journal 与启动恢复。
- **新路径不保留“直接删除”后备**：能力不足时拒绝删除，不再退回绕过锁的旧实现。旧版本已经写入 journal 的中央隔离区/待恢复条目仍需兼容读取与清除；这属于升级恢复，不是新路径后备。

### 核心进路

- **选定方案：一次更新内将全部新删除请求统一为“原生提交 + 插件事务收尾”。** 删除日志和 Workspace 注册表只走 `workspaceRegistry.deleteSession(rootId)`；只有普通 live 根释放保留极小私有桥，其余私有调用全部替换或退役。
- **启动前能力门禁**：必须存在可用的原生 `deleteSession`、`reserveDeletion`、`capabilities().delete === true`、公开缓存域句柄与 `domain/changed` 事件；需要释放 live 根时还必须有私有释放桥。门禁在预览阶段给出 `canDelete`；不满足时返回明确的 503，不在处理中降级到直接文件删除。预览与删除使用同一判定函数，避免“预览可删、提交时换路径”。
- **删除契约收敛**：
  - 按上游规则只允许删除根，或创建者已不存在的子会话；父会话仍存在时拒绝 `subagent` 直删。删除根时显示并执行 `subagent` 与 `side` 两类的级联数量。该策略删除了绕过原生保护的第二路径，实施时同步 UI 文案与 README，并作为行为变更提升插件版本（建议 `0.2.0`）。
  - 保留既有 HTTP 与成功/部分失败字段；新路径不再产生中央隔离目录，`quarantinePath` 仅兼容旧 journal，不伪造新值。主动失败信息至少区分：不支持、仍被写者占用、部分删除、缓存/媒体/计划任务收尾未完成。
- **一次更新内的统一事务顺序**：
  1. 预检并写 journal。新版记录根、预期的 `subagent`+`side` 目标、header 生命周期、secure 模式预读的附件 ID 和阶段；保留目录归属/符号链接校验。旧 journal 条目继续按旧语义恢复。
  2. 在停止任何会话之前安装公开 `domain/changed` 缓存守卫，并确认公开缓存域句柄可用。这修复当前 tombstone 晚于 stop 的窗口。
  3. 通过公开 API 停止并复核活动：`agents.get`/`list`、`agent.cancel`/`whenIdle`、整组 `workspace/session-stop`、`workspace/session-activity`。不把停止成功交给原生兜底，因为原生会记录监听器失败后继续。对仍有写者的场景先拒绝或明确返回忙碌。
  4. 仅当公开 stop 后仍有 live 目标时，先确认全部私有桥能力存在；用公开 `sessions.flush(session)` 尝试物化原未落盘会话，并逐个确认已有持久化历史（不能确认则不进入删除），再调用唯一的 live 释放桥移除剩余 live 注册并关闭其写句柄。Managed 子会话优先由 `workspace/session-stop` 的公开提供者释放，桥只处理无公开释放者的残留。预释放失败则不进入删除；预释放成功但随后原生失败时日志仍在，可从磁盘重新打开。
  5. 调用原生 `workspaceRegistry.deleteSession(rootId)`。原生重新计算目标集（含 `side`）、取得全部成员 reservation、后代优先删除、发出 flush 通知并清理 Workspace。它是唯一持久化删除提交点；不再调用插件 `rename`、`rm` 会话目录。
  6. 原生成功后对涉及的项目目录追加 `fsync`，将实际 gone 集合写回 journal，再进入收尾。原生若抛部分失败，以实际存在性为准，绝不回滚已不存在成员，也不把整个操作报成功。
  7. 幂等提交后收尾：用公开缓存表删除 gone ID 的缓存并保留守卫撤销迟到写；secure 模式删除全部剩余计划任务引用；在没有 live 会话时按原引用扫描规则清理媒体；冷会话删除补发既有 `api-session/removed` 并刷新 Client；最后由 UI 清 localStorage 与导航。正常成功不再执行插件手工 Workspace 清理、`sessions.store` detach 或 writer 遍历。
- **崩溃恢复按真实状态推进，不按“调用过哪一步”猜**：对每个 journal 目标用公开 `stat/list` 判断是否仍在。仍存在且满足新门禁时再次调用原生（根已消失则逐个处理仍可删的剩余会话）；已消失则只做幂等提交后收尾和公开 Workspace 补偿清理。原生在 rename 后崩溃留下的 `~deleting-*` 由后续 listing 清除；插件负责补清除缓存、计划任务、媒体与 pin/archive。任何阶段都不重复删除不属于目标集合的会话。
- **错误与 journal 规则**：若原生在尚未删除任何成员时因能力、锁或停止失败而终止，撤销内存缓存守卫并移除尚未开始提交的 journal，返回失败，不后台重试；若已有成员消失或提交后收尾失败，保留 journal、报告剩余 ID，启动时只补做目标集合内的未完成动作。旧版“先 rename 后回滚”逻辑只服务旧 journal，不参与新删除。

### 问题与解决办法

- **保留私有面的边界**：只允许一个隔离的 live 释放模块访问 `sessions.store/agents.store/agents.detachEntered/persistence.tracker`，并以运行期探测和 fail-closed 保护。冷路径、预览、缓存、Workspace 删除与恢复不得引用它们；代码审查与测试应把这一清单钉死，防止私有面重新扩散。
- **公开缓存守卫的时序**：`domain/changed` 在写入已持久化之后发出，守卫再发起删除，所以不是原子拦截，会有一个短暂的存在窗口。该缓存已带完整 lifecycle identity 校验，会话删除后同 ID 新生命周期的 `createdAt` 不同，不会被旧记录污染；守卫在 TTL 内持续撤销匹配写，达到与原内存 tombstone 相同的安全结果。若未来出现更高的缓存并发保证，应优先改成上游公开的删除 API。
- **原生不提供事务回滚**：持久化删除成功后不存在恢复日志的正常手段。journal 必须写在任何删除之前，且成功响应必须等文件可见性、fsync 和必要元数据收尾完成；部分失败按成员实际状态报告，不承诺全有或全无。
- **锁与释放窗口**：公开 stop 可能释放 managed 子会话，插件桥释放 live 根，再到原生取得 reservation 之间存在窗口；另一进程若重新打开会话，原生只会加锁失败、日志保持完整。这满足“不误删”，但会返回失败并允许用户重试。若要求窗口内也完全排他，需要上游提供在释放 writer 时转交 deletion reservation 的公开原语，不能由插件伪造。
- **持久性差异**：原生 JSONL 的 rename/rm 没有显式目录 fsync；插件在原生成功返回后 fsync 项目目录并在成功响应前持久化 journal。它不能让 fsync 严格发生在原生 rm 之前；若要求更强的掉电边界，需上游补齐或继续保留现有隔离提交，不能通过重新引入私有写入绕过。
- **多进程缓存边界**：原生锁只保护日志/写句柄；投影缓存域句柄与 `domain/changed` 守卫仍属于本进程，共享 `DSH_HOME` 的多 Host 部署仍不获得跨进程缓存协调。README 的限制必须保留，不能把日志跨进程安全表述成整个插件跨进程安全。
- **升级实施验证**：必须覆盖以下门禁后再交付：静态检查新冷路径没有 `requireTable`、`table.put` 覆写、直接会话目录删除或 Workspace 手改；能力缺失时零写动作；冷根含 `side`/多层子会话完整级联；另一进程持锁时零成员删除；live 根公开 stop 后仍须桥接、桥接失败不删文件；每个原生提交点与收尾点的崩溃恢复；部分失败重试不重复删；迟到缓存写到 TTL 内被撤销；共享附件保留、唯一附件与 provider 索引清理；secure/默认计划任务差异；旧 journal/隔离区恢复；真实 HTTP、Slot、Client 刷新与导航；最后按 BUILD-SYSTEM 执行完整 verify/test。实施轮同步提升版本并更新 README，记录实际差异。

## 2026-12-27 实施记录（v0.2.0）

### 实际实施

- `lib/cache.js` 删除对 `sessionProjectionCache.requireTable()` 的访问与 `table.put` 覆写：`getCacheTable()` 只通过公开 `storageDomain.get('session_projcache').table('sessions')` 取表；`beginCacheDeletion` 由公开 `domain/changed` 事件驱动，对受保护生命周期再次 `put` 的行执行撤销删除，TTL 与原 tombstone 一致。旧中央缓存的直接文件删除仅保留给历史 journal 与孤儿清理。
- `lib/capabilities.js` 拆分 `probePublicCapabilities` 与 `probeLiveReleaseCapabilities`。预览与冷删除只探测公开能力，不在能力判断阶段读取 `sessions.store`、`agents.store`/`detachEntered` 或 `persistence.tracker`；只有存在 live 目标或调用 health 时才额外探测隔离后备。
- `lib/service.js` 将新删除统一为原生提交：写 journal、安装公开缓存守卫、公开停止并复核、必要时物化并调用 live 后备、调用 `workspaceRegistry.deleteSession(rootId)`、补 fsync、按真实存在性判定 gone/remaining、删除缓存与按 gone 集合清理媒体/计划任务、持久化结果。新路径不再直接 rename/rm 会话目录，也不再手工清理 Workspace 成员/pin/archive；旧 journal 的隔离区恢复函数保留。
- 目标树包含 `subagent` 与 `side`；父会话仍存在时在预览标记并拒绝直接删除 `subagent`。公开 stop 的请求改为整组 `{ sessionIds: [...] }` 一次发送，Agent 与持久化清理仍以真实服务状态工作。
- `lib/service.js` 的 live 后备仅由 `detachLive`/`closeWriters` 读取 `sessions.store`、`agents.store`、`agents.detachEntered`、`persistence.tracker`，用于公开 stop 后仍有写句柄的残留根；冷路径测试以属性访问计数确认未触碰这些内部字段。
- `client.js` 在预览显示子会话或旁路会话级联数量、父会话存在时拒绝直删的本地化说明；`index.js` 在部分失败 HTTP 响应中透出 warnings 与 mediaPending；`package.json` 提升为 `0.2.0`，README 同步新契约。

### 实际发现与处理

- **能力探测本身也会触碰私有面**：初稿的 `probeCapabilities` 无论是否有 live 会话都读取私有 store/tracker，导致冷路径和预览仍依赖它们。已拆为公开/隔离两套探测，只有 live 分支与 health 调用隔离探测。
- **部分失败时的媒体清理边界**：partially deleted 场景若把原始全部目标 id 作为 `purgeMedia` 的排除集，会把仍存活会话的引用误判为可删除。实施时只传实际已确认消失的 gone 集合；测试验证 child-only 附件被清理，而 shared/root-only 附件因存活根日志仍引用而保留。
- **原生删除不是事务**：native 抛部分失败时不能回滚已消失成员。实现改为按真实 `stat` 结果划分 gone/remaining，只清理 gone；未消失成员保留，journal 保留，HTTP 返回 `delete-partial`。若原生已全部删完但随后报错，仍按失败告警而不伪造成功。
- **live-only 发现性**：在调用 live 后备前用公开 `sessions.flush` 尝试物化并核对 `stat` 有真实路径；原生提交前不能确认持久化的 live 会话会拒绝继续，避免释放内存后原生无法定位。
- **journal 兼容**：新条目使用 `mode: native` 与 `gone`；旧条目无 mode，继续走中央隔离区恢复。启动重放以真实持久化状态为准，原生已删除但注册表/缓存未收尾时补做公开 `Workspace`/缓存/媒体清理。

### 验证结果

- `npm test`：8 个场景通过，覆盖冷根与 `subagent`+`side` 级联、父存在禁止直删、live 根公开 stop 后经隔离后备释放、native 部分失败（含媒体引用保护）、能力缺失零写动作、secure 全量媒体清理、native journal 启动恢复、旧隔离区 journal 恢复。
- `npm run verify` 与 `npm run build` 全部通过；工作区无残留 sidecar 或误建依赖树。`package.json` 版本 `0.2.0`，`engines.dsh`/peer 仍为 `^0.4.0-rc.1`。
- **运行期验证（2026-12-27 重新启用后）**：通过 `plugin_manager.set_bundle` 启用 `@local/dsh-session-deleater` 返回 `application: applied`；`list_plugins` 中 `include:dsh-session-deleater` 为 `enabled: true`、`fiberPhase: active`、版本 `0.2.0`；Client `conversation.session.header.actions` 的 `session-deleater-header` 与 `sidebar.workspaces.session.menu.item` 的 `session-deleater-menu` 均为 active；未认证请求 `/session-deleater/api/health` 返回 `401`（路由已挂载）。未在实际 Host 上执行破坏性删除；真实原生锁与持久化行为仍以源码核对和隔离测试为证据。

## 2026-12-27 删除后遗留核查（运行态）

### 目的与范围

- **问题**：新版通路完成一次冷会话删除后尚未重启；另有一次旧版通路删除的冷会话没有记录 ID，需要确认两次删除是否留下尚未清理的文件或索引痕迹。
- **范围**：只读核对并清理确属两次删除对象的残留；不修改插件代码与版本，不改动仍被存活会话引用或按默认 safe 语义保留的媒体。

### 可行性

- **新通路对象**：`session-4b716d3e-8c8d-4127-97f8-021dcb9206d0`。其 `sessions` 目录、投影缓存行、Workspace 成员与 pin/archive、journal 条目、隔离目录均不存在；临时 spill 目录按该 ID 的 SHA-256 前 12 位未找到对应目录。
- **旧通路对象**：从 Desktop Local Storage 的 LevelDB 日志中恢复出删除痕迹对应的 `session-442e022d-739c-4541-8cf7-0d57a97d0e9c`；日志显示其 `dsh.conversation.*` 与 `dsh.sidebar-right.v1.*` 两个键已在旧清理中删除。该 ID 的日志目录、缓存行、Workspace 引用、逻辑搜索索引行和 spill 目录均不存在。
- **集合一致性**：磁盘会话目录 74 个，投影缓存 JSON 74 个且集合完全一致；Workspace 的 62 个成员引用均可对应现存会话，pin/archive 均为空；`pending.v1.json` 为空且 `.session-deleter-trash` 为空。健康搜索索引在清理前有 75 个会话，唯一多出的逻辑行就是新通路对象。

### 核心进路

- 保留 DSH 搜索索引的“可丢弃派生缓存”语义：不去删除索引整文件，而是核对 `dsh-session-search-sqlite` 的 `IndexWriter.removeSession()` 后，对目标 `session_key=76` 按同一顺序清理 `docs_fts`/`cjk_fts` 转发、`docs`、`paths`、`titles`、`stored_sessions` 与 `sessions`。清理前先通过 SQLite 在线备份保留临时副本，验证后删除备份。
- 清理后索引剩余 74 个会话；上述各表针对不存在会话的逻辑孤儿计数均为 0，`PRAGMA quick_check` 返回 `ok`。客户端当前会话指针指向存活会话 `session-c65b1a30-1be4-4a89-b50f-055a9502e095`，两次删除对象的会话级 localStorage 键均处于删除状态。

### 问题与解决办法

- **原生删除不直接清全文索引**：搜索提供者通过 `session-persistence/flush`、`session/disposed` 和下一次查询/启动对账来遗忘消失的会话；因此刚删除未重启时，索引仍可能保留逻辑行。本次发现并清除了新通路对象对应的 27 条文档及关联行。该索引会增量回收空闲页，SQLite 文件/WAL 中可能暂存已删除页的历史字节，但已不是可查询的逻辑记录。
- **旧通路未恢复出新残留**：旧对象 ID 仅出现在当时删除操作的客户端日志痕迹以及 SQLite 历史页中；没有发现需要再次删除的文件或引用。临时目录中另有两个更早、已删除会话的 spill 目录：其所有者分别反查为 `session-18d6f550-daa2-4cba-9cc8-bfa17cfb503d`（原 office-workspace 会话，5 个 web_fetch 输出）与 `session-b6db6e1e-f7ac-4a4a-a13e-1a57f072b580`（2 个升级文档路径清单输出）。二者由 DSH `LocalSpillStore` 按会话 ID 的 SHA-256 前 12 位建目录；对 Desktop Local Storage 的解压 `.ldb` 表反查后确认，其 Local Storage 会话键已有删除记录，且当前日志、投影缓存、Workspace 与逻辑搜索索引均无对应项。它们在默认 `/tmp` 的 `dsh-spill-*` 根下（当前约 544 KiB，目录 0700、文件 0600），按 DSH 默认 30 天启动清理策略将在 2027-01-24/2027-01-26 之后的下一次启动被自动回收；默认 safe 删除本就不主动清 spill，本次未擅自删除。
- **媒体边界**：默认 safe 模式保留附件、provider 上传索引和 request-image 缓存；本次以只读引用扫描确认存在未被当前日志引用的历史媒体，但无法将其中任一项唯一归因于旧对象，故全部保留。当前会话的日志、投影缓存和搜索索引因本对话包含两个 ID 文本而出现该字符串，属于存活会话自身内容，不是删除对象的残留。


## 2026-12-27 恢复删除完成后停留在原模态框（v0.2.1）

### 目的与范围

- **问题**：用户确认删除后，模态对话框在正常成功时自动关闭，无法继续在原框内看到完成提示并手动确认关闭；需要查明这是否影响实际删除，并恢复“确认删除 → 查看结果 → 手动关闭”的双重确认体验。
- **范围**：Client 模态框的结果态与关闭流程、文案、最小回归测试和版本号；不改 Host 删除事务与原生提交逻辑。

### 可行性

- 对比 `d567c44` 与 `b3afac1` 的 `client.js` 可见，确认函数的结果分支并未在公开化更新中改变。问题来自结果字段契约变化与 Client 条件耦合。
- 旧路径在成功结果中总是返回 `quarantinePath`（由已删除目标中第一个隔离目录得到），所以 Client 的条件 `warnings.length > 0 || result?.partialFailure || result?.quarantinePath` 对旧路径恒为真：它总会先 `setCompletion(...)`，保留原对话框。
- 新原生路径不再创建中央隔离目录，`deletionResult()` 明确把 `quarantinePath` 设为 `undefined`；普通成功且无警告、无部分失败时上述条件为假，Client 于是执行原有的 `onClose()`。因此自动关闭是旧“隔离路径恒有值”掩盖的条件分支被激活，不是删除未执行。

### 核心进路

- `confirm()` 在删除请求返回后无条件 `setCompletion({ ...result, warnings })` 并 `setBusy(false)`，不再在成功路径调用 `onClose()`；关闭只由用户在结果态点击“关闭”、按 Escape/点击背景，或由外层显式关闭。
- 结果态增加独立标题与说明（“删除操作结果”“请核对下方结果，再手动关闭此对话框。”，含英文文案），成功后结果区继续显示“会话已删除。”，警告、剩余会话、隔离目录与部分失败明细保持原位置；完成后焦点移到“关闭”按钮。
- 版本提升为 `0.2.1`，README 补充结果态停留与手动关闭说明；新增 Client 回归测试，锁定确认流程必须进入 `setCompletion`、不得调用 `onClose()`，并确认结果态保留关闭按钮。

### 问题与解决办法

- 最初误以为公开 API 迁移改了 Client 的关闭逻辑；实际差异是旧路径 `quarantinePath` 恒真导致旧完成态从未暴露 `onClose()` 分支。修复不改变任何 Host/原生删除行为，仅消除对旧隔离目录字段的隐式依赖。
- 验证：`npm test` 共 9 项通过（含新增 Client 回归测试）；`npm run verify` 与 `npm run build` 全量通过。随后通过 `plugin_manager.set_bundle` 先禁用再启用 `@local/dsh-session-deleater`（均返回 `application: applied`），`list_plugins` 中 `include:dsh-session-deleater` 恢复为 `enabled: true`、`fiberPhase: active`；Client 的 `session-deleater-header`、`session-deleater-overlay` 均重新注册为 active，侧边栏菜单项仍沿用原注册。未再次在真实 Host 上执行破坏性删除或逐像素点击验证完成态；完成态停留逻辑由确认函数无 `onClose()` 的分支、结果态关闭按钮与新增回归测试锁定，页面若仍呈现旧行为可在刷新或下次启动后复测。
