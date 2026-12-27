# 会话删除（dsh-session-deleater）

最后实质性修改于Harness版本：0.4.0-rc.1

在会话区域标题栏与会话行“更多”菜单中提供删除入口；通过 DSH 原生会话删除提交本机会话日志与工作区引用，并清理投影缓存、客户端会话状态，可选清理仅属于该会话的媒体。

## 使用与效果

- **标题栏**：打开会话后，标题右侧出现删除按钮。
- **侧边栏**：会话行右侧“更多”菜单中出现“删除会话”。
- 第一次删除会先请求预览：显示子会话数量、运行状态、计划任务引用，并始终提示“不撤回 provider/备份副本”。
- 删除结束后结果保留在原模态对话框中，必须手动关闭；成功时显示“会话已删除”，有警告或部分失败时一并列出具体结果。
- 默认 safe 模式保留附件与外部副本，也停止正在运行的计划任务；勾选“同时清理仅属于该会话的附件”后，会一并删除所有引用该会话的计划任务（含暂停/结束/关联任务），并在确认没有 live 会话时立即清理媒体，否则留到下次启动。共享附件始终保留。
- 删除顶层会话按 DSH 原生规则级联删除 `origin=subagent` 的子会话和 `origin=side` 的旁路会话；普通 fork、`rewind` 与 `session-reference` 副本不会被自动删除。父会话仍存在时不能直接删除其中 `subagent` 子会话，需先删除父会话。
- 当前会话可以从标题栏删除；删除成功后自动打开**同一工作区中最近更新的其他会话**；若没有，则在该工作区新建/复用空白会话。若当前打开的是被级联删除的子会话，也会一并离开；自动导航失败时保留完成提示，可从侧边栏手动选择。该能力不暴露给模型工具。

## 工作原理

删除不是一次 `rm -rf`：

1. 预检会话身份、`subagent`/`side` 目标树、路径、活动状态与能力，并写入 journal；
2. 通过公开 `storageDomain` 表句柄安装投影缓存生命周期守卫，并使用 `domain/changed` 撤销迟到的缓存写回；
3. 通过公开 Agent 方法与整组 `workspace/session-stop` 停止活动并复核；
4. 公开 stop 后仍残留的 live 根，先用公开 `sessions.flush` 尝试物化并确认持久化，再用隔离的有限后备释放写句柄；managed 子会话优先由公开 stop 提供者释放；
5. 调用 DSH 原生 `workspaceRegistry.deleteSession(rootId)`：它取得跨进程写锁、后代优先删除、更新 Workspace header/成员/pin/archive 并通知持久化索引；这是唯一日志删除提交点；
6. 原生成功后 fsync 相关项目目录并持久化结果，再清理 gone 成员的投影缓存、按模式清理计划任务与无共享引用的媒体，通知 Client 并从 localStorage 清状态；
7. 启动时根据真实持久化状态重放未完成 journal：仍存在则重新走原生删除，已消失则补做幂等收尾；同时清理孤儿缓存、悬空 pin/archive 与旧隔离区；
8. 原生删除前失败则保留日志；提交后按实际成员状态报告并保留恢复依据。旧版本写入的中央隔离区 journal 仍可恢复，但新路径不再创建中央隔离目录。

投影缓存、附件和 provider 上传索引的位置与引用规则见 `TRACE.md` 与 `FEASIBILITY@0.2.2-rc.3.md`。

## 依赖与构建

- 零 npm 运行时依赖；Host 只使用 Node 内置模块。
- Host 需要 DSH 的 `webServer`、`connection`、`sessionPersistence`；删除还需要公开的 `workspaceRegistry.deleteSession`、可作为目标的 `sessionPersistence.capabilities().delete` backend 以及 `storageDomain`。仅当公开 stop 后仍有 live 根时，才使用 `sessions.store`、`agents.store`/`detachEntered`、`persistence.tracker` 组成的隔离后备。
- Client 使用公开 slot：`conversation.session.header.actions` 与 `sidebar.workspaces.session.menu.item`；删除当前会话后的落点使用公开 `uiWorkspace` 导航（`openSession` / `connectWorkspace` / `startSession`），不调用私有 `clearMain`。

```bash
npm run build
npm run verify
npm test
```

`build` 会物化依赖并自动运行 `verify`；本插件没有 `dependencies`，因此不会创建 `node_modules/`。构建系统由工作区 `build-system/` 同步而来，共享文件按逐字节校验，不要手改 `scripts/`。

## 适用范围与边界

- **只删除本机 DSH 存储**：`~/.dsh/sessions`、`~/.dsh/storages/session_projcache`、工作区/计划任务引用、客户端 localStorage。
- **不删除**：会话 cwd 下的工作区文件、项目目录、Git worktree；已发送给模型 provider 的官方 `dsh_session_log` 副本；provider Files API 远端文件；OTel/分析/导出/备份；Time Machine/APFS 快照。
- **会话范围**：按 DSH 规则删除根及 `subagent`/`side` 后代；父会话仍存在时拒绝直接删除子智能体会话。需要原生 `capabilities().delete`、公开缓存控制面及完整的 live 释放能力，缺失时拒绝删除（503），不会降级为绕过写锁的直接文件删除。
- **热会话**：公开 stop 后仍残留的 live 根由隔离后备释放；其 Agent scoped 资源可能留到进程退出。Managed 子会话由公开 stop 提供者释放。
- **媒体**：默认保留；`secure purge` 在没有 live 会话时立即执行，否则下次启动执行；只要有一个剩余会话无法读取，就保留媒体并报告。部分失败时只清理已确认消失成员的独占媒体，存活成员仍引用的媒体不会删除。
- **多进程**：日志与 Workspace 删除使用 DSH 原生跨进程写锁；投影缓存守卫与本地 UI 状态仍只在本进程，共享 `DSH_HOME` 的多 Host 部署仍需额外协调。
- **旧版本恢复**：历史 journal 的中央隔离目录仍会在启动时补清理；新版本删除不再创建该目录。

## 故障排查

| 症状                              | 处理                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------ |
| 标题栏/菜单没有删除入口           | 确认 bundle 已启用并刷新页面；检查 `dsh.client` 与 slot 注册。                                   |
| 提示当前 DSH 缺少原生删除或缓存控制能力 | 确认 `workspaceRegistry.deleteSession`、persistence 的 `capabilities().delete`、`storageDomain` 与 `domain/changed` 可用；不会退回直接文件删除。 |
| 提示子智能体会话不能直接删除      | 父会话仍存在时先删除父会话；只有父会话已不存在的子会话可按根删除。                              |
| 删除后仍看到会话行                | 刷新会话/工作区列表；提交成功但收尾失败时，重启 DSH 让 journal 收尾。                            |
| 删除当前会话后仍停留在旧内容      | 确认 Client bundle 已更新并刷新/重启；若对话框提示“自动打开其他会话失败”，从侧边栏手动选择。     |
| 附件仍在                          | 默认 safe 保留附件；勾选 secure purge 时无 live 会话会立即清理，否则下次启动；共享附件不会删除。 |
| 提示仍有活动任务                  | 先停止运行中的 turn/job/提醒；删除不会强行绕过无法停止的工作。                                   |
| provider 仍保留内容               | 本地删除无法撤回；README/对话框已明确说明。                                                      |

## 版本契约

- 插件版本：`0.2.0`；删除统一走原生 `workspaceRegistry.deleteSession`，投影缓存改用公开 `storageDomain` 与 `domain/changed`；仅 live 根释放保留隔离后备。行为、接口或删除范围变化时提升版本。
- 目标 DSH：`0.4.0-rc.1`；`engines.dsh` 与 `peerDependencies["@deepseek-ai/dsh"]` 均为 `^0.4.0-rc.1`。跨 minor 升级仍需重新核对保留的 live 后备字段。0.4 起 `workspace/session-stop` 请求携带 `{ sessionIds }`（本插件按整组目标发送一次）。升级后先运行 `npm run verify`，并检查 `/session-deleter/api/health` 的能力探针。
- 删除能力缺失时：插件仍可加载，预览标记不可删，删除返回 `delete-unsupported`；不静默降级为直接文件删除。
- 本插件的删除语义是“本机安全删除”，不是“provider/备份级彻底删除”。

## 命名与文件

包名 `@local/dsh-session-deleater`，Loader entry id `dsh-session-deleater`。Host 入口 `index.js`，Client 入口 `client.js`，删除核心在 `lib/`。`REF-IMPLEMENTATION.md` 是参考实现调查记录；`FEASIBILITY@0.2.2-rc.3.md` 是实施契约；`FEASIBILITY@0.2.2-rc.5.md` 是 0.2.2-rc.5 的兼容性复核记录；`FEASIBILITY@0.3.0-rc.1.md` 记录 0.3 的适配与私有面复核；`FEASIBILITY@0.4.0-rc.1.md` 记录 0.4 升级适配、原生删除调研与本次一次性公开化更新；`TRACE.md` 是会话存储追踪与安全判断。

---

## 许可证

MIT License，详见 [LICENSE](./LICENSE)。
