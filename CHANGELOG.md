# Changelog / 更新日志

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。
All notable changes to this project are documented here, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added / 新增

- **当前编辑的文件自动进入 DSH 模型上下文（2026-12-14 用户需求）**：此前扩展只在手动执行「Add File to DSH Thread」时把文件放进 editor-context 附件池，DSH 模型并不知道你正在看哪个文件。新增 `dsh.context.activeEditor`（`off` / `metadata` / `selection`，默认 `selection`）：扩展在编辑器切换、选区变化、输入、保存、窗口重新聚焦时（400ms 去抖、按快照签名去重、后台窗口不推送）把「文件 URI + 语言 + 未保存标记 + 选区范围 + 选中文本（≤8000 字符）」经 `POST /api/vscode/configure` 的 `activeEditor` 字段推给运行中的实例；集成插件 0.10.0 把它渲染为一条 `systemPrompt.context`（order 130，位于工作目录/沙箱/团队上下文之后、harness 上下文之前），于是每一轮模型都知道「你在编辑这个文件、选中了这一段」，并被告知用 `vscode_editor_read`（无参 = 当前文件，含未保存内容；受 `dsh.bridge.editorRead` 控制）或自己的文件工具去读全文。全量文件内容从不自动推送：`selection` 只发送你显式选中的文本，`metadata` 只发送路径与范围，`off` 会显式清除插件中的状态。多窗口共享实例上按「最近聚焦的窗口」收敛（后台窗口不推送）。插件注册用动态 `ctx.inject(['systemPrompt'])`：老版本 DSH 没有该服务时静默降级，不会像声明式 inject 那样挂起整棵插件树。旧插件收到该字段会 400，扩展记录一条诊断后停止对该实例推送；**重启 DSH（DSH: Restart Server）加载 0.10.0 插件后生效**。回归：插件 `activeEditorContext.test.js`（归一化/截断/围栏/渲染/动态注入/老运行时降级）与 `runtimeConfig.test.js`（set/replace/clear/拒绝非法快照）；扩展 `extension.test.js` 的「active editor is pushed as model context」（路径+选区+选中文本、选区更新、关闭时推 null）与 `workspaceContext.test.js` 的模式归一化。
  The file you are editing now feeds the model's runtime context automatically (user request 2026-12-14). Previously a file entered the editor-context attachment pool only through the manual "Add File to DSH Thread" command, so the DSH model had no idea which file you were looking at. New setting `dsh.context.activeEditor` (`off` / `metadata` / `selection`, default `selection`): on editor switch, selection change, typing, save and window refocus (400ms debounce, snapshot-signature dedupe, background windows skipped) the extension pushes `{ uri, languageId, dirty, selection range, selected text (≤8000 chars) }` to the running instance through the `activeEditor` field of `POST /api/vscode/configure`. Integration plugin 0.10.0 renders it as one `systemPrompt.context` contribution (order 130, after the working-directory/sandbox/team block and before the harness app context), so every turn the model knows which file you have open and what you selected, and is told to read the full buffer with `vscode_editor_read` (no uri = active file, including unsaved changes; gated by `dsh.bridge.editorRead`) or its own file tools. Full file contents are never pushed automatically: `selection` sends only the text you explicitly highlighted, `metadata` sends only the path/range, and `off` explicitly CLEARS the plugin state. On a shared multi-window instance the most recently focused window wins (background windows do not push). Registration uses a dynamic `ctx.inject(['systemPrompt'])`, so an older DSH without that service degrades silently instead of pending a declared inject and aborting the plugin tree. An older plugin rejects the field with HTTP 400; the extension logs one diagnostic and stops pushing to that instance. **Restart DSH (DSH: Restart Server) to load the 0.10.0 plugin.** Regression: plugin `activeEditorContext.test.js` (normalization/capping/fencing/rendering/dynamic registration/old-runtime degradation) and `runtimeConfig.test.js` (set/replace/clear/reject malformed snapshots); extension "active editor is pushed as model context" (path + selection + selected text, selection updates, explicit null when turned off) and the mode normalization in `workspaceContext.test.js`.

### Fixed / 修复

- **离开一段时间再回来，侧栏显示「DSH 连接已断开 / The DSH service stopped answering」且必须手点 Retry（2026-12-14 用户报告，本机日志实证）**：根因是就绪后的健康看门狗把**一次**探测失败当成了永久断连。旧实现每 30s 只做一次 3s 超时的探测，失败即清掉定时器并渲染「连接丢失」页；而休眠唤醒（本机 2026-12-14 的 WSL 虚拟机随 Windows 宿主挂起过，`CLOCK_BOOTTIME` 比墙上时钟少 1h28m，`hrtimer: interrupt took 22ms` 标记 14:33:50 的恢复时刻——唤醒瞬间所有定时器同时触发，DSH 子进程还没被调度）或事件循环繁忙/短暂 401 都会让这一次探测失败。现场证据：注册表里同一实例 pid 2993 自 10:39 起从未重启、token 未变，两个收养窗口却先后写入 `[watchdog] DSH service stopped answering`，而该行之后紧跟着同一 URL 上成功的 `[mcp-bridge] hot-applied`——服务一直活着。修复分三层：① **确认后才判失联**——每次失败按 1.5s 间隔重试共 4 次（含「可达但 401/非 DSH」的短暂状态），全部失败才发 `lost`；② **失联后继续自愈**——看门狗不再自清，转为 10s 恢复轮询，端点重新以 DSH 应答时发 `recovered`，侧栏在**原地**恢复 iframe（保留当前 session 与嵌入代理），不必手点 Retry；③ **回来即检查**——窗口重新获得焦点或侧栏重新可见时立即踢一次检查（`kickHealthCheck`，带并发去重），而不是等下一个 30s 节拍；`deactivate` 会清掉监听。顺带补齐断连页缺失的中文翻译（状态栏/标题/说明），此前中文界面下这段一直是英文；断连页文案改为「正在自动重连——也可点『重试』立即检查」。回归：`serverWatchExtra.test.js` 三例（短暂失败不报失联、确认失联只报一次且恢复后发 `recovered`、焦点踢检查立即探测）与 `extension.test.js` 的「恢复事件原地还原 iframe 且不覆盖更新的错误页」。已知边界：若子进程真的被杀，恢复轮询不会凭空复活它，页面仍保留 Retry（自动重启不在本次范围）。
  After being away for a while the sidebar showed "DSH connection lost / The DSH service stopped answering" and required a manual Retry (user report 2026-12-14, proven from this machine's logs). The post-ready watchdog treated ONE missed probe as a permanent loss: it probed once every 30s with a 3s timeout and, on the first failure, disarmed itself and rendered the lost page. Sleep/resume (this machine's WSL VM was suspended with the Windows host — `CLOCK_BOOTTIME` is 1h28m behind wall clock and `hrtimer: interrupt took 22ms` marks the 14:33:50 resume, when every timer fires at once before the DSH child is scheduled), a busy event loop, or a momentary 401 can each miss that single probe. Field evidence: the registry's instance pid 2993 never restarted since 10:39 and its token never changed, yet two adopting windows logged `[watchdog] DSH service stopped answering` on the same day — and the very next line in each log is a SUCCESSFUL `[mcp-bridge] hot-applied` POST to that same URL. The fix has three layers: (1) **confirm before declaring loss** — every failure is retried 4 times at 1.5s spacing (including a reachable-but-401/non-DSH answer), and only a full confirmation run emits `lost`; (2) **keep healing after loss** — the watchdog no longer self-clears; it switches to a 10s recovery poll and emits `recovered` when the endpoint answers as DSH again, whereupon the sidebar restores the live iframe IN PLACE (same session, same embed proxy) with no manual Retry; (3) **check when the user comes back** — a window focus or a newly visible sidebar kicks an immediate check (`kickHealthCheck`, de-duplicated while a probe sequence is in flight) instead of waiting for the next 30s tick, and `deactivate` clears the watch. The lost page also gained its missing zh-cn translations (status bar, title, detail) — a Chinese UI used to show that page in English — and now says "Reconnecting automatically — Retry checks now." Regression: three `serverWatchExtra.test.js` cases (a transient miss is not a loss; a confirmed loss is emitted once and later recovers; a focus kick probes immediately) and the extension case "watchdog recovery restores the live iframe without a manual Retry" (a stale `recovered` never paints over a newer error page). Known boundary: if the child process really died, recovery polling cannot resurrect it — the page keeps Retry (auto-restart is out of scope).

- **侧栏启动时偶发「Failed to load: DSH service unreachable」，点 Retry 又恢复正常（2026-11-17 用户报告）**：该页来自 Webview shell 的 iframe 加载兜底，并非扩展连不上 DSH；判定逻辑里有两个确定的误报路径。① iframe 直接写在 HTML 里、`src` 先于内联脚本生效，`load` 监听器后挂——本地/缓存命中时文档可能在内联脚本执行前就加载完，事件被丢掉，10 秒后便被判超时；② 超时后 `frame.remove()` 且只等待一次，晚到的 `load` 无法自愈，Retry 也只是 `location.reload()` 重载整个 shell。现在 iframe 改由脚本创建（先挂 `load`/`error` 再设 `src`），超时预算放宽到 15 秒；超时只隐藏 iframe 并显示兜底，晚到的 `load` 会自动恢复界面；Retry 改为原地重导航同一 iframe（保留握手/附件状态并重新计时）；失败原因经 `frameLoadFailed` 写入 DSH OutputChannel（`[frame] …`），便于下次现场定位。回归：`webviewHandshake.test.js` 新增三例（监听器先于导航、超时保留 iframe 且晚到 `load` 自愈、Retry 原地重导航并重新计时），`webviewMessages.test.js` 覆盖失败消息路由，`webviewHtml.test.js` 与 XSS 断言随新结构更新，全套测试通过。
  The sidebar occasionally showed "Failed to load: DSH service unreachable" at startup, and Retry fixed it (user report 2026-11-17). That page is the Webview shell's iframe fallback, not a signal that the extension lost the DSH connection; the load decision had two definite false-positive paths. (1) The iframe lived in the HTML with its `src` active before the inline script ran, so the `load` listener was attached late — a warm/local document could finish first, the event was lost, and the shell declared a timeout at 10s. (2) On timeout the shell called `frame.remove()` and waited only once, so a late `load` could never heal it, and Retry merely reloaded the whole shell via `location.reload()`. The iframe is now created by the script (handlers attached before `src`), the timeout budget is 15s, a timeout only hides the iframe and shows the fallback, and a late `load` restores the UI automatically; Retry re-navigates the same iframe in place (keeping handshake/thread state and re-arming the timer), and `frameLoadFailed` reports the reason to the DSH OutputChannel (`[frame] …`) for future diagnosis. Regression: three `webviewHandshake.test.js` cases (handlers before navigation, timeout keeps the iframe and a late load heals it, Retry re-navigates and re-arms the timer), `frameLoadFailed` routing in `webviewMessages.test.js`, and updated `webviewHtml.test.js`/XSS assertions for the new structure; the full suite passes.

## [1.2.1] - 2026-11-17

1.2.0 未单独建条目；本条目合并记录 1.1.3 以来的全部用户可见变更。
1.2.0 has no separate changelog entry; this entry consolidates every user-visible change since 1.1.3.

### Fixed / 修复

- **DSH 启动后其他扩展注册的 MCP 服务器要重启 DSH 才可用（2026-11-17 用户报告）**：MCP 桥此前把每个服务器渲染成 `@deepseek-ai/dsh-mcp-client` 启动 overlay 行，而 overlay 只在 `dsh` 进程启动时组合——后激活/后注册的扩展服务器（以及刷新过的 token）永远进不了运行中的 ToolRuntime，只能 `DSH: Restart Server`。现在改为**运行期挂载**：overlay 只把快照放进 `vscode-integration` 行的 `config.mcpServers`，集成插件（0.9.0）启动时用 `ctx.plugin()` 逐个挂载 mcp-client；扩展订阅 `onDidChangeMcpServerDefinitions` 后先重写 overlay（下次启动仍然正确），再 `POST /api/vscode/mcp` 把新快照推给运行中的实例，插件按 `serverName` 增量对账——未变的连接保持、变更的 dispose 后重挂、移除的 dispose，全程不重启 DSH。新增/变更/移除分别返回 `mounted`/`removed`/`rejected` 摘要；configure token 鉴权、64 服务器上限、坏记录逐条拒绝；旧版集成插件没有该路由（404）时回退到原有的重启提示。回归：`mcpBridge.test.js`（stdio/HTTP 归一化、重复名、用户 profile 同名条目让位、增量挂载/重挂/移除、挂载超时/失败、串行 apply、dispose）与 `mcpRoute.test.js`（401/405/400/500、body 上限、apply 结果透传），overlay 单测改为校验 `config.mcpServers`。
  MCP servers registered by other VS Code extensions required a DSH restart (user report 2026-11-17): the bridge rendered one `@deepseek-ai/dsh-mcp-client` boot-overlay row per server, but the overlay is composed only when the `dsh` process starts — servers registered by later-activating extensions (and refreshed tokens) could never reach the running ToolRuntime, leaving `DSH: Restart Server` as the only path. The bridge now mounts at runtime: the overlay only carries the snapshot as the `vscode-integration` row's `config.mcpServers`; integration plugin 0.9.0 mounts one mcp-client child per server with `ctx.plugin()` at startup. On `onDidChangeMcpServerDefinitions` the extension rewrites the overlay (so the next boot is still correct) and `POST /api/vscode/mcp`s the new snapshot to the running instance, where the plugin reconciles per `serverName` — unchanged connections stay, changed ones are disposed and re-mounted, removed ones are disposed, with no DSH restart. The response reports `mounted`/`removed`/`rejected`; the route is configure-token gated, caps the batch at 64 servers and rejects malformed records individually, and an older integration plugin without the route (404) falls back to the existing restart prompt. Regression coverage: `mcpBridge.test.js` (stdio/HTTP normalization, duplicate names, user-profile entries winning, incremental mount/re-mount/remove, mount timeout/failure, serialized applies, dispose) and `mcpRoute.test.js` (401/405/400/500, body limit, apply result); overlay tests now assert `config.mcpServers`.

- **多窗口同时启动时同一环境出现多个 managed DSH 实例；断连后 Retry 偶发卡死；偶尔无法关联到当前工作目录（2026-10-21 用户报告）**：三个独立根因一起修。① **共享实例没有跨窗口的「启动权」**：N 个窗口可能都在赢家绑定端口前探测到「空闲」，各自 spawn；更糟的是配置端口被正在启动的兄弟占用（401/静默）时，后到的窗口会向端口+1 扫描并**成功绑出一个第二个实例**，而赢家的中间收养只盯配置端口，永远收敛不回去；重启路径还因 per-manager 的 `_lastSpawnPort`「新鲜 origin」规则跳过刚释放的配置端口、漂到端口+1，新窗口于是又在配置端口起一个。现在新增 `dsh-instances.json.launch` 跨窗口启动声明（O_EXCL 创建 + 2s 心跳 + 15s 失联接管，损坏/死属主/绝对超时都会过期）：只有持有者能 spawn，其他窗口等待并收养它的实例；等待有界（冷启动预算 120s + 15s），超时返回**可重试**的 `SHARED_START_IN_PROGRESS` 而不是再起一个。共享模式下配置端口始终是 canonical（重启不再漂移），`_findFreePort` 遇到 DSH 形态（200+BootMarker、围栏 401、或占着配置端口的静默监听）不再「跳过继续扫」，而是交给收养等待；启动前还会收养注册表里本环境的其它活实例（含此前已漂到端口+1 的），把「每个环境一个实例」变成硬约束而不仅是探测竞速。② **Retry 卡死**：DSH 一元 API（workspace/create、session/list…）的 `fetch` 没有响应超时，断连后的服务只要接了 TCP 不回包，工作区绑定就永久 pending，同一 LifecycleQueue 上后续每次 Retry 都排在它后面——表现就是点 Retry 没反应。`createAuthedFetch` 现在对每次请求（含响应体读取）施加 15s 期限（token 交换 5s，caller abort 原样透传，超时抛 `DSH_API_TIMEOUT`）；`adoptRunningDsh` 的 settle 每轮只探一次（此前短 settle 会被 3 次探测拖出约 10s）；spawn 健康轮询里任何意外抛出都会 reject 启动 promise（此前 `poll()` 的 async rejection 无人接管，promise 永久 pending），并且 resolve/reject 改为 once 语义，清理路径抛错也不会再把 promise 吊死。③ **工作目录关联不上**：`connectNow` 在**运行时解析/冷启动之前**就抓了 cwd，用户在这几十秒里切了文件夹后，绑定仍用旧根；现在 spawn cwd 在真正调用 `ensureServer` 时读取，工作区绑定则在服务就绪后重新读取当前根，并做一次 post-bind 对账（目录晚到/绑定期间再切都会排队 rebind）。绑定失败时不再把 `boundCwd` 记成已绑定（旧行为会让后续 `scheduleRebind` 因 sameRoot 直接早退，永远不重试），只有同意被拒的 UNBOUND 仍算已处理、避免反复弹框。回归：`test/unit/sharedLaunch.test.js`（并发双窗口只 spawn 一次、等待并收养 claim 实例、发现正在启动的兄弟不另起、claim 等待有界、死属主/心跳丢失接管、重启不漂移端口、claim 释放幂等）、`serverManager` 的围栏端口扫描/启动轮询抛错两例、`dshWebAuth` 的请求/响应体/token 交换期限与 caller abort 四例、`extension` 的「启动期间切换工作区后按新根绑定」。
  Multiple managed DSH instances appeared in one environment when several VS Code windows started at once; Retry sometimes hung after a disconnect; and the sidebar occasionally failed to bind the current working directory (user report 2026-10-21). Three independent root causes, fixed together. (1) **Shared mode had no cross-window launch right**: N windows could all probe the port as free before the winner bound it and each spawn; worse, when the configured port was already held by a booting sibling (401 or silent), a later window scanned to port+1 and successfully bound a SECOND instance — while the winner's mid-boot adoption only watched the configured port, so the duplicates never converged. The restart path also skipped the just-released configured port because of the per-manager `_lastSpawnPort` "fresh origin" rule, drifting to port+1 and inviting the next window to start another on the configured port. A new `dsh-instances.json.launch` cross-window launch claim (O_EXCL creation, 2s heartbeat, 15s stale takeover; corrupt/dead-owner/absolute-age cases expire) now makes only the holder allowed to spawn; every other window waits for and adopts its instance. Waiting is bounded (cold budget 120s + 15s) and then surfaces a **retryable** `SHARED_START_IN_PROGRESS` instead of spawning a duplicate. In shared mode the configured port is canonical (no restart drift), `_findFreePort` no longer "skips and keeps scanning" past a DSH-shaped listener (200+BootMarker, fenced 401, or a silent listener on the configured port) — it hands over to adoption — and ensure first adopts any other live managed instance of this environment (including one a previous bug already drifted to port+1), making "one instance per environment" a hard constraint rather than a probe race. (2) **Retry hung**: unary DSH API calls (workspace/create, session/list, …) had no fetch response timeout, so a disconnected server that accepted TCP but never answered left workspace binding pending forever and every later Retry queued behind it on the same LifecycleQueue — exactly "clicking Retry does nothing". `createAuthedFetch` now applies a 15s deadline per attempt (including body reads; 5s for the token exchange; caller aborts propagate unchanged; a deadline raises `DSH_API_TIMEOUT`), `adoptRunningDsh` probes once per settle round (a short settle could previously overrun by ~10s through a triple retry), and any unexpected throw in the spawn health poll now rejects the startup promise (a bare async `poll()` rejection used to leave it pending forever), with resolve/reject made once-only so a throwing cleanup can no longer strand it. (3) **Working directory not associated**: `connectNow` captured the cwd BEFORE runtime provisioning / a cold boot, so switching folders during those tens of seconds still bound the old root; the spawn cwd is now read at the actual `ensureServer` call, the workspace bind re-reads the current root after the server is ready, and a post-bind reconciliation queues a rebind when the folder arrived late or changed during the bind. A failed bind no longer marks `boundCwd` as bound (the old behavior made every later `scheduleRebind` early-return and never retry); only a consent-declined UNBOUND stays "handled for this root" to avoid repeat prompts. Regression coverage: `test/unit/sharedLaunch.test.js` (two concurrent windows spawn once; a claimed launch is awaited and adopted; a discovered booting sibling is never raced; bounded claim wait; dead-owner/heartbeat-loss takeover; no port drift across a shared restart; idempotent release), two `serverManager` cases (fenced port scan, throwing startup poll), four `dshWebAuth` deadline/abort cases, and the extension case "binds to the workspace current after a slow server start".
- **WSL 窗口启动/收养了 Windows 承载的 DSH → 侧栏报 `DSH session API business error: workspace/invalid-path`，工作区永远绑不上（2026-10-12 用户报告并现场实证）**：Remote-WSL 的扩展宿主由 `wsl.exe` 拉起、从不读用户 shell rc，PATH 里因此只有 WSL interop 追加进来的 Windows PATH（`which dsh` 命中 `/mnt/c/Users/…/AppData/Local/pnpm/bin/dsh`），而 Linux 侧的 pnpm 全局 store（`~/.local/share/pnpm/global/v11/<hash>/node_modules/@deepseek-ai/dsh`，0.1.7-rc.2，确实装着）任何一层解析都不扫 → managed 解析 `RUNTIME_NOT_INSTALLED` → `auto` 回落 command 模式 → pnpm 的 POSIX `sh` shim 自己 `uname -a` 判出 `*WSL2*`、`wslpath -w` 后 exec 了 `node.exe`（该目录下没有原生 `node`，正是它回退 Windows node 的原因）→ 得到的是一个 **Windows 进程**（现场 pid 6443：`/proc/<pid>/comm` = `node.exe`、`exe → /init`；本机 `.wslconfig` 为 `networkingMode=Mirrored`，该 Windows loopback 端口对 WSL 可见，于是它还会被同环境的其它窗口**当成共享实例收养**）。该进程只认 Windows 路径，对每个 `/home/...` 都答 `{"code":"workspace/invalid-path","message":"Workspace path is not fully qualified: …"}`，侧栏绑定必然失败；而这层服务器原文又被 `assertServerResponse` 丢掉，用户只看到光秃秃的 code。修复（六处）：① 新增环境判定原语（`runtimeEnvironment.js`：`windowsMountRoots` 解析 `/proc/mounts` 只认 drive-letter 的 drvfs/9p 挂载、`isForeignHostPath`、`detectProcessEnvironment` 经 `/proc/<pid>/comm`+`exe` 识别 interop 进程，读不到一律 `unknown` 且**不判外来**）；② managed 发现补齐 Linux 侧（pnpm 全局 store 枚举——`<hash>` 组常是**符号链接**，按 isDirectory 过滤会漏掉唯一可用的安装，交给 package.json 校验兜底；版本管理器 `<versionRoot>/bin/node`），POSIX 的包/node 候选一律排除 Windows 挂载路径；③ 命令模式收紧（`which -a` 取全部命中、跳过 `/mnt/c` 命中且不对其 stat、命中是 shim 时**解析成「原生 node + 包入口」**而不是直接 spawn——那个原生 shim 自己也会跳到 `node.exe`；命中全在 Windows 侧则明确报 `RUNTIME_FOREIGN_ENVIRONMENT`，不再静默返回 null）；④ 启动前闸门 `assertLaunchableRuntime` 对非 win32 拒绝落在外来挂载上的运行时（managed/command 两条路都经过它），`normalizeResolvedRuntime` 额外带上 `environment`；⑤ 实例注册表增加 `runtimeEnvironment` 戳（观测进程优先——这是唯一能识别「修复前遗留的 Windows 子进程」的手段），`adoptRunningDsh`／`autoStart=false` 的复用分支与 `autoStart=true` 的端口收养路径一律拒绝外来实例（自有外来子进程会被停掉并注销，兄弟窗口的不动），启动后另有一次 interop 校验兜住无注册表证据的路径，`processDiscovery` 在 POSIX 上过滤 Windows 形状命令行；⑥ 错误透出与可操作化（服务器 `message`/`details` 带进 `err.message` 与 `err.businessDetails`，绑定状态多一个 `errorCode`，`workspace/invalid-path` + 非 Windows 宿主时状态页追加「该实例运行在另一个操作系统环境，请执行 DSH: Restart Server」的指引）。回归：`runtimeEnvironment` 12 例、`localRuntimeResolver` 真实布局 4 例、`shimResolver`/`launchMethod` 的 POSIX shim 用例、`managedRuntimeLaunch` 外来运行时闸门（真在 `/mnt/c` 建夹具）、`processDiscovery` 真实 interop 命令行、`serverManager` 收养闸门/清理/顺延端口/清扫 6 例、`sessionNavigation`+`workspaceClient` 服务器原文、`workspaceBinding` 的 `errorCode`、`startupErrors` 新码表结构与双语 template。
  A WSL window started and then adopted a Windows-hosted DSH, so the sidebar reported `DSH session API business error: workspace/invalid-path` and no workspace could ever bind (user report 2026-10-12, verified live on this machine): the Remote-WSL extension host is started by `wsl.exe` and never sources the user's shell rc, so its PATH holds only the Windows PATH that WSL interop appends (`which dsh` hits `/mnt/c/Users/…/AppData/Local/pnpm/bin/dsh`) while the Linux-side pnpm global store (`~/.local/share/pnpm/global/v11/<hash>/node_modules/@deepseek-ai/dsh`, 0.1.7-rc.2, genuinely installed) was scanned by no layer at all → managed resolution answered `RUNTIME_NOT_INSTALLED` → `auto` fell back to command mode → pnpm's POSIX `sh` shim ran its own `uname -a`, saw `*WSL2*`, `wslpath -w`-ed itself and exec'd `node.exe` (no native `node` sits next to it, which is exactly why it falls back to the Windows one) → the DSH that came up is a WINDOWS process (live pid 6443: `/proc/<pid>/comm` = `node.exe`, `exe → /init`; with `networkingMode=Mirrored` in this machine's `.wslconfig` that Windows loopback port is visible from WSL, so sibling windows would even ADOPT it as their shared instance). Such a process sees only Windows paths and answers `{"code":"workspace/invalid-path","message":"Workspace path is not fully qualified: …"}` to every `/home/...`, so binding could never succeed — and `assertServerResponse` dropped the server's own sentence, leaving the bare code on screen. Fixed in six places: (1) environment primitives (`runtimeEnvironment.js`: `windowsMountRoots` reads `/proc/mounts` and counts only drive-letter drvfs/9p mounts, `isForeignHostPath`, and `detectProcessEnvironment` identifying interop processes via `/proc/<pid>/comm` + `exe`, with unreachable processes reported `unknown` and never treated as foreign); (2) managed discovery now covers the Linux side (pnpm global store enumeration — `<hash>` groups are frequently SYMLINKS, so an isDirectory filter misses the only usable install, hence verification against package.json is the filter; plus version-manager `<versionRoot>/bin/node`), and every POSIX package/node candidate under a Windows mount is dropped; (3) command mode tightened (`which -a` collects all hits, `/mnt/c` hits are skipped without even stat-ing them, a shim hit is PARSED into (native node, package entrypoint) rather than spawned — the native POSIX shim re-execs `node.exe` on WSL2 by itself — and an all-Windows PATH now raises `RUNTIME_FOREIGN_ENVIRONMENT` instead of silently returning null); (4) the pre-spawn gate `assertLaunchableRuntime` refuses a runtime living on a foreign mount off win32 (both the managed and the command path go through it) and `normalizeResolvedRuntime` now carries `environment`; (5) the instance registry stamps `runtimeEnvironment` (observation first — the only way to catch a Windows child left by a pre-fix version), `adoptRunningDsh`, the `autoStart=false` reuse branch and the `autoStart=true` adoption path all refuse a foreign instance (one this window owns is stopped and unregistered, a sibling's is left alone), a post-spawn interop check covers paths with no registry evidence, and `processDiscovery` filters Windows-shaped command lines on POSIX; (6) errors became actionable (the server's `message`/`details` now reach `err.message` and `err.businessDetails`, the binding state carries an `errorCode`, and a `workspace/invalid-path` failure on a non-Windows host appends "that instance runs in another OS environment — run DSH: Restart Server" to the status page). Regression coverage: 12 `runtimeEnvironment` cases, 4 real-layout `localRuntimeResolver` cases, the POSIX shim cases in `shimResolver`/`launchMethod`, the foreign-runtime launch gate in `managedRuntimeLaunch` (fixture created under the real `/mnt/c`), a real interop command line in `processDiscovery`, six adoption-gate/cleanup/port-scan/sweep cases in `serverManager`, the server sentence in `sessionNavigation` + `workspaceClient`, the binding `errorCode`, and the new startup-error code's table shape plus bilingual templates.

- **面板里最终结论看不见、只能复制出来（2026-09-24 用户报告）**：DSH 侧 client 的回复路径 linkify 会把命中的文本节点整段**换掉**（`parent.replaceChild(fragment, node)`，每个路径包一个 `<a class="dsh-vscode-file-link">`）。DSH Web UI 的消息是 React 渲染的，React 自己持有它创建的每一个文本节点的引用；一旦被替换，React 手里的引用就**脱离文档**了。同一段消息的下一次协调——正是流式内容落定为最终答案的那一次提交——会对这个已不在子节点列表里的节点执行 `insertBefore`/`removeChild`，抛 `NotFoundError` 并**在提交中途终止**：最终结论因此从未被绘制，而文本仍在应用自己的 store 里（复制按钮照样取得到），读作「看不见，只能复制出来」。命中该 bug 的恰好是**结论**这类含路径最多的消息；不含路径的短消息不会被包裹，所以看起来只有结论坏了。修复：linkify 改为**只读**——不再创建、删除或改写应用渲染出的任何节点。下划线改用 CSS Custom Highlight API（`::highlight()` 作用在 Range 上，不触碰 DOM 树），点击改为按坐标做插入符命中测试（`caretPositionFromPoint`，旧引擎回退 `caretRangeFromPoint`）后在纯函数 `tokenAtOffset` 里解析令牌，路径上方用 body 内联 `cursor` 给出手型提示（离场/销毁时精确还原原值）；无 Highlight API 的运行时（Chromium < 105）自动退化为「可点、无下划线」。流式期间的重新着色是合并调度的（120ms），且只重读发生变更的节点，不再全页扫描。回归：`linkify.test.js` 重写为只读契约用例——apply 后文本节点**对象与 nodeValue 必须原样**、祖先中不得出现任何 `<a>`、Range 偏移正确、characterData 后旧 Range 被替换而非叠加、移除子树不泄漏 Range、点击 POST 载荷（含 `file:///` 解码与 `:line:col`）、双击/无命中/表单控件不抢点击、dispose 释放监听/observer/cursor/highlight；原有 11 个纯提取用例全部保留。部署提示：client.js 是**客户端**模块——扩展激活时内容感知同步写入 profile 后，重载侧栏 iframe（DSH: Reconnect 或重载窗口）即生效，无需重启 DSH 实例。
  The panel's final conclusion was invisible and could only be copied out (user report 2026-09-24): the DSH-side client's reply-path linkify REPLACED every matched text node (`parent.replaceChild(fragment, node)`, one `<a class="dsh-vscode-file-link">` per path). The DSH web UI renders messages with React, which holds its own reference to every text node it created; replacing one DETACHES that reference, so the next reconciliation of the same message — the streaming → final commit that lands exactly when the answer is committed — inserts or removes against a node that is no longer a child, throws `NotFoundError`, and aborts the commit mid-way: the final conclusion was never painted while its text stayed in the app's own store (the copy affordance still returned it), which reads as "invisible, only copyable". The messages that hit it are precisely the path-dense ones — the conclusions; short path-free replies were never rewritten, so only the conclusion looked broken. Fixed by making linkify READ-ONLY: it no longer creates, removes or rewrites a single node the app rendered. The underline affordance now rides the CSS Custom Highlight API (`::highlight()` over Ranges, no DOM tree involvement), a click is resolved by hit-testing the caret position (`caretPositionFromPoint`, with `caretRangeFromPoint` for older engines) and parsing the token through the pure `tokenAtOffset` helper, and a pointer cursor hint is applied as an inline `cursor` on the body (restored to its exact previous value on leave and on dispose); runtimes without the Highlight API (Chromium < 105) degrade to clickable-but-not-underlined. Repainting during streaming is coalesced (120ms) and re-reads only the nodes a mutation touched, never the whole page. Regression coverage: `linkify.test.js` was rewritten as a read-only contract suite — the very same text node object and nodeValue must survive `apply`, no `<a>` may appear anywhere in the ancestors, Range offsets must be exact, a `characterData` update replaces the node's old Range instead of stacking one, removed subtrees leak no Ranges, click POST payloads (including `file:///` decoding and `:line:col`), double clicks / misses / form controls keep their native click, and dispose releases listeners, observer, cursor and highlight registration; all eleven pre-existing pure-extraction cases are kept. Deployment note: client.js is a CLIENT module — after the extension's content-aware activation sync writes the new file into the profile, reloading the sidebar iframe (DSH: Reconnect or a window reload) picks it up; no DSH instance restart is needed.
- **更新 dsh 后侧栏 workspace 指向又错了（dsh 0.1.7 会话视图选区搬家，2026-09-24 用户报告并实证）**：dsh 0.1.7-rc.1 把「当前查看哪个会话」从 sessions 控制器里搬了出去（`ClientSessions` 头注释即写明 "view selection remains outside the Controller"）——会话列表快照不再携带 `current` 字段、`sessions.open()` 方法被移除，两者都迁到新的 `uiWorkspace` 客户端服务（`selection` 快照存储承载 `{ sessionId }`、`openSession(sessionId)` 承载切换）。插件的 `dsh_session` 跟随消费方仍按 0.1.5/0.1.6 的表面编写：`snapshot.current` 恒为 undefined（完成判定永不触发、基线永不确立），`typeof ctx.sessions.open === 'function'` 恒为 false（切换调用永不发出）——跟随循环空转满 60 秒预算后静默放弃，侧栏于是停在 Web 应用自恢复的「最近更新的工作区」上，读作「更新 dsh 版本后该插件的 workspace 指向又错了」（与 KNOWN_ISSUES #6/#78 同一症状的第三种根因：这次插件在跑、`dsh_session` 也到了页面，只是读/写两侧的 API 都没了）。修复：`startEmbeddedSessionFollow` 与 `startSessionCurrentWatcher` 改经**惰性解析**的 `uiWorkspace`（`ctx.get('uiWorkspace')`，每次 tick 重取，容忍服务在 apply 之后才挂载）读当前选区、调 `openSession()` 切换；`sessions.open`/`snapshot.current` 保留为 pre-0.1.7 的回退路径，扩展声明支持的 dsh ≥ 0.1.5-rc.2 全段继续工作。`uiWorkspace` 刻意**不**加入 `module.exports.inject`——声明了但旧运行时不存在服务的 inject 会永久 pending，整座桥（主题/剪贴板/跟随）都不再启动（与 server 侧 `apiProxy` 注入同型事故）；只有真实发生的导航尝试才消耗 open 预算（`OPEN_NO_PATH`/`OPEN_ATTEMPTED`），晚挂载的 `uiWorkspace` 不会被预算饿死。回归：`sessionFollow.test.js` 新增 5 个 0.1.7 用例（经 `uiWorkspace.openSession` 打开目标、已当前不重开、用户切换即退让、apply 后才挂载的 `uiWorkspace` 仍被使用、选区变化对外广播 `dshSessionChanged`），原 0.1.5 契约用例全部保持通过。部署提示：client.js 属于**客户端**模块——扩展激活时的内容感知同步把新 client.js 写进 profile 后，**重载侧栏 iframe（DSH: Reconnect 或重载窗口）即可生效**，无需重启 DSH 实例。
  The sidebar's workspace pointing broke again after a dsh update (user report 2026-09-24, verified against dsh 0.1.7-rc.1): 0.1.7 moved view selection OUT of the sessions controller (the `ClientSessions` header itself reads "view selection remains outside the Controller") — the session-list snapshot lost its `current` field and the `sessions.open()` method was removed, both resurfacing on the new `uiWorkspace` client service (`selection` snapshot store carrying `{ sessionId }`, `openSession(sessionId)` performing the switch). The plugin's `dsh_session` follow consumer was still written against the 0.1.5/0.1.6 surface: `snapshot.current` is always undefined (the done check never fires and no baseline is ever established) and `typeof ctx.sessions.open === 'function'` is always false (the switch is never issued) — the loop idles out its full 60s budget and gives up silently, leaving the sidebar on the web app's own restore pick, the most recently updated workspace, which reads as "the plugin's workspace pointing is wrong after updating dsh" (the third root cause with the symptom of KNOWN_ISSUES #6/#78: this time the plugin runs and `dsh_session` reaches the page — both the read and write APIs it used are simply gone). Fixed: `startEmbeddedSessionFollow` and `startSessionCurrentWatcher` now read the current selection and perform the switch through a LAZILY resolved `uiWorkspace` (`ctx.get('uiWorkspace')`, re-resolved every tick, tolerating a service that mounts after apply), with the legacy `sessions.open`/`snapshot.current` kept as the pre-0.1.7 fallback so the extension's whole declared support floor (dsh ≥ 0.1.5-rc.2) keeps working. `uiWorkspace` is deliberately NOT declared in `module.exports.inject` — a declared-but-missing inject pends forever on older runtimes and would keep the entire bridge (theme/clipboard/follow) from starting (the same failure shape as the server-side `apiProxy` inject); and only a real navigation attempt consumes the open budget (`OPEN_NO_PATH`/`OPEN_ATTEMPTED`), so a late-mounting `uiWorkspace` is never starved by the budget. Regression coverage: five new 0.1.7 cases in `sessionFollow.test.js` (target opened via `uiWorkspace.openSession`, already-current not re-opened, user switch stands the follow down, a `uiWorkspace` mounted after apply is still used, selection changes announce `dshSessionChanged`), with every pre-existing 0.1.5-contract case still passing. Deployment note: client.js is a CLIENT module — after the extension's content-aware activation sync writes the new client.js into the profile, reloading the sidebar iframe (DSH: Reconnect or a window reload) picks it up; no DSH instance restart is needed.
- **多窗口同时启动仍然偶发起不来（2026-09-20 用户报告，机器日志实证）**：上一轮收养竞态修复后仍有残留，本轮从本机 exthost 日志与 spawn 日志定位到**两个新的独立根因**，全部修复：① **就绪预算冷启动不足**——健康等待硬编码 30s，而 dsh 的**当天第一次启动**实测 55.7s（温启动仅 ~9s）：N 个窗口同时激活时每个窗口都 spawn 一个冷的 dsh 引导（同机器同时加载同一依赖树 + 杀毒扫描互相争抢），30s 一到就把**正在正常引导的子进程杀掉**（现场日志：连续多条 "did not become ready within 30s" + 一串 0 字节 spawn 日志），Retry 又是新的冷启动，循环多次直到某次恰好挤进 30s。现在首次 spawn 的就绪预算放宽到 120s（`_hasEverBeenReady` 落地后回落 30s），真故障仍走事件驱动的 `SPAWN_EXITED_EARLY` 快速失败，不受预算放宽影响；超时击杀后补一次有界端口释放等待，Retry 不再探测到垂死监听而把端口漂移到 3081/3082。② **共享模式等待期收养**——健康轮询里每 4 轮（≈2.8s）对配置端口做一次静默收养检查：赢家实例一变得可收养（注册表 token 落盘），其它窗口立即放弃自己的重复引导并收养，N 路冷引导风暴就地收敛，而不是等每个输家烧完自己的就绪预算。③ **孤儿清扫可能误杀刚 spawn 的子进程（PID 复用）**——清扫在锁外按注册表条目 pid 树杀"属主已死"的进程，但 Windows 会迅速复用 PID：现场日志里同一窗口先 "terminated 13908"（死窗口条目），数秒后自己的新子进程（恰好复用 13908）"exited unexpectedly"。现在每次击杀前用进程创建时间与条目写入时间比对（`_processCreatedBeforeMs`，Windows 走 PowerShell `CreationDate.ToFileTime()`，POSIX 走 `ps -o etimes`），创建时间晚于条目 = 复用 PID，跳过击杀（仅丢弃陈旧条目）；无法验证时保持旧行为。④ **注册表锁在 N 窗口风暴下趋近超时**——锁内 `_isProcessAlive` 逐条目同步跑 tasklist（每次 50–150ms），多窗口并发激活把锁持有时长推向 3s 超时线，超时后无锁继续会重新打开"丢条目"竞态。现在存活检查加 1.5s TTL 缓存（只影响记账，从不把关击杀），锁内临界区不再被 tasklist 拖长。回归：`test/unit/simultaneousStart.test.js` 新增「慢引导输家等待期收养」用例，`test/serverManager.test.js` 新增「复用 PID 不击杀」「显式短就绪预算快速 HEALTH_TIMEOUT」用例；顺带修复 simultaneousStart 测试在 Windows 上因假 runtime 缺 `.exe` 后缀而必挂的平台问题。
  Multi-window simultaneous start still failed intermittently (user report 2026-09-20, proven from this machine's own exthost logs) — after the previous adoption-race fix, two further independent root causes remained, both fixed: (1) **cold readiness budget**: the health wait was a hard 30s, but dsh's FIRST boot of the day measured 55.7s (warm ~9s) — N windows activating at once each spawn their own cold dsh boot (concurrent loads of the same dependency tree plus antivirus contention), the deadline then killed HEALTHY booting children (field logs: chains of "did not become ready within 30s" plus 0-byte spawn logs), and each Retry started another cold boot until one squeezed under 30s. The first spawn per extension host now gets a 120s budget (falling back to 30s once `_hasEverBeenReady`), while genuine breakage still fast-fails via the event-driven SPAWN_EXITED_EARLY; the deadline kill also waits bounded for the port to be released so an immediate Retry no longer probes a dying listener and drifts the port to 3081/3082. (2) **mid-wait sibling adoption (shared mode)**: the health poll now re-checks the configured port for an adoptable sibling every 4 rounds (≈2.8s) — the moment the winner becomes adoptable (registry token published) every other window abandons its duplicate boot and attaches, collapsing the N-concurrent-boot storm instead of idling out each loser's full budget. (3) **the orphan sweep could tree-kill a window's freshly spawned child (pid reuse)**: the sweep kills "dead-owner" entries by pid outside the lock, but Windows recycles pids aggressively — field logs show one window's sweep "terminated 13908" and, seconds later, that same window's own new child (reusing pid 13908) dying as "exited unexpectedly". Every sweep kill now re-verifies process identity against the entry's write time (`_processCreatedBeforeMs`, PowerShell `CreationDate.ToFileTime()` on Windows, `ps -o etimes` on POSIX): a process created after the entry is a recycled pid and is skipped (the stale entry is still dropped); an unverifiable system keeps the legacy behavior. (4) **the registry lock drifted toward its timeout under N-window storms** — the in-lock `_isProcessAlive` runs one tasklist per entry (50–150ms each) and concurrent activations pushed lock holds toward the 3s give-up point, past which mutations proceed unlocked and the lost-entry race reopens; liveness answers now cache for 1.5s (bookkeeping only — it never gates a kill) so lock critical sections stay short. Regression coverage: "slow-booting loser adopts mid-wait" in `test/unit/simultaneousStart.test.js`; "recycled pid is never killed" and "explicit short readyTimeoutMs fails HEALTH_TIMEOUT fast" in `test/serverManager.test.js`; also fixed the simultaneousStart tests failing on Windows because their fake runtime lacked the `.exe` suffix the native entrypoint check requires.
- **插件桥接端点在运行中的实例上 404 → LM 路由 / Tab 补全 / 打开链接不可用（2026-09-18 登记，2026-09-19 修复）**：`dsh-vscode-integration` 的桥接路由（`/api/lm/*`、`/api/fim`、`/api/vscode/open-link`）只在 DSH 进程 spawn env 里存在对应功能键时才挂载，而 env 是**启动时快照**——后开功能、收养的共享实例、旧版扩展启动的实例永远挂不上路由，请求落进 `/api` 前缀 fetch 桥得到裸 `404 not found`（已认证）或围栏 401。实测复现并修复验证于 dsh 0.1.5-rc.2。修复：① 插件（0.8.0）三组路由**始终挂载**、按请求降级——未配置时 `503 fim-not-configured` / `503 editor-links-unavailable`（带操作指引），路由配置改由 `lib/runtimeConfig.js` 活配置存储承载（spawn env 仅作引导）；② 新增 `POST /api/vscode/configure`（Bearer `DSH_VSCODE_CONFIGURE_TOKEN`）：扩展把 FIM（token 集合 upsert + 上游 endpoint/key）、LM（token 集合）、editor-links（桥 endpoint/token）**运行时**推给运行中的实例，共享实例上多窗口各自注入自己的 per-window token；③ 扩展生成 per-window configure token 注入每次 spawn env，并作为 `configureToken` 字段随实例注册表（与 `authToken` 同一 0600 文件）记录，`_reuseHandle`/收养路径带回句柄——收养窗口因此也能配置它没有亲手启动的实例；`bindServer`（含 spawn / 复用 / 收养）与三处功能 env 变更点均触发尽力而为的推送（404 → 诊断提示重启，401 → 提示该实例非本扩展管理，网络失败静默留待下次）。
  Plugin bridge endpoints 404'd on a running instance — LM routing / tab completion / open-link unavailable (registered 2026-09-18, fixed 2026-09-19): the `dsh-vscode-integration` bridge routes (`/api/lm/*`, `/api/fim`, `/api/vscode/open-link`) mounted only when the DSH process env carried their feature keys, but that env is a SPAWN-TIME snapshot — a later toggle, an adopted shared instance, or an instance spawned by an older build never mounted the routes, and requests fell into the `/api` prefix fetch bridge answering a bare `404 not found` (authenticated) or a fence 401. Reproduced and fix-verified live on dsh 0.1.5-rc.2. Fix: ① plugin 0.8.0 mounts all three route groups ALWAYS and degrades per request — an unconfigured instance answers `503 fim-not-configured` / `503 editor-links-unavailable` with actionable guidance; route config now lives in a mutable store (`lib/runtimeConfig.js`, spawn env as bootstrap only); ② new `POST /api/vscode/configure` (Bearer `DSH_VSCODE_CONFIGURE_TOKEN`): the extension pushes FIM (upsert token set + upstream endpoint/key), LM (token set) and editor-links (bridge endpoint/token) config to a RUNNING instance, and on a shared instance each window adds its own per-window tokens; ③ the extension generates a per-window configure token into every spawn env and records it in the instance registry (`configureToken`, same 0600 file as `authToken`); `_reuseHandle`/adoption carry it on the handle so an adopting window can configure an instance it did not spawn; `bindServer` (spawn / reuse / adopt) and the three feature-env change sites fire a best-effort push (404 → restart hint in diagnostics, 401 → not-extension-managed hint, network errors silent until the next push).
- **多窗口同时启动时部分窗口 DSH 起不来（实测复现，2026-09-18 用户报告）**：环境共享模式下，N 个窗口同时激活时都会探测到配置端口空闲、各自 spawn，输掉端口竞争的窗口子进程死于 EADDRINUSE——随后它只有**一次**收养尝试，而赢家实例「变得可收养」要等两件事：HTTP 监听起来 + 赢家窗口自己的健康轮询（700ms 节拍）把带 `authToken` 的注册表条目落盘。真实 socket 复现：输家在 **t+304ms** 就以 `SPAWN_EXITED_EARLY` 失败，赢家 **t+1755ms** 才可收养——窗口停在「DeepSeek Harness unavailable」直到用户手点 Retry，症状呈「偶发」（取决于同时启动的窗口数与 IO 负载）。修复：① `adoptRunningDsh` 新增有界 settle 循环（`settleMs`，500ms 节拍），每轮重探测并重读注册表 token，赢家一就绪立即收养；② Step C 竞态路径按「兄弟是否存在」伸缩预算（进程扫描或端口非 refused ⇒ 12s，否则 2s 快速失败）；③ Step A/B 收养也带 4s settle，且进程发现不再无脑跳过配置端口——端口「已被占但静默」（正在启动的兄弟）+ 扫描恰好发现它在同一端口时改为收养，堵住「静默扫到 3082 起第二个实例」的重复实例路径；④ 实例注册表写改原子发布（temp+rename）并引入跨进程文件锁（O_EXCL + 过期接管，超时则无锁继续）：并发激活期的 read-modify-write 此前会丢条目——最坏丢掉刚落盘的赢家条目（连带 `authToken`），该实例从此对所有窗口不可收养，各窗口只能各起一个。回归测试：`test/unit/simultaneousStart.test.js`（竞态收养、无兄弟快速失败、跨进程并发写零丢失、并发 cleanup 不擦新条目、原子写无临时文件残留），另有手动复现脚本 `test/manual/simultaneous-start-race.demo.js`（修复前 FAILED，修复后 ADOPTED）。
  Some windows failed to start DSH when many VS Code windows launched at once (reproduced live, reported 2026-09-18): in environment-shared mode N simultaneously activating windows all probe the configured port as free and each spawns; the port-race losers die of EADDRINUSE and then got exactly ONE adoption attempt — but the winner only becomes adoptable once its HTTP listener is up AND its own window's health poll (700ms cadence) has finalized the registry entry carrying the `authToken`. Real-socket reproduction: the loser failed with `SPAWN_EXITED_EARLY` at **t+304ms** while the winner became adoptable at **t+1755ms** — the window sat on "DeepSeek Harness unavailable" until a manual Retry, with the intermittent look of the bug driven by window count and IO load. Fixed: (1) `adoptRunningDsh` gains a bounded settle loop (`settleMs`, 500ms cadence) that re-probes and re-reads the registry token each round, adopting the winner the moment it is ready; (2) the Step C race path scales its budget by sibling evidence (process scan or a non-refused port ⇒ 12s, otherwise a 2s fast-fail); (3) Step A/B adoption also settles for 4s, and process discovery no longer skips the configured port unconditionally — a port that is occupied-but-silent (a booting sibling) discovered on exactly that port is now adopted, closing the silent "scan forward and spawn a second instance on 3082" duplicate path; (4) instance-registry writes are now atomic publishes (temp+rename) behind a best-effort cross-process file lock (O_EXCL with stale takeover, proceeding unlocked on timeout): concurrent activations used to lose entries in the read-modify-write — worst case the winner's just-written entry (and its `authToken`), after which that instance was unadoptable by every window and each spawned its own. Regression tests in `test/unit/simultaneousStart.test.js` (race adoption, no-sibling fast-fail, zero-loss cross-process concurrent writes, concurrent cleanup never erases a fresh entry, atomic writes leave no temp files), plus the manual reproduction script `test/manual/simultaneous-start-race.demo.js` (FAILED before the fix, ADOPTED after).
- **插件注入声明让每次带 overlay 的启动全灭 → 实例无插件运行 → 新开窗口的工作区在侧栏不跟随**：dsh-vscode-integration 的服务端入口声明 `inject = ['apiProxy', 'tools', 'llm', 'webServer']`，而 `apiProxy` 是 typert 网关（dsh ≥ 0.1.3-alpha.2）已不存在的旧协议服务——cordis 对「声明了但永不出现」的注入保持 pending，启动期的 `assertEntriesActivated` 于是以 "1 entry did not activate" **让整个 DSH 进程退出（exit 1）**；扩展的 spawn 自愈看到「带 --patch 早退」就**去掉 --patch 重试**，实例起来了但完全没有这个插件。后果：`dsh_session`（iframe 查询参数）从此没有任何消费方——每个新开的 VS Code 窗口（窗口 2、3…）在 API 层正确绑定自己的会话后，侧栏 iframe 里的 DSH Web 应用照旧自动打开「最近更新的工作区」（共享实例上通常是**另一个窗口**的工作区），新窗口的工作区看起来「没有正确绑定」；窗口 1 因自身工作区恰好最近活跃而看不出异常，症状呈「偶发」。修复：inject 移除 `apiProxy`（`['tools', 'llm', 'webServer']`），旧协议的 `host.openPath` 桥改为**服务存在才挂接**（守卫式访问，不再声明依赖）；带 overlay 的启动实测由 exit 1 变为正常就绪，插件 client.js（`startEmbeddedSessionFollow` 等）重新出现在 boot page 的插件清单里。自愈提示同步点名后果（无插件运行 ⇒ `dsh_session` 跟随/主题/剪贴板桥失效），不再静默降级。附 boot-contract 回归测试（inject 永不声明 typert 上不存在的服务）。
  The plugin's declared inject aborted every overlay boot, so instances ran plugin-less and newly opened windows' workspaces never followed in the sidebar: dsh-vscode-integration's server entry declared `inject = ['apiProxy', 'tools', 'llm', 'webServer']`, but `apiProxy` is an old-protocol service the typert gateway (dsh ≥ 0.1.3-alpha.2) no longer provides — cordis keeps a declared-but-missing inject pending forever, and the boot's `assertEntriesActivated` then fails the WHOLE process ("1 entry did not activate", exit 1). The extension's spawn self-heal sees "exited early with --patch" and retries WITHOUT the overlay, so the instance came up with no plugin at all. Consequence: nothing consumed the iframe's `dsh_session` marker anymore, so every newly opened VS Code window (window 2, 3, …) — after binding its own session correctly at the API level — had its sidebar web app auto-open the most recently updated workspace instead (on a shared instance that is usually the OTHER window's workspace), which reads as "the new window's workspace never binds"; window 1's own workspace is typically the recently active one, so the bug looked intermittent. Fixed by dropping `apiProxy` from the inject (`['tools', 'llm', 'webServer']`) and applying the legacy `host.openPath` bridge guardedly only when the service exists; the overlay boot now reaches ready (verified live: exit 1 → ready line, and the plugin's client.js — `startEmbeddedSessionFollow` included — is served again on the boot page). The self-heal message now names the consequence (running plugin-less ⇒ dsh_session follow, theme and clipboard bridges inactive) instead of degrading silently, and a boot-contract regression test pins the inject surface.
- **工作区绑定偶发失败（dsh ≥ 0.1.2 鉴权围栏）**：dsh 0.1.2+ 把 Web UI 和全部 `/api` 请求关在启动 token 换取的浏览器 Cookie 之后，无 token 的探测对健康实例只会得到 401。由此：① `ensureServer` 的自持子进程复用探测把健康子进程误判为"已不再是 DSH"，在每次重复 ensure（侧栏视图就绪、Retry、配置 reconcile）时**杀掉并重启自己的 DSH 子进程**，正在进行的会话与绑定请求随之中断，绑定页报错；② 环境共享模式对健康共享实例探测失败，从不收养；③ 收养句柄不带 token，绑定 API 全部 401。修复：探测/复用/收养全程携带启动 token——自持子进程用自己 stdout 里的 token 复用探测（健康子进程不再被杀，句柄保留 token）；收养先无 token 探测（兼容旧版），可达但非 DSH 时从实例注册表记录的 spawn 日志恢复该端口的启动 token 再探测，收养句柄携带 token，鉴权围栏下的共享实例得以收养并正常绑定工作区（无注册表记录的用户手动 `dsh web` 仍不可收养，行为不变）；健康监视同步携带 token。
  Workspace binding failed intermittently under the dsh ≥ 0.1.2 auth fence: the fence 401s every tokenless request, so (1) ensureServer's own-child reuse probe misread the HEALTHY child as "no longer DSH" and killed + respawned it on every repeated ensure (view resolution, Retry, config reconcile), killing in-flight sessions and binding calls; (2) environment-shared mode never adopted a healthy fenced instance; (3) adopted handles carried no token, so every binding API call returned 401. Fixed by carrying the launch token through probe/reuse/adopt: the own child is re-probed with its own stdout token (no more spurious restarts, handle keeps the token); adoption first probes tokenless (legacy compatible) and, when a port answers but is not recognized, recovers that port's launch token from the spawn log recorded in the instance registry and re-probes, returning a tokened handle — a fenced shared instance is now adoptable and binds workspaces (a user-started `dsh web` with no registry entry stays unadoptable, unchanged); the health watch carries the token too.
- **同环境多窗口共享失效（各窗口各起一个 dsh，实测 3081 + 3082）**：共享模式「收养配置端口上的实例」这一步以探测结果的 `isDsh` 为门槛，而 dsh 0.1.2+ 的鉴权围栏对无 token 探测只回 401，健康实例被判为 `{reachable:true, isDsh:false}` → 收养被跳过；进程发现的 shell 过滤串是 `dsh.+web`，而扩展自己的受管启动形态是 `node …/@deepseek-ai/dsh/lib/bin.js --profile vscode --host … --port N --no-open`（**没有 `web` 子命令**）→ 扫描恒为空。两条路同时失效，第二个窗口于是走「自己起一个」，同一环境里出现两个实例。现在：配置端口**可达即尝试收养**（`adoptRunningDsh` 自带 token 重试，非 DSH 端点仍返回 null，真正属于别人的端点行为不变）；进程发现改为列出本环境全部进程命令行、在 JS 侧按 dsh 形态过滤（受管启动形态、`dsh web`、`dsh.cmd` 都识别，仅路径中含 "dsh" 的行不识别），本机实测由 `[]` 变为 `[3081, 3082]`。
  Shared-instance convergence failed within one environment — each window spawned its own dsh (3081 + 3082 live): the "adopt the instance on the configured port" step was gated on the probe's `isDsh`, which the dsh 0.1.2+ auth fence never reports for a tokenless probe (401 → `{reachable:true, isDsh:false}`), so adoption was skipped entirely; and process discovery filtered with `dsh.+web`, which never matches the extension's own managed launch shape (`node …/@deepseek-ai/dsh/lib/bin.js --profile vscode --host … --port N --no-open`, no `web` subcommand), so the scan always returned nothing. With both paths dead the second window took the spawn path. Adoption now fires whenever the configured port is reachable (adoptRunningDsh keeps its own token retry and still returns null for a foreign endpoint), and discovery dumps every process command line and filters for the dsh shape in JavaScript — managed launch, `dsh web` and `dsh.cmd` are all recognized, while a line that merely contains "dsh" in a path is not (live: `[]` → `[3081, 3082]`).
- **共享实例上工作区绑不上（每次切文件夹都弹同意框，拒绝即回滚）**：收养来的句柄 `owned:false`，于是 `workspace/create` 返回 `created:true` 时触发同意框；用户拒绝即 `workspace/delete` 回滚，绑定永远建立不起来。但「扩展自己起的实例」（本窗口 or 同环境另一窗口）本就不是用户需要守护的服务。现在句柄区分来源：实例注册表里有该端口的活条目 → `managed: true` + 该进程的真实 pid；绑定对 `owned` 与 `managed` 一律免同意，**用户手动 `dsh web` 起的实例（无注册表条目）仍然征求同意**。pid 同时纳入服务器身份（origin + pid），共享实例在配置端口上被替换后不再回填上一个进程的陈旧 sessionId。
  Workspace binding failed on a shared instance — every folder switch prompted for consent and a decline rolled the registration back: an adopted handle is `owned:false`, so a `created:true` workspace/create tripped the consent gate, and declining deleted the fresh registration. A server this extension started (this window or a sibling window of the same environment) is not the user's to guard. Handles now distinguish provenance: a live registry entry for that port marks the handle `managed: true` and carries the instance's real pid; binding skips consent for `owned` and `managed` alike, while an instance the user started by hand (no registry entry) still prompts. The pid also joins the server identity (origin + pid), so a replacement shared instance on the same configured port can never serve the previous process's stale sessionId.
- **切换文件夹后侧栏不跟随（残留，2026-09-18）**：工作区重绑与 iframe 重载都正常，问题在 DSH 侧的 `dsh_session` 消费方——它只在 5 秒（50 × 100ms）内等待目标会话出现在会话列表镜像里，并且**在 apply 时 `ctx.sessions` 尚未挂载就直接放弃**（两者都是静默失败：页面继续显示上一个工作区的会话）。现在：等待会话服务挂载；预算放宽到 60 秒并前 5 秒 100ms、之后 500ms 退避；以「`current` 真正变成目标」为完成条件，列表刷新把选中项重置回持久化会话时按 500ms 节流重开（上限 10 次）；一旦用户自己点了别的会话就立即退让，绝不把视图拽回去（未出现在列表 ≠ 用户另选，那是列表还在加载）。
  The sidebar still did not follow a folder switch (2026-09-18): rebinding and the iframe reload were fine — the DSH-side `dsh_session` consumer was the problem. It waited only 5s (50 × 100ms) for the target session to appear in the session-list mirror, and gave up outright when `ctx.sessions` was not mounted at apply time; both fail silently, leaving the previous workspace's conversation on screen. It now waits for the sessions service to mount, runs a 60s budget (100ms ticks for the first 5s, then 500ms), treats "`current` actually became the target" as completion, re-opens with a 500ms throttle (max 10) when a list refresh resets the selection, and stands down the moment the user picks a different session — a target that is simply not in the list yet is not a user choice, it is a list still loading.
- **围栏实例上 `dsh.switchSession` / `dsh.openSessionHistory` 列表恒为空**：两处 `listSessions` 漏传鉴权 fetch，dsh 0.1.2+ 对无 token 的 `/api` 一律 401（同文件里第三处是传对的）。
  The session pickers behind `dsh.switchSession` and `dsh.openSessionHistory` were always empty on a fenced instance: both `listSessions` calls omitted the authenticated fetch, so dsh 0.1.2+ answered 401 (a third call site in the same file already passed it).
- **绑定控制器并发竞态**：`workspaceBinding.resolve()` 在上一次绑定流程仍在飞行时（视图就绪的第二次 connect、工作区 rebind、@dsh 参与者并发解析）会启动第二个并发流程——两个流程都可能看到"无匹配会话"然后各自创建，造成重复会话；reused 实例上会重复弹同意框；两个流程交错 setState，调用方读到的绑定状态属于另一个流程，错误页与成功绑定随机错位。修复：全部绑定流程经一条 promise 链严格串行（最新 server/cwd 获胜，每个等待者由纳入它的那次流程结算）；`refresh()` 同链串行。内存绑定缓存改为**按服务器实例界定**（origin + owned pid），服务器重启/换端口/换 DSH home 后不再回填上一个实例的过期 sessionId；`bindServer`/`rebindToWorkspace` 仅在本次 resolve 确实失败（返回 null 且最新状态为 error）时渲染错误页。
  Workspace-binding controller races: a resolve() arriving while another binding pass was in flight (the view-resolution connect, a workspace rebind, a concurrent @dsh resolve) started a SECOND concurrent pass — both could observe "no matching session" and create duplicate sessions, both could prompt the consent dialog, and their interleaved setState() made callers read the other pass's state, surfacing error pages for successful binds (and vice versa). All passes now run strictly serialized on one promise chain (latest server/cwd wins; every waiter settles with the pass that incorporated it), refresh() rides the same chain, the in-memory cache is scoped per server instance (origin + owned pid) so a restart/port-shift/home-switch can never serve the previous instance's stale sessionId, and the sidebar renders the binding error page only when its own resolve actually failed (null result with the latest state in error).
- **侧栏/面板内嵌 DSH 界面报「dsh web authentication required」**：dsh 0.1.2+ 的浏览器凭据是启动 token 换取的 `SameSite=Strict` 签名 Cookie，而 VS Code webview 的文档源是 `vscode-webview://`，内嵌 iframe 属于**跨站**上下文——该 Cookie 既存不住也发不出（RFC6265bis 的 site-for-cookies 取顶层站点），iframe 于是落在 dsh 的 401 正文页上；把 token 放进 iframe URL 也救不了：dsh 对任何带 `token` 参数的请求一律 303 重定向到干净的 `/`，`dsh_embed` / `dsh_session` / `dsh_theme` 反而永远到不了 Web 应用。修复（SM-3）：扩展宿主为**有围栏**的实例（句柄带 launch token）起一个仅回环的**认证反向代理**，由代理把 token 换来的 Cookie 连同 dsh 期望的 Host/Origin 注入上游，浏览器侧无需持有任何凭据；代理直接提供 `/`，查询标记原样抵达应用（会话跟随/主题/嵌入标记首次真正生效）。**访问控制不能照搬 dsh 的 `/api` 围栏**：那道围栏拒绝一切 `sec-fetch-site: cross-site` 请求，是因为它守的是 dsh 自己文档发出的同源调用；而代理的**文档加载本身就是跨站的**（`vscode-webview://` → 回环），照搬的结果是 iframe 首次请求就收到纯文本 `forbidden`，内嵌界面完全打不开。代理因此改为：文档加载由**每实例随机能力值**（`dsh_gate`，只存在于扩展注入的 embed URL 中，转发上游前剥掉）放行，其余请求维持 dsh 同姿态——仅绑定回环、Host 必须是回环权威（DNS rebinding 页面带的是攻击者域名，直接拒绝）、跨站请求与「`Origin` 不等于本次请求所寻址的权威」一律拒绝（应用经代理同源发出的 API/XHR/WebSocket 因此都在围栏内）；`Origin` 比对的是请求自身的 Host 而非代理监听端口，WSL / Remote-SSH 端口转发把代理改址为 `localhost:<转发端口>` 后依然成立。上游 401 时强制重新换取 Cookie 并重试一次；WebSocket（`/api/remote.mux`）同样经代理隧道并携带 Cookie。旧版无围栏运行时仍直连、行为不变；「在浏览器中打开」仍指向带 token 的直连 URL（真实浏览器可正常持有 Cookie），代理 URL 只进 iframe。
  Embedded DSH UI reported "dsh web authentication required": dsh 0.1.2+ authenticates browsers with a `SameSite=Strict` signed cookie minted from the launch token, but a VS Code webview document lives at `vscode-webview://`, making the embedded iframe a CROSS-SITE context where that cookie can neither be stored nor sent (RFC6265bis computes site-for-cookies from the top-level site) — so the iframe lands on dsh's 401 body page. Putting the token in the iframe URL cannot help either: dsh answers every request carrying a `token` parameter with a 303 to a clean `/`, so `dsh_embed` / `dsh_session` / `dsh_theme` never reach the web app. Fix (SM-3): the extension host runs a loopback-only authenticating reverse proxy for fenced instances (handles carrying a launch token); it injects the token-derived cookie plus the Host/Origin dsh expects, so the browser holds no credential at all. Because the proxy serves `/` directly, the query markers finally reach the app (session follow, theme and embed markers work for the first time). Access control cannot copy dsh's own `/api` fence verbatim: that fence rejects every `sec-fetch-site: cross-site` request because it guards same-origin calls made by a document dsh itself served, while the proxy's document load is cross-site by nature (`vscode-webview://` → loopback) — copied verbatim it answered the iframe's very first request with a plain-text `forbidden` and the embedded UI never opened. The proxy therefore admits the document load with a per-proxy random capability (`dsh_gate`, present only in the embed URL the extension injects and stripped before the upstream hop), and keeps dsh's posture for every other request: loopback bind only, loopback Host required (a DNS-rebinding page carries the attacker's name and is rejected), and cross-site requests or an `Origin` that does not name the authority the request was addressed to rejected (the app's API/XHR/WebSocket traffic is served by the proxy and therefore same-origin, so it stays inside that fence; the `Origin` is compared against the request's own Host rather than the listen port, which keeps it true under WSL / Remote-SSH port forwarding, where asExternalUri re-addresses the proxy as `localhost:<forwarded-port>`). An upstream 401 forces one re-exchange plus retry; WebSockets (`/api/remote.mux`) tunnel through with the cookie. Unfenced runtimes keep the direct URL, and "Open in browser" still targets the token-carrying direct URL (a real browser can hold the cookie); only the iframe uses the proxy.

### Added / 新增

- **跨窗口共享 DSH 实例（`dsh.share.mode = "environment"`，新默认）**：同一 OS 环境的所有 VS Code 窗口收敛到**一个** DSH 实例——第一个窗口启动（持有所有权），其余窗口经配置端口探测或本环境 `dsh web` 进程扫描**收养**该实例（永不停止）；实例在仍有窗口附着时保持运行，属主退出不再杀进程，激活期孤儿清理只在属主与全部附着窗口都退出后回收。**Windows 与 WSL 天然隔离**：探测/扫描都以扩展宿主所在 OS 为界；未显式设置 `dsh.port` 的 WSL 窗口使用默认端口 3081，避免 WSL2 localhost 转发导致跨环境误收养（显式端口与用户自管模式仍按原值）。共享模式下 DSH 侧 watchdog 关闭（实例必须活得比启动窗口久）；注册表新增 attachers 记录驱动收养保护与清理判定；`dsh.stopServer` / 重启为强制停止，关闭视图与 VS Code 退出尊重收养保护。`window`（旧值）保持每窗口一实例的旧行为。**启动 token 随实例落进注册表**（条目新增 `authToken`，读取时优先于 spawn 日志，日志兜底兼容旧条目），文件权限收紧到 `0600`——这是围栏实例能被兄弟窗口收养的凭据，也是注册表里本就存在的 spawn 日志路径的同一份秘密；收养窗口据此探测、绑定、并在实例注册表里登记 attachers。
  Cross-window shared DSH instance (`dsh.share.mode = "environment"`, the new default): every VS Code window of one OS environment converges on ONE instance — the first window starts it (owned), the rest adopt it via the configured-port probe or this environment's own `dsh web` process scan and never stop it; the instance survives its spawning window's exit, and the activation sweep reclaims it only after the owner AND every attached window are gone. Windows and WSL stay separate: probing and process discovery are scoped to the extension host's OS, and a WSL window without an explicit `dsh.port` uses its own default port 3081 so WSL2 localhost forwarding cannot cross-adopt (explicit ports and user-managed mode are honored verbatim). The DSH-side watchdog is off in shared mode; the instance registry gains attacher records that drive adopter-aware exits; `dsh.stopServer` and restarts force-stop, while view close and VS Code exit respect the protection. `window` keeps the legacy per-window behavior. The instance's **launch token is recorded in the registry** (new `authToken` entry field, preferred over the spawn log on read, with the log as the legacy fallback) and the file is tightened to mode `0600` — that token is what makes a fenced instance adoptable by a sibling window, and it is the same secret the already-recorded spawn-log path carries; adopting windows use it to probe, bind and register themselves as attachers.

### Changed / 变更

- **迁移到 typert 线上协议（要求 dsh ≥ 0.1.5-rc.2）**：硬编码 dsh 新版网关协议，不再做旧协议兼容。所有 HTTP 调用改为斜杠式 JSON-RPC（`POST /api/session/list`、`/api/session/create`、`/api/session/rename`、`/api/workspace/create`、`/api/workspace/delete`），事件流全部改走 `/api/remote.mux` WebSocket（内置零依赖 RFC6455 客户端）。会话跟随（@dsh 实时文本、DSH Changes 工具归因回填）改由 WS「快照 + 事件帧」承载；`session/prompt` 的请求 id 改为客户端生成（`crypto.randomUUID()`）；变更树回填从 `session.export` ZIP 细读改为 follow 快照的 `records` 尾部。**移除且无降级兜底**的旧端点：`session.list` / `workspace.list` / `events.mux` / `session.export` ——低于 0.1.5-rc.2 的 dsh 无法与此扩展协同工作（诊断里的 `supported` 标志同步以 0.1.5-rc.2 为支持底线）。
  Migrated to the typert wire protocol (requires dsh ≥ 0.1.5-rc.2), hardcoded with no legacy fallback: every HTTP call is now slashed JSON-RPC (`POST /api/session/list`, `/api/session/create`, `/api/session/rename`, `/api/workspace/create`, `/api/workspace/delete`) and every event stream rides a WebSocket on `/api/remote.mux` (zero-dependency hand-rolled RFC6455 client). Session follow (live @dsh text, changes-view tool attribution) works off WS snapshot + event frames, `session/prompt` request ids are client-minted (`crypto.randomUUID()`), and the changes-view backfill reads the follow snapshot's `records` tail instead of the `session.export` ZIP. **Removed with no fallback:** `session.list` / `workspace.list` / `events.mux` / `session.export` — dsh builds below 0.1.5-rc.2 cannot work with this extension (the diagnose `supported` flag uses 0.1.5-rc.2 as the supported floor too).

## [1.1.3] - 2026-09-04

### Fixed / 修复

- **变更树不再抢走编辑器焦点（2026-09-04 用户报告）**：1.1.x 把每个新 journal 条目都 `reveal` 到 `dsh.changes` 视图并带 `select+focus` 与 `dsh.changes.focus`——watcher 兜底层把用户自己的每次保存都记为 external 条目，于是打字→保存→焦点被偷到树视图→无法继续输入，循环发生。现在：① `reveal` 默认 `focus:false`（选中行+滚动可见，绝不偷焦点），显式传 `focus:true` 才触发聚焦命令；② 只有等审批的 bridge 条目才 surface，工具归因与 external 条目仅静默刷新树；③ 待审批计数改由视图 badge 承担提醒（非侵入，VS Code Git 视图同款礼仪）。
  The changes tree no longer steals editor focus: every new journal entry — including each external save the watcher records — was revealed with select+focus plus the focus command, making the editor untypeable mid-typing. reveal now defaults to focus:false (select + scroll only), only approval-pending bridge entries surface in place (attributed/external edits refresh silently), and the pending count rides the view badge instead.
- **profileBundleGuard 保守分支**：dshPackageRoot 未解析时，官方 in-box 命名空间 `@deepseek-ai/*` 不再被误判为孤儿剥掉——运行时能从自身安装解析它们，剥掉会破坏可启动的 profile；仅第三方名字在无安装根时构成可证明孤儿。
  profileBundleGuard conservative branch: without a resolved dsh package root, official in-box `@deepseek-ai/*` entries are no longer stripped as orphans (the runtime resolves them from its own install); only third-party names are provable orphans then.

## [1.1.2] - 2026-09-04

1.1.0 / 1.1.1 为 Marketplace 中间构建（无独立 git tag），本条目合并记录 1.0.2 以来的全部用户可见变更；源码以 v1.1.2 基线一次性同步入库（5c0bd3c）。
1.1.0 / 1.1.1 were interim Marketplace builds without their own tags; this entry consolidates every user-visible change since 1.0.2 (source landed as the single v1.1.2 baseline sync).

### Fixed / 修复

- **变更评审语义重排（pending → Accept → Undo）**：此前桥推送的编辑立即 `applyEdit` 落盘、Accept 仅记账、Undo 的增量反向区间会被 applyEdit 拒绝（区间漂移）。现在 `vscode/changes/push` 只记 journal 并刷新树（**不写盘**）；Accept 才执行写盘（失败保持 pending 并弹可见错误）；Undo 对 pending 条目直接丢弃、对已接受条目用快照整文件替换式还原，规避区间漂移。
  Changes-review semantics re-sequenced: bridge pushes land as pending journal entries (never written to disk); Accept performs the write (failures keep the entry pending with a visible error); Undo drops pending entries and restores accepted ones via whole-file snapshot replacement instead of drifting reverse ranges.
- **@dsh 参与者三连修**：会话按工作区复用（不再每条消息新建，根治会话爆炸）；新会话经 sessionTitler 一次性重命名为可读标题（每会话至多一次 rename、失败静默不重试）；会话 id 双前缀派生去重。
  @dsh participant fixes: per-workspace session reuse (no more session explosion), one-shot readable session titling, and double-prefix id de-duplication.
- **终端回读（issue #7）**：`terminal/create` 订阅 `onDidWriteTerminalData`（terminalDataWriteEvent API proposal）写入环形缓冲，`terminal/read` 从此能读到终端输出。
  Terminal read-back: terminal/create subscribes to onDidWriteTerminalData into a ring buffer so terminal/read returns actual output.
- **dshVersion 探测补全（issue #5）**：localRuntimeResolver 的包 version 读取失败路径修复，Diagnose 不再误报 unknown，主题跟随 / toolsV3 门控随之恢复。
  dshVersion probe: the package version read failure path is fixed, so Diagnose stops warning unknown and the theme/toolsV3 gates recover.
- **回复路径 linkify**：DSH 侧 client 对消息容器内的 `file:///` 与工作区相对路径（含 `:line`）包可点元素，点击经 text-document 桥在本窗口打开。
  Reply linkify: file:/// and workspace-relative paths (with :line) in message containers become clickable and open in this window through the bridge.

### Added / 新增

- **变更追踪三层（C1/C2/C2.5）**：① 桥内审批层（既有）；② 工具层归因——editEventProjector 骑乘 DSH 会话事件流（session.export 尾部有限回扫 + events.mux 长订阅）把每个 tool/call 归因为变更树条目；③ watcher 兜底——全工作区 FileSystemWatcher + 500ms 去抖 + (path, mtime±1s) 去重 + before-snapshot（≤1MiB），>20 事件/秒持续 5s 熔断降级为 60s 只读 git 轮询；尊重 `files.watcherExclude`。变更树按来源分组（桥内审批 / 工具 / 外部变更）+ `dsh.changes.toggleScope` 过滤；新设置 `dsh.changes.observe-tools`（默认 true）。
  Three-layer change tracking: bridge-approval (existing), tool-call attribution riding the DSH session event stream, and a watcher fallback with debouncing, dedup, snapshots and a rate-limit circuit breaker; the tree groups entries by source with a scope toggle; new `dsh.changes.observe-tools` setting (default on).
- **断点桥（issue #8）**：桥 v3 新增 `vscode/debug/listBreakpoints | addBreakpoints | removeBreakpoints`（官方 API 簿记、1-based 入参转换、单次调用上限防护），方法表 32→34。
  Breakpoint bridge: vscode/debug/listBreakpoints, addBreakpoints and removeBreakpoints join bridge v3 (official-API bookkeeping, 1-based conversion, per-call caps); the method table grows 32 → 34.
- **MCP env 密钥联动（零输入）**：env 展开缺键时先查 VS Code secretStorage 同名键，命中免问；键名含 KEY/TOKEN/SECRET 时以密码框询问；询问结果回存 secretStorage。
  MCP env secret linkage: missing env keys consult secretStorage first, credential-looking names prompt with password masking, and answers are stored back.
- **HMR 守卫**：对齐上游 0.1.2-alpha.1 的 shipped-profile 默认，在 profile patch 中显式禁用 server module HMR——老运行时上模块热重载会打断一切在途工具调用（2026-09-03/04 两次 live incident）；新运行时上冗余无害，守卫无条件应用。
  HMR guard: the profile patch now disables server module HMR (matching the upstream 0.1.2-alpha.1 shipped default); module reloads on older runtimes broke every in-flight tool call. Redundant but harmless on newer runtimes.
- **Diagnose 改版**：分区 QuickPick（服务 / 桥 / 兼容性 / 插件），错误码转为人话 + 建议动作，JSON 全文留 OutputChannel。
  Diagnose rework: a sectioned QuickPick (service / bridge / compatibility / plugins) with human-readable errors and suggested actions; raw JSON stays in the output channel.
- **Onboarding 改版 + FIM 零输入配置**：profile 步列出已有 profiles；feature 步补描述；新增可选「Tab 补全配置」步（端点 + key + 重启三并一）。
  Onboarding rework: the profile step lists existing profiles, feature steps carry descriptions, and an optional tab-completion step bundles endpoint + key + restart.
- **主视图三层入口（U12/U13）**：`Ctrl+Alt+N` 新实例、editor/title DSH 图标、`dsh.multiInstance.entry` 默认开；面板支持分栏停靠。
  Three main-view entries: Ctrl+Alt+N for a new instance, an editor/title DSH icon, and multiInstance.entry defaulting on; panels dock side by side.
- **快改批（M-A）**：状态栏可点击开关侧栏；`dsh.fim.*` / `features.*` / `bridge.*` 设置变更弹「立即重启?」；MCP forget 下拉化（列 consent 记录，全程无手输）；newSession / switchSession 成功后自动 reveal 侧栏；变更树空态引导文案（viewsWelcome）；实际端口 ≠ 3080 时状态栏 tooltip 标注。
  Quick-fix batch: clickable status bar, restart-now prompts on relevant setting changes, dropdown MCP forget, sidebar reveal after session commands, an empty-state welcome in the changes tree, and the effective port surfaced in the tooltip.
- **findFiles 防护**：桥 handler 加 5s 超时 + 默认 exclude（node_modules / .git / dist / out），超时返回带提示的空结果。
  findFiles guard: a 5s timeout and default excludes keep runaway searches from hanging the bridge.

### Changed / 变更

- `dsh.keybindings.ctrlL` 默认 false → **true**（Ctrl+L 仅把选区加入草稿、绝不发送，低风险）；Ctrl+K 保持 opt-in，onboarding 提供「启用并绑定键位」一键项。
  dsh.keybindings.ctrlL now defaults to true (Ctrl+L only appends the selection to the draft, never sends); Ctrl+K stays opt-in with a one-click enable-and-bind onboarding item.
- `dsh.multiInstance.entry` 默认 false → **true**。
  dsh.multiInstance.entry now defaults to true.
- 变更树条目语义细化（pending / legacy / accepted），右键操作按状态门控显示。
  Changes-tree entries carry refined states (pending / legacy / accepted) with state-gated context actions.

## [1.0.2] - 2026-08-28

### Fixed / 修复

- **FIM 路由从未被同步进 DSH home（1.0.1 回归）**：`src/dshIntegration.js` 的 `INTEGRATION_FILES` 清单漏列 `lib/fimRoutes.js`——扩展每次激活同步插件时永远不带这个文件，DSH 侧 `/api/fim` 路由无从挂载，Tab 补全服务端形同虚设。现已加入清单，并在升级后首次激活时自动补齐运行副本。
  The plugin sync list omitted `lib/fimRoutes.js`, so the DSH-side `/api/fim` route never materialized; the file list now includes it and the running copy self-heals on the next activation.

## [1.0.1] - 2026-08-28

### Added / 新增

- **FIM Tab 补全服务端补齐（`/api/fim`）**：此前 tab-completion 只有扩展侧客户端——每次补全请求打到 DSH 后 404 静默返回空。1.0.1 在 DSH 侧 `dsh-vscode-integration` 插件内实现 `POST /api/fim`：Bearer 桥令牌鉴权（timing-safe）、调用 OpenAI 兼容 completions 上游（DeepSeek-Coder FIM 模板，可用 `DSH_FIM_TEMPLATE` 覆盖）、流式增量以客户端约定的 `data: {"text":...}` + `[DONE]` 帧回传、8s 上游超时、全程故障围栏（WebRoute 内异常绝不逃逸）。
  FIM tab completion previously shipped a client only — every request 404'd silently. 1.0.1 implements the missing `POST /api/fim` inside the DSH-side integration plugin: timing-safe bearer auth, an OpenAI-compatible completions upstream (DeepSeek-Coder FIM template, overridable via `DSH_FIM_TEMPLATE`), streamed deltas re-emitted in the client's `data: {"text":...}` + `[DONE]` frame format, an 8s upstream timeout, and full fault containment.
- **新设置 `dsh.fim.baseUrl`**（machine scope）：上游 FIM 端点完整 URL，与 `Set DSH FIM API Key`（secretStorage）一起经 spawn env 注入（`DSH_FIM_BASE_URL`/`DSH_FIM_API_KEY`）；两者齐备并重启 DSH 服务后 Tab 补全真正可用，缺失时 `/api/fim` 返回带指引的 503。
  New `dsh.fim.baseUrl` setting (machine scope): full upstream FIM endpoint URL, injected alongside the secretStorage API key into the DSH spawn env; tab completion becomes actually usable once both are set and the DSH server restarted, otherwise /api/fim answers a guided 503.

### Changed / 变更

- **README 精简为产品视角**：一句话定位 + 能力 bullet + 兼容性 + 安装 + 使用 + 配置表，删除全部面向开发者的长文（交互保证/隔离模式/桥接矩阵/exports/错误码/FAQ/实现原理）。
  READMEs slimmed to a product-first structure: one-line pitch, capability bullets, compatibility, install, usage, and the config table; all developer-facing long-form sections removed.

## [1.0.0] - 2026-08-28

合并 0.9.4（视图修复 + 推荐预设 + README 展示优先重构）与 feature/1.0.0（启动与自愈大改），版本统一为 1.0.0。
Merges 0.9.4 (view fix + recommended preset + showcase-first READMEs) with feature/1.0.0 (launch & self-healing overhaul); unified version 1.0.0.

### Fixed / 修复

- **--no-open 按运行时版本门控**：低于 0.1.0-rc.7 的 DSH 运行时不再因未知旗标导致托管启动必死；仍拒绝该旗标的老运行时会自动去掉它重试（serverNoOpenSelfHeal）。
  `--no-open` is now gated on the runtime version; older runtimes that still reject the flag retry without it automatically.
- （继承 0.9.4）`dsh.changes` 视图「无数据提供程序」占位错误：`when` 可见性门控 + L0 常驻 fallback provider。
  (from 0.9.4) the `dsh.changes` "no registered data provider" placeholder: `when` visibility gate + an always-registered L0 fallback provider.

### Added / 新增

- **Windows 发现范围扩大**：自动发现新增 PATH shim 扫描（`dsh.cmd` / `dsh.ps1`）与 pnpm/yarn 全局目录（`shimResolver` / `processDiscovery`）。
  Windows discovery now scans PATH shims (`dsh.cmd` / `dsh.ps1`) and pnpm/yarn global directories.
- **可配置启动**：新设置 `dsh.executablePath`（包目录、`lib/bin.js` 或 Windows shim 文件，优先于自动发现）与启动方式解析（`launchMethodResolver`）。
  Configurable launch: new `dsh.executablePath` setting (package dir, `lib/bin.js`, or a Windows shim; takes precedence over discovery) plus a launch-method resolver.
- **连接看门狗**：侧栏连接后持续监测服务端点；失联（崩溃、休眠唤醒、端口被占）时显示连接丢失页并支持一键重试，不再留死白框。
  Connection watchdog: the service endpoint is monitored once the sidebar connects; on loss the sidebar shows a reconnect page instead of a dead frame.
- **更智能的复用**：配置端口静默但其它端口已有 `dsh web` 在跑时自动复用。
  Smarter reuse: a silent configured port falls back to an already-running `dsh web` on another port.
- （继承 0.9.4）推荐预设：`dsh.features.changes-review` 与 `dsh.features.chat-participant` 默认开启。
  (from 0.9.4) recommended preset: changes-review and @dsh chat-participant default to on.

### Changed / 变更

- （继承 0.9.4）README 重构为功能展示优先（功能亮点 / 五分钟上手 / 面向开发者分隔）；内部实现笔记与规划文档移出仓库。
  (from 0.9.4) READMEs restructured showcase-first; internal impl notes and planning docs removed from the repository.

## [0.9.4] - 2026-08-27

### Fixed / 修复

- **`dsh.changes` 视图报「没有可提供视图数据的已注册数据提供程序」**：该 tree 视图在 `package.json` 中无条件声明，但数据提供程序只在 `dsh.features.changes-review` 开启时挂载，默认配置下每个用户都会看到 VS Code 的占位错误。现在 ① 视图加了 `when: config.dsh.features.changes-review` 可见性门控；② L0 阶段始终注册一个空 fallback provider，即使部分激活失败也不再出现占位错误（changes-review 开启时真 provider 重新注册并取代 fallback）。
  The `dsh.changes` tree view was declared unconditionally in `package.json` but its data provider was only mounted when `dsh.features.changes-review` was on, so every default install showed VS Code's "no registered data provider" placeholder. Now (1) the view carries a `when: config.dsh.features.changes-review` visibility gate and (2) an empty fallback provider is always registered at L0, so a partially failed activation never renders the placeholder either (the real provider re-registers and supersedes the fallback when changes-review is on).

### Changed / 变更

- **推荐预设：两个安全的 L2 特性默认开启**——`dsh.features.changes-review`（DSH 变更评审：每次写文件前仍需显式审批）与 `dsh.features.chat-participant`（@dsh 聊天参与者：只消费 DSH 会话，绝不使用 Copilot 配额）自 0.9.4 起默认 `true`，首装用户 5 分钟内即可体验变更评审树与 @dsh 流式对话。显式设为 `false` 的用户不受影响；onboarding 向导的预勾选改用目录真实默认值（顺带修复了向导把未显式设置的开关一律视为开启的旧问题）。
  Recommended preset: two safe L2 features now default to on — `dsh.features.changes-review` (every file write still needs explicit approval) and `dsh.features.chat-participant` (DSH sessions only, never Copilot quota). Existing users who explicitly set them to false are unaffected; the onboarding wizard now pre-picks real catalog defaults (also fixing the old bug that treated every unset switch as on).

- **README 重构为「功能展示优先」**：两份 README 顶部新增功能亮点（开箱即用 / 推荐开启 / 高级可选三档）、五分钟上手与 Marketplace 安装入口，原实现细节章节整体移入「面向开发者」分隔线下；同时修复中文版使用章节三条 bullet 重复的旧问题。
  READMEs restructured showcase-first: a features section (out of the box / recommended / advanced), a 5-minute quick start, and Marketplace install now lead both READMEs, with the implementation details moved under a "For developers" divider; a pre-existing triple-bullet duplication in the Chinese usage section was also fixed.

## [0.9.3] - 2026-08-20

### Fixed / 修复

- **工作区切换后侧栏不跟随（dsh_session 无消费方）**：扩展端早已通过工作区注册表把新 VS Code 工作区重绑到对应 DSH 会话，并以 `?dsh_session=<id>` 重新加载侧栏 iframe；但 DSH Web 端启动时恢复的是**自己持久化的当前会话**，官方客户端没有任何代码消费 `dsh_session` 参数——于是切工作区后侧栏仍停留在旧工作区的对话。与 0.9.0 主题跟随（issue #4）同病：扩展端就绪、DSH 端消费方缺失。现于 `dsh-vscode-integration/client.js` 新增会话跟随消费方：等目标会话进入 sessions 列表镜像（异步加载，100ms 轮询上限 5s）后经 `sessions.open()` 切换——与用户点击会话行完全同路径；目标已是当前会话则不动、无参数/旧版 DSH 无 `sessions.open` 时静默降级、effect dispose 即停。已加 6 项回归测试（出现即切、无参不动、已是当前不重开、dispose 后不再导航、旧版降级、无 sessions 服务不抛错）。
  Workspace switch left the sidebar behind (no dsh_session consumer): the extension side already rebound the new VS Code workspace through the workspace registry and reloaded the sidebar iframe with `?dsh_session=<id>`; but the DSH web app restores its own persisted current session on boot and no official client consumed the param — so after switching workspaces the sidebar kept showing the previous workspace's conversation. Same disease as the 0.9.0 theme-follow fix (issue #4): extension side ready, DSH-side consumer missing. `dsh-vscode-integration/client.js` now ships a session-follow consumer that waits for the target session to enter the sessions list mirror (async load; 100ms polling, 5s cap) and switches via `sessions.open()` — the exact path of a user click on the session row. No-ops when the target is already current; degrades silently without the param or on older builds lacking `sessions.open`; disposal stops the loop. Six regression tests cover the matrix.

## [0.9.2] - 2026-08-20

### Fixed / 修复

- **启动即自动打开系统浏览器**：DSH 运行时（dsh-web-app ≥ 0.1.0-rc.7）默认在 Web 服务就绪后把 URL 移交给系统默认浏览器。扩展此前托管的每次拉起（auto-start、侧栏连接、重启、干净重启）都没传 `--no-open`，因此 VS Code 里嵌着侧栏的同时还会弹出一个浏览器页面。现在 `buildManagedLaunchSpec` 在所有托管启动参数末尾固定追加 `--no-open`——嵌入的侧栏就是 UI，无需浏览器交接。已加回归测试（普通与 --patch 两种 spawn 都必须恰含一个 `--no-open`）。
  Startup no longer opens a system browser: the DSH runtime (dsh-web-app >= 0.1.0-rc.7) defaults to handing the Web URL to the default browser once the server is ready, and the extension's managed spawns never passed `--no-open`, so launching the sidebar also popped a browser page. `buildManagedLaunchSpec` now appends `--no-open` to every managed launch — the embedded sidebar IS the UI. Regression tests cover both plain and `--patch` spawns.

## [0.9.1] - 2026-08-20

### Fixed / 修复

- **发布包泄漏内部计划文档**：0.9.0 的 VSIX 意外带入了 `planning/0.7/` 两份内部编排文档；内部实现笔记（B0–B4）、QA findings 与批次计划现统一移至 `docs/dev/`，并以深度通配加固 `.vscodeignore`（`**/planning/**`、`**/*_IMPL_NOTES.md` 等），发布包复验零泄漏（92 文件）。
  Release-package hygiene: the 0.9.0 VSIX accidentally shipped the internal `planning/0.7/` documents. Implementation notes, QA findings and batch planning now live under `docs/dev/`, with hardened `.vscodeignore` depth globs; the repackaged VSIX is verified leak-free (92 files).

- **文档整理**：`KNOWN_ISSUES.md` 重写为当前状态索引（4 个历史问题均已修复，附 0.9.0 剪贴板/主题修复的验收提示）；两份 README 的陈旧 0.6 版本引用全部更新，交互保证补充原生 ⌘C/⌘X/⌘V 与主题跟随，Implementation 章节新增仓库结构说明。
  Documentation tidy-up: `KNOWN_ISSUES.md` rewritten as a current-state index (all four historical issues fixed, with verification notes); stale 0.6 references refreshed across both READMEs, the interaction guarantee now covers native ⌘C/⌘X/⌘V and theme-follow, and the Implementation section documents the repository layout.

- **README 能力矩阵与实现对齐**：桥接能力表此前仍把终端/任务/调试/Git/搜索/UI 标为「尚未暴露」，而 v3 桥实际已实现并按同意开关交付。两份 README 重写为三段式——常开只读方法表、`dsh.bridge.*`/`dsh.features.*` 同意开关后的 v3 能力族表（terminal、ui、editorRead、changes-review、mcp、call-export、tasks/debug、git 读取）、以及仅剩的真实未实现项（applyEdit、断点/单步、Git 写）；Usage 补模型路由 / MCP 消费 / 变更评审条目，配置表补 `dsh.features.call-export`，onboarding 撤销「后续版本提供」陈旧声明，路线图收敛为剩余工作。
  README capability matrix aligned with the implementation: the bridge tables previously listed terminals/tasks/debug/Git/search/UI as "not exposed" although the v3 bridge already ships them behind consent switches. Both READMEs now carry a three-part matrix — always-on read-only methods, the consent-gated v3 families (terminal, ui, editorRead, changes-review, mcp, call-export, tasks/debug, git read), and the genuinely remaining gaps (applyEdit, breakpoints/stepping, git writes); Usage gains model-routing / MCP / changes-review entries, the configuration table documents `dsh.features.call-export`, the onboarding copy drops the stale "coming later" wording, and the roadmap shrinks to the actual remainder.

## [0.9.0] - 2026-08-20

0.7/0.8 为过渡性内部构建未单独立档，本条目汇总 0.6.0 以来的全部用户可见变更。
0.7/0.8 were interim internal builds without their own entries; this entry consolidates all user-visible changes since 0.6.0.

### Added / 新增

- **MCP 服务器消费（L2，默认关闭）**：`dsh.features.mcp-consume` 汇入 DSH 配置中的 MCP 服务器——stdio/HTTP 双传输、零依赖 JSON-RPC、变量展开与同意门（consent gate）、`dsh.mcp.refresh` / `dsh.mcp.forgetConsent` 命令，桥 v3 新增 `mcp/*` 方法族。
  MCP server consumption (L2, default off): `dsh.features.mcp-consume` mounts MCP servers from DSH config — stdio/HTTP transports, zero-dependency JSON-RPC, variable expansion with a consent gate, `dsh.mcp.refresh` / `dsh.mcp.forgetConsent` commands, and the `mcp/*` method family on bridge v3.

- **DSH 模型路由（L2，默认关闭）**：`dsh.lm.route`（off/fixed/dynamic）通过桥令牌鉴权的 `/api/lm` models+chat WebRoutes，把 VS Code 侧请求路由到 DSH 模型；`dsh.features.lm-route` 提供开关。
  DSH model routing (L2, default off): `dsh.lm.route` (off/fixed/dynamic) exposes bridge-token-authenticated `/api/lm` models+chat WebRoutes; gated by `dsh.features.lm-route`.

- **可编程 Exports API（L2，默认关闭）**：`dsh.features.exports` 开启后 `activate()` 返回冻结的 v1 编程面——`ask(prompt, opts)` 入队提示、`listSessions()` 列会话、`addContext(uri, range?)` 附加上下文；含稳定错误码（`DSH_EXPORT_*`）。
  Programmatic exports API (L2, default off): with `dsh.features.exports` enabled, `activate()` returns the frozen v1 face — `ask`, `listSessions`, `addContext` — with stable `DSH_EXPORT_*` error codes.

- **callExport 桥方法（L2，默认关闭）**：`vscode/extensions/callExport`（桥 v3）让 DSH 侧经同意门调用其他扩展暴露的 exports 面，带调用日志。
  callExport bridge method (L2, default off): `vscode/extensions/callExport` (bridge v3) lets the DSH side call other extensions' exports faces behind the consent gate, with a call journal.

- **Edit with DSH Files（Ctrl+I，L2，默认关闭）**：`dsh.ctrlIEdit` 在 QuickPick 中选 1–8 个工作区文件，多文件上下文块送入 DSH 对话。
  Edit with DSH Files (Ctrl+I, L2, default off): `dsh.ctrlIEdit` picks 1–8 workspace files and sends the multi-file context block to the DSH conversation.

- **Chat participant @dsh（L2，默认关闭）**：在 VS Code 聊天视图输入 `@dsh` + 提示词，参与者解析当前工作区会话、入队提示并流式回传 DSH 文本增量；`dsh.openSessionHistory` 一键继续最近会话。不读取 `request.model`，不消耗 vscode.lm/Copilot 配额。
  Chat participant @dsh (L2, default off): type `@dsh` + prompt in the VS Code chat view; the participant enqueues into the workspace session and streams DSH text deltas back. Never reads `request.model` nor consumes vscode.lm quota.

- **Tab 补全 FIM（POC，L2，默认关闭）**：`dsh.features.tab-completion` 注册行内补全提供者，按窗口注入 `DSH_FIM_BRIDGE_TOKEN`；API Key 经 **Set DSH FIM API Key** 存入 secretStorage，绝不落 `dsh.*` 配置。
  Tab completion FIM (POC, L2, default off): `dsh.features.tab-completion` registers an inline completion provider with a per-window bridge token; the API key lives in secretStorage via **Set DSH FIM API Key**, never in `dsh.*` settings.

- **粘贴读取失败提示**：`dsh.bridge.ui` 开启时，粘贴读剪贴板失败会在界面弹出警告（静默门控与 v3 UI 相同）。
  Paste read failure notice: with `dsh.bridge.ui` on, a failed clipboard read surfaces a UI warning.

### Fixed / 修复

- **macOS 嵌入 iframe 内 ⌘C/⌘X 复制剪切失效**：VS Code 原生 Edit 菜单持有 ⌘C/⌘X 且不转发进嵌套 webview iframe（microsoft/vscode#129178）；旧桥只接管了 ⌘V。快捷键桥现捕获 C/X/V，仅当选区位于本文档内才接管，且能识别 input/textarea（聊天输入框）内的选区——`window.getSelection()` 对其返回空的问题一并修复。
  macOS ⌘C/⌘X copy/cut inside the embedded iframe: VS Code's native Edit menu owns the shortcuts and never forwards them into nested webview iframes (#129178); the old bridge only claimed ⌘V. The shortcut bridge now captures C/X/V, claims copy/cut only while the selection lives in this document, and recognizes selections inside input/textarea (the chat composer), which `window.getSelection()` misses.

- **主题跟随（颜色跟随系统而非 VS Code）**：扩展端早已在 iframe URL 标记 `dsh_theme` 并转发 `dshThemeChanged`，但 DSH 端消费方缺失，DSH 主题服务仍按 `prefers-color-scheme` 跟随操作系统。DSH 侧 client 现消费两者并经 `ctx.theme.setTheme` 生效（`ctx.get('theme')` 可选查找，主题服务缺席时优雅降级，不影响剪贴板/链接桥）；卸载时恢复原 DSH 主题偏好。
  Theme follow (colors followed the OS, not VS Code): the extension already stamped `dsh_theme` on the iframe URL and forwarded `dshThemeChanged`, but no DSH-side consumer existed, so the DSH theme service kept resolving `system` via `prefers-color-scheme`. The DSH-side client now consumes both through `ctx.theme.setTheme` (optional `ctx.get('theme')` lookup; degrades silently without ui-theme, never blocking the clipboard/link bridges) and restores the durable preference on unload.

- **F5 真实运行时四轮修复**：`collectModels` 误用 llm 服务契约并吞掉 rejected promise；v3 initialize 崩溃被 void 化分发吞没；工具描述符不符合真实 ToolRuntime `register()` 契约；`/api/lm/models` 故障会击穿整个 DSH 进程——均已修复，WebRoute 处理器现具备故障隔离。
  Four F5 real-runtime fixes: `collectModels` misused the llm service contract and dropped a rejection; a v3 initialize crash was swallowed by void-ed dispatch; tool descriptors violated the real ToolRuntime `register()` contract; a `/api/lm/models` fault crashed the whole DSH process — all fixed, WebRoute handlers are now fault-contained.

- **FIM 防抖修正**：最新调用始终赢得防抖窗口，行首 no-op 取消过期的 pending 请求。
  FIM debounce: the newest call always wins the window; a line-start no-op cancels stale pending requests.

- **跨平台测试套件**：测试中的 Windows 专属绝对路径与 win32 fixture 权限位改为平台无关写法，macOS 上全量测试转绿（此前 3 败）。
  Cross-platform test suite: Windows-only absolute paths and win32 fixture mode bits replaced with platform-neutral equivalents; the full suite is green on macOS (was 3 failures).

## [0.6.0] - 2026-08-18

### Added / 新增

- **插件目录与检测（B0）**：新增 schema 校验的插件 catalog 契约、L3 已安装插件探针、profile 探测与诊断插件摘要。
  Plugin catalog and detection (B0): add the schema-validated plugin catalog contract, an L3 installed-plugin probe, profile probing, and a diagnose plugin summary.

- **工作区注册表绑定（B1）**：侧边栏通过 DSH `workspace.list/create` API 绑定 VS Code 工作区根；切换工作区只重绑会话，不 kill/重启自管子进程。
  Workspace registry binding (B1): the sidebar binds workspace roots through the DSH `workspace.list/create` API; workspace switches rebind the session without killing the owned child.

- **Webview 协议单一来源与握手（B2）**：`src/protocol/webview.js` 统一通道/版本/消息类型常量与 request-id 规则；iframe 增加 READY/HELLO 握手，旧客户端 2 秒内回退 v1 直通。
  Single-source webview protocol and handshake (B2): `src/protocol/webview.js` owns channel/version/message constants and the request-id rule; the iframe gains a READY/HELLO handshake with a 2-second v1 passthrough fallback.

- **CH1 v1/v2 协商与元数据通知（B3）**：版本化桥同时服务 v1/v2 客户端，新增 `selectionChanged` / `activeEditorChanged` / `diagnosticsChanged` 纯元数据通知与 150ms 合并器；`V2_NOTIFICATION_SCHEMA` 在 `notify()` 与 `push()` 边界强制执行，携带 `content`/`body` 的非法载荷被拒绝。
  CH1 v1/v2 negotiation and metadata notifications (B3): the versioned bridge serves v1 and v2 clients, adds metadata-only `selectionChanged` / `activeEditorChanged` / `diagnosticsChanged` notifications with a 150 ms coalescer; `V2_NOTIFICATION_SCHEMA` is enforced at the `notify()` and `push()` boundaries and content/body-bearing payloads are rejected.

- **manifest 壳层与命令薄壳（B4）**：新增 capability-router 命令薄壳；`dsh.addFileToThread` 作为首个接入命令，编辑器正文右键（无需选区）、标签页右键与 Explorer 右键均可将当前文件链接追加到 DSH 草稿。
  Manifest shell and command thin shell (B4): add a capability-router command shell; `dsh.addFileToThread` is the first wired command and is available from the editor-body context menu (no selection required), the editor-title context menu, and the Explorer context menu.

- **显式外部文件附加**：`dsh.addFileToThread` 可附加工作区之外受信任的 `file://` 文档（如 `File > Open File…`），点击草稿链接可在本窗口重新打开；桥的 `open` / `openDiff` / 显式 diagnostics 仍保持工作区内限制。
  Explicit outside-workspace file attachment: `dsh.addFileToThread` can attach a trusted `file://` document outside the workspace (e.g. `File > Open File…`) and the draft link reopens it in this window; bridge `open` / `openDiff` / wire-supplied diagnostics stay workspace-only.

- **孤儿 DSH 清理命令**：新增 `dsh.cleanupOrphans`（清理孤儿 DSH 服务），列出实例注册表中 pid 仍存活的条目；仅终止经探测确认仍以 DSH 身份应答的进程，其余只提供“移除记录”，本窗口自管子进程永不列出。
  Orphan DSH cleanup command: add `dsh.cleanupOrphans`, which lists registry entries with live pids, terminates only endpoints that still answer as DSH, offers record-only removal for the rest, and never lists this window's own child.

### Fixed / 修复

- **Webview 桥前置校验（B2-01/B2-02）**：外壳不再转发超长/NUL `requestId` 的 `dshBridge`/thread 消息；DSH client 对非法 THREAD_ATTACH `requestId` 静默丢弃，不再回传失败结果。
  Webview bridge pre-validation (B2-01/B2-02): the shell no longer forwards `dshBridge`/thread messages with overlong/NUL request ids, and the DSH client silently drops malformed THREAD_ATTACH ids instead of echoing a failure.

- **启动错误页 Retry 门控**：纯配置类失败（host/port 非法、`autoStart=false` 且无服务、配置根/node/home 无效）获得稳定 code，状态页不再显示无效的 Retry 按钮。
  Startup error-page Retry gating: configuration-only failures (invalid host/port, `autoStart=false` with no server, invalid configured root/node/home) carry stable codes and no longer render a pointless Retry button.

- **VSIX 发布卫生**：`KNOWN_ISSUES.md`、`*_IMPL_NOTES.md`、QA findings 与清理笔记不再进入 VSIX；`check-package-contents` 补全 0.6 新增文件的必检清单。
  VSIX release hygiene: `KNOWN_ISSUES.md`, `*_IMPL_NOTES.md`, QA findings and cleanup notes are excluded from the package; `check-package-contents` now requires all 0.6 source files.

- **Extension Host 命令矩阵补齐**：smoke 期望命令从 11 条补到 14 条，覆盖 `dsh.addFileToThread`、`dsh.addSelectionToThread` 与 `dsh.cleanupOrphans`。
  Extension Host command matrix: smoke expectations grow from 11 to 14 commands, covering `dsh.addFileToThread`, `dsh.addSelectionToThread`, and `dsh.cleanupOrphans`.

- **运行时迁移提示去版本化**：0.4.x 隔离目录保护提示不再硬编码 `0.5.0`。
  Version-free migration notice: the legacy isolated-home notice no longer hardcodes `0.5.0`.

- **端口探测区分超时与拒绝**：`probe()` 对 `reachable:false` 增加 `reason`（`refused` = 空闲；`timeout` = 有监听但不应答）。端口扫描与 spawn 决策只把 `refused` 当空闲，避免把忙碌服务误判为可用端口后报出误导性的 “process exited early”。
  Probe distinguishes timeout from refusal: `probe()` now reports `reason` for unreachable ports (`refused` = free; `timeout` = silent listener). Port scanning and spawn decisions treat only `refused` as free, avoiding the misleading “process exited early” error caused by misjudging a busy service as a free port.

- **`closePolicy: never` 语义修正**：注释不再声称“可通过实例注册表再次接管”——注册表只做记账/诊断，崩溃或 `never` 留下的存活进程统一由 `dsh.cleanupOrphans` 显式处理。
  Corrected `closePolicy: never` semantics: the comment no longer claims registry-based re-adoption — the registry is bookkeeping/diagnostics only, and survivors of crashes or `never` are handled explicitly by `dsh.cleanupOrphans`.

- **Spawn 日志落盘**：子进程 stdout/stderr 不再直接丢弃，注册表可写时捕获到 `<globalStorage>/dsh-server-<port>-<pid>.log`（每次 spawn 截断），注册表条目记录日志路径。
  Spawn log capture: child stdout/stderr is no longer simply discarded — when the registry is writable it goes to `<globalStorage>/dsh-server-<port>-<pid>.log` (truncated per spawn), and the registry entry records the log path.

- **README 文档同步**：命令数更正为 14；安装命令指向 0.6.0 VSIX；工作区切换描述与 B1 实现一致；中英文补齐 0.6 新能力、安全与信任模型、Known limitations 与 Troubleshooting。
  README synchronization: 14 commands, the 0.6.0 VSIX install command, workspace-switch wording matching B1, and full 0.6 capabilities / Security & trust model / Known limitations / Troubleshooting in both languages.

## [0.5.3] - 2026-08-16

### Changed / 变更

- **更新 Marketplace 英文示例图**：README 现使用全英文、大尺寸 DSH 侧栏截图，清晰展示“Add to DSH Thread”和文本附件链接；截图不包含历史会话列表或真实对话标题。
  Refresh the Marketplace English example: the README now uses a fully English screenshot with a large DSH sidebar, clearly showing **Add to DSH Thread** and the text attachment link without exposing session history or real conversation titles.

## [0.5.2] - 2026-08-16

### Changed / 变更

- **选区改为文本超链接**：编辑器右键“添加到 DSH 对话”不再粘贴代码正文，只向草稿追加 `[文件名:起始行-结束行](…)` Markdown 链接。选区内容仍作为当前窗口内的显式附件保存；消息渲染后点击链接，由版本化交互桥在所属 VS Code 窗口打开文件并恢复选区。工作区变化或窗口重启后附件失效，旧链接会安全地返回“附件已不可用”。
  Represent selections as text links: **Add to DSH Thread** no longer pastes source text and appends only a `[file:start-end](…)` Markdown link. The selection remains an explicit in-memory attachment; clicking the rendered link uses the versioned interaction bridge to reopen the file range in its owning VS Code window. Attachments expire on workspace change or window restart, and stale links fail closed.

## [0.5.1] - 2026-08-16

### Changed / 变更

- **精简 Git/GitHub 仓库维护面**：删除整个 `docs/` 目录及其中的架构图、图片和旧问题说明；通过 `.gitignore` 明确不再跟踪该目录，正式说明集中维护在 README 与 CHANGELOG。
  Reduce the Git/GitHub maintenance surface: remove the complete `docs/` tree, including architecture sources, images, and the former upstream-issue note. `.gitignore` now prevents the tree from being tracked again; maintained product documentation lives in README and CHANGELOG.

- **取消 GitHub Actions 发布目录**：删除 `.github/workflows/publish.yml` 并忽略该目录，0.5.1 起使用本地 `check:w0`、Extension Host smoke 与 VSIX 打包流程。保留 `.vscode/launch.json` 作为开发者 F5 调试必需入口，同时删除已失效且引用旧绝对路径的 `.vscode/tasks.json`。
  Retire the GitHub Actions publishing directory: remove `.github/workflows/publish.yml` and ignore that directory; 0.5.1 uses the local `check:w0`, Extension Host smoke, and VSIX packaging flow. Keep `.vscode/launch.json` because it is required for developer F5 debugging, while deleting the obsolete `.vscode/tasks.json` that referenced an old absolute path.

## [0.5.0] - 2026-08-16

### Added / 新增

- **Codex 风格“添加到 DSH 对话”**：编辑器选中代码后，右键菜单可把带源文件 URI、行号和语言标识的 fenced code block 直接追加到当前 DSH 输入草稿；保留已有草稿、聚焦 DSH 侧栏且绝不自动发送。扩展、Webview 外壳和 DSH client integration 使用带 request id 与结果确认的版本化消息桥，避免仅存入不可见的窗口附件。
  Codex-style **Add to DSH Thread**: select editor code and use the context menu to append a fenced code block with source URI, line range, and language to the active DSH input draft. Existing draft text is preserved, the sidebar is focused, and nothing is auto-sent. A versioned request/acknowledgement bridge spans the extension, Webview shell, and DSH client integration instead of storing only an invisible window attachment.

### Changed / 变更

- **扩展与仓库品牌统一**：Marketplace/VS Code 显示名改为 **DeepSeek Harness(dsh) for VS Code**，GitHub 仓库改名为 `deepseek-harness-dsh-for-vscode`。为保证现有安装能原位升级，内部扩展标识仍保持 `Xizhi1024.dsh-vs-sidebar`，视图/命令 ID 也保持不变。
  Unify extension and repository branding: the Marketplace/VS Code display name is now **DeepSeek Harness(dsh) for VS Code**, and the GitHub repository is renamed to `deepseek-harness-dsh-for-vscode`. The internal extension identity remains `Xizhi1024.dsh-vs-sidebar`, with stable view/command IDs, so existing installations upgrade in place.

- **确认当前文件夹工作区语义**：对照 `liumin1128/deepseek-harness-for-vscode` 的实现，继续以 VS Code 当前工作区目录作为 `dsh web` 的进程 cwd；本扩展还会在多根工作区中优先取活动编辑器所在目录，并在工作区变化时串行重绑服务与 DSH 会话。
  Confirm current-folder workspace semantics: after comparison with `liumin1128/deepseek-harness-for-vscode`, `dsh web` continues to receive the current VS Code workspace as its process cwd. This extension additionally prefers the active editor's folder in multi-root workspaces and serially rebinds the service and DSH session when that root changes.

- **默认共享官方 DSH_HOME**：新增机器级 `dsh.home.mode`（`shared` / `isolated`）与 `dsh.home.path`。全新安装默认 `shared`，按显式路径、环境变量 `DSH_HOME`、`~/.dsh` 的顺序解析，因此独立 DSH 原有模块、skills、providers、凭据、预设和会话直接可见；只有需要单独模块配置时才启用 `isolated`。
  Share the official DSH_HOME by default: add machine-scoped `dsh.home.mode` (`shared` / `isolated`) and `dsh.home.path`. Fresh installs default to `shared`, resolving an explicit path, inherited `DSH_HOME`, then `~/.dsh`, so standalone modules, skills, providers, credentials, presets, and sessions remain visible. Use `isolated` only for a separate module configuration.

- **runtime 与用户配置目录解耦**：本机官方 npm DSH 和 manifest/SHA-256 校验的托管 runtime 现在都绑定到同一套所选 DSH_HOME；下载或切换 runtime 不再隐式切换模块目录。
  Decouple runtime binaries from user configuration: both the local official npm DSH and manifest/SHA-256-verified managed runtimes bind to the selected DSH_HOME, so changing or downloading a runtime no longer silently changes module storage.

- **嵌入配置归入 DSH 内部命名空间**：生成的 VS Code 专用 overlay 移至 `DSH_HOME/.integrations/vscode-sidebar/vscode-embed.overlay.yml`，使用临时文件加 rename 原子更新并尽可能限制权限；它仍只通过 `--patch` 生效，不修改用户 `cordis.patch.yml`。
  Move the embed configuration into a DSH-internal namespace: the generated VS Code-only overlay now lives at `DSH_HOME/.integrations/vscode-sidebar/vscode-embed.overlay.yml`, is atomically replaced with restrictive permissions where supported, and remains a launch-only `--patch` without editing the user's `cordis.patch.yml`.

### Fixed / 修复

- **修复共享旧会话的文件链接**：经进程级随机令牌认证的 `Read …` 绝对路径，即使其会话 cwd 位于当前 VS Code 工作区之外，也会在拥有 DSH 子进程的 VS Code 窗口中打开；F5 调试宿主不再静默拒绝这类路径。
  Fix file links from shared older sessions: an absolute `Read …` path authenticated by the per-process random token now opens in the VS Code window that owns the DSH child even when that session's cwd is outside the current VS Code workspace. F5 development hosts no longer reject those paths silently.

- **修复模型输出交互**：复制通过 VS Code 剪贴板完成；`Read …` 文件通过带认证的 owning-window 文档桥打开，不再进入 Typora 等系统默认程序；HTTP/HTTPS 链接在 VS Code Simple Browser 中打开。
  Fix model-output interactions: Copy uses the VS Code clipboard, `Read …` files use the authenticated owning-window document bridge instead of default applications such as Typora, and HTTP/HTTPS links open in VS Code Simple Browser.

- **0.4.x 升级保护**：首次升级时，若旧扩展隔离目录非空且用户尚未明确选择模式，自动保留 `isolated` 并提示；已有 Junction/符号链接若实际指向共享目录则直接进入 `shared`。扩展从不复制、合并或删除两个目录中的数据。
  Protect 0.4.x upgrades: a non-empty legacy isolated home is preserved with a one-time notice when no mode was explicitly selected; a Junction/symlink already resolving to the shared home upgrades directly to `shared`. The extension never copies, merges, or deletes either home's data.

- **诊断显示实际配置根**：`DSH: Diagnose` 现在报告生效的 shared/isolated 模式与绝对 DSH_HOME，便于定位“模块看似消失”问题。
  Diagnose the effective configuration root: `DSH: Diagnose` now reports the effective shared/isolated mode and absolute DSH_HOME to identify apparent module disappearance.

## [0.4.3] - 2026-08-15

### Changed / 变更

- **VS Code 启动时自动拉起本机官方 DSH**：`dsh.autoStart=true` 现在默认自动发现 npm 全局安装的 `@deepseek-ai/dsh` 与 Node.js，不再要求预先下载托管 runtime；每次都以扩展专属的持久化 `.dsh` 和固定 `web` profile 启动。首次激活即创建 `.dsh`，官方 DSH 首次启动时用内置 `web` 模板生成仅含官方插件的默认配置，后续由用户维护并被扩展持续复用。非标准安装可用 `dsh.local.packageRoot` / `dsh.local.nodePath` 指定。
  Auto-start the local official DSH with VS Code: `dsh.autoStart=true` now discovers the globally installed npm `@deepseek-ai/dsh` and Node.js by default instead of requiring a pre-downloaded managed runtime. Every launch uses the extension-owned persistent `.dsh` and fixed `web` profile. The extension creates `.dsh` on first activation; official DSH seeds the first profile from its bundled official-only `web` template, after which the user maintains it and the extension keeps reusing it. Non-standard installs can use `dsh.local.packageRoot` / `dsh.local.nodePath`.

- **所有扩展入口统一使用 DeepSeek 官方标识**：Marketplace/扩展列表图标使用 DeepSeek 官网 `favicon.ico` 中鲸鱼的透明度遮罩二值化生成纯黑 PNG，Activity Bar、Secondary Sidebar 与编辑器标题栏使用同一鲸鱼轮廓的主题自适应 SVG；旧 DSH 虎鲸素材不再打包。
  Every extension entry now uses the DeepSeek brand mark: the Marketplace/extension-list icon is a pure-black PNG produced by binarizing the whale alpha mask from DeepSeek's official-site `favicon.ico`, while the Activity Bar, Secondary Sidebar, and editor-title actions use the same whale silhouette as a theme-aware SVG. The former DSH orca assets are no longer packaged.

- **编辑器标题栏只保留一个常驻 DSH 图标入口**：`editor/title` 仅注册 `dsh.focusSidebar` 一条（`navigation@40`），并为该命令配置 `media/deepseek.svg` 图标，因此标题栏只显示鲸鱼图标而不显示文字。`navigation` 组整体排在 VS Code 内置 `4_split`（拆分编辑器）组之前，使图标尽可能位于 Claude Code / Codex 等第三方图标之后、拆分编辑器按钮之前。
  Editor title bar keeps one persistent icon-only DSH entry: `editor/title` registers only `dsh.focusSidebar` (`navigation@40`) with the `media/deepseek.svg` icon, so the title bar shows just the whale icon and no text. The `navigation` group as a whole sorts before VS Code's built-in `4_split` (split editor) group, placing the icon as close as VS Code ordering permits after Claude Code / Codex third-party icons and before the split-editor button.

- **七个上下文命令不再占用任何标题栏**：`Add Active File` / `Add Active Selection` / `Add Problems` / `New Session` / `Switch Session` / `Capabilities and Integrations` / `Diagnose` 从 `view/title` 移除，仅保留在命令面板，不会再以长文本按钮铺在 DSH 视图顶部。点击 DSH 图标复用现有 `dsh.focusSidebar` 实现（打开并聚焦已有的 DSH 视图容器/视图，不创建重复视图）。
  The seven context commands no longer occupy any title bar: Add Active File / Add Active Selection / Add Problems / New Session / Switch Session / Capabilities and Integrations / Diagnose are removed from `view/title` and remain available from the command palette, so they cannot render as long text buttons above the DSH view. The DSH icon reuses the existing `dsh.focusSidebar` implementation, which reveals and focuses the existing DSH view container/view without creating duplicates.

### Fixed / 修复

- **F5 调试宿主不再永久停在“正在启动”**：健康检查改用有 3 秒超时和 5 MiB 上限的原始 TCP HTTP 探测，避开 VS Code F5 Extension Host 的 Node experimental network inspector 在 `node:http` 响应上反复抛出 `Missing dataLength in event`、导致 Promise 永不结束的问题；仍严格要求 HTTP 200 与 `__DSH_BOOT__` 标记。
  F5 debugging no longer remains on “Starting” forever: health checks now use a raw TCP HTTP probe bounded by a 3-second timeout and 5 MiB limit, avoiding the VS Code F5 Extension Host's Node experimental network inspector repeatedly throwing `Missing dataLength in event` on `node:http` responses and leaving the Promise unsettled. HTTP 200 plus the `__DSH_BOOT__` marker is still required.

- **README 顶部增加配置隔离/模块“消失”警告**：明确独立 DSH 的 `%USERPROFILE%\.dsh` 与扩展 global storage 下的 `.dsh` 默认互不继承；旧模块、skills、provider 配置、凭据和会话通常仍在旧目录，并给出迁移或 Windows Junction 绑定边界，避免把新官方空 profile 误判为数据丢失。
  Add a top-level configuration-isolation/module “disappearance” warning: standalone `%USERPROFILE%\.dsh` and the extension's global-storage `.dsh` do not inherit from each other by default. Old modules, skills, provider settings, credentials, and sessions usually remain in the old directory; the README now explains migration or Windows Junction binding so the fresh official-only profile is not mistaken for data loss.

## [0.4.2] - 2026-08-15

### Changed / 变更

- **编辑器标题栏只保留一个 DSH 图标入口**：`editor/title` 仅注册 `dsh.focusSidebar` 一条（`navigation@40`，仅 file/untitled 编辑器显示），并为该命令配置 `media/dsh.svg` 图标，因此标题栏只显示鲸鱼图标而不显示文字。`navigation` 组整体排在 VS Code 内置 `4_split`（拆分编辑器）组之前，所以图标位于 Claude Code / Codex 等第三方图标之后、拆分编辑器按钮之前。
  Editor title bar keeps a single icon-only DSH entry: `editor/title` registers only `dsh.focusSidebar` (`navigation@40`, file/untitled editors only) with the `media/dsh.svg` icon, so the title bar shows just the whale icon and no text. The `navigation` group as a whole sorts before VS Code's built-in `4_split` (split editor) group, placing the icon after Claude Code / Codex third-party icons and before the split-editor button.

- **七个上下文命令不再进入编辑器标题栏**：`Add Active File` / `Add Active Selection` / `Add Problems` / `New Session` / `Switch Session` / `Capabilities and Integrations` / `Diagnose` 只保留在 DSH 视图标题栏（`view/title`，`view == dsh.webview`）和命令面板，不会以长文本按钮的形式出现在编辑器标题栏。点击 DSH 图标复用现有 `dsh.focusSidebar` 实现（打开并聚焦已有的 DSH 视图容器/视图，不创建重复视图）。
  The seven context commands never enter the editor title bar: Add Active File / Add Active Selection / Add Problems / New Session / Switch Session / Capabilities and Integrations / Diagnose stay available only in the DSH view title bar (`view/title`, `view == dsh.webview`) and the command palette — never as long text buttons in the editor title bar. The DSH icon reuses the existing `dsh.focusSidebar` implementation, which reveals and focuses the existing DSH view container/view without creating duplicates.

## [0.4.1] - 2026-08-15

### Fixed / 修复

- **移除全局编辑器标题栏鲸鱼按钮（回退 PR #2 的 `editor/title` 注册）**：`dsh.focusSidebar` 不再出现在任意文件/untitled 编辑器的标题栏，DSH 操作按钮只注册在 DSH 自己的 `view/title`（`view == dsh.webview`），因此不会再泄漏到 Claude Code 等其他侧边栏/编辑器宿主。
  Remove the global editor-title whale button (revert PR #2's `editor/title` registration): `dsh.focusSidebar` no longer appears in every file/untitled editor title bar, and DSH actions are only contributed to DSH's own `view/title` (`view == dsh.webview`), so they cannot leak into other sidebar/editor hosts such as Claude Code.

- **托管运行时缺失时可复用已运行的 DSH 实例**：`dsh.autoStart=true` 且 managed runtime 解析/安装失败时，若配置端点（如浏览器已打开的 `http://127.0.0.1:3080`）探测为 DSH，扩展改为复用该外部实例并进入正常 iframe，而不是停在「请设置 dsh.runtime.manifestUrl」错误页；复用实例仍永不停止，也绝不回退 PATH 上的 `dsh`。
  Reuse a running DSH instance when the managed runtime is unavailable: with `dsh.autoStart=true`, if runtime resolution/provisioning fails but the configured endpoint (e.g. `http://127.0.0.1:3080` already open in a browser) probes as DSH, the extension adopts it as a reused external instance and shows the iframe instead of the `dsh.runtime.manifestUrl` error page; adopted instances are still never stopped, and there is still no PATH `dsh` fallback.

- **失败状态页的「在浏览器中打开」按钮可用**：连接失败后按钮真正打开配置端点（仅 http/https），无效 URL 不再渲染死按钮；`dsh.openInBrowser` 命令仍保持「未连接不打开」语义。
  Make the failed-status-page "Open in browser" button work: after a failed connect the button opens the configured endpoint (http/https only), invalid URLs no longer render a dead button, and the `dsh.openInBrowser` command keeps its no-connection guard.

## [0.4.0] - 2026-08-15

> 本节内容已随 0.4.0 发布；其中编辑器标题栏鲸鱼按钮已在 0.4.1 回退。
> This section shipped with 0.4.0; the editor-title whale button was reverted in 0.4.1.

### Added / 新增

- **编辑器显式附件（W3）**：新增 Add Active File / Add Active Selection / Add Problems 三条命令，只把用户明确选择的文件、选区与 Problems 附加到 DSH 上下文；版本化桥暴露 `vscode/editor/open`、`vscode/editor/openDiff`、`vscode/workspace/getDiagnostics`，且只接受受信任工作区内的 `file` URI。
  W3 explicit editor attachments: add Add Active File / Add Active Selection / Add Problems so only explicitly selected files, selections, and Problems are attached to DSH context; the versioned bridge exposes `vscode/editor/open`, `vscode/editor/openDiff`, and `vscode/workspace/getDiagnostics`, and only accepts `file` URIs inside a trusted workspace.

- **会话导航（W3）**：QuickPick 新建 / 切换会话，复用 DSH 本地会话 API；切换会话后 iframe 带 `dsh_session` 查询参数重载，DSH 服务仍是会话树的唯一数据源。
  W3 session navigation: New Session / Switch Session QuickPicks built on DSH's local session API; switching reloads the iframe with the `dsh_session` query parameter, and the DSH server remains the single source of truth for the session tree.

- **能力目录与检测框架（W4）**：新增 `dsh.capabilities` / `dsh.diagnose` 命令、受控 provider 目录与检测器；4 个第三方候选（Remote WSL/SSH、GitHub、Browser 占位）全部标记为 `manual-assist`，因稳定接口审计（G3）未关闭而不标记任何 `integrated`；`vscode/extensions/openDetails` 只打开目录受控的扩展详情页或官方文档，绝不安装。
  W4 capability catalog & detection: add `dsh.capabilities` / `dsh.diagnose`, a controlled provider catalog, and a detector; all four third-party candidates (Remote WSL/SSH, GitHub, Browser placeholder) are `manual-assist` — none is marked `integrated` because the stable-interface audit (G3) is still open; `vscode/extensions/openDetails` only opens catalog-controlled extension detail pages or official documentation and never installs.

- **托管运行时与嵌入底座（W1/W2 既有）**：managed runtime（解析 / 下载 / 校验 / 安装）与 VersionedBridgeServer 支撑嵌入与桥接；自管子进程附加动态生成的 `--patch` overlay，禁用 `better-sidebar`、`ui-dsh-aionui-panel`，避免嵌入模式重复叠加侧边栏/面板。
  W1/W2 managed runtime & embed foundation: the managed runtime (resolve / download / verify / install) and VersionedBridgeServer back the embed and bridge; managed children receive a generated `--patch` overlay that disables `better-sidebar` and `ui-dsh-aionui-panel` so embed mode never duplicates sidebar/panel chrome.

- **托管运行时接入激活路径（W1-6/W1-7）**：扩展激活时在 `globalStorageUri/runtime` 下创建运行时存储；每次 `autoStart` 前 `connectNow` 先经 `RuntimeResolver` 解析并校验 runtime，再通过 `ServerManager.setResolvedRuntime()` 交给启动器。新增 `dsh.runtime.manifestUrl`（HTTPS 发布清单）与 `dsh.runtime.version`（可选锁定）：本地无 verified runtime 时按清单下载/安装/promote，失败一律 fail closed 并在状态页展示错误，绝不回退 PATH 上的 `dsh`；`autoStart=false` 路径不变。
  Managed runtime wired into activation (W1-6/W1-7): activation creates runtime storage under `globalStorageUri/runtime`; every autoStart resolves and verifies the runtime through `RuntimeResolver` and hands it to `ServerManager.setResolvedRuntime()` before spawning. New `dsh.runtime.manifestUrl` (HTTPS release manifest) and `dsh.runtime.version` (optional pin) provision missing/pinned runtimes through the existing downloader/installer; all failures fail closed on the status page and never fall back to a PATH `dsh`; `autoStart=false` behavior is unchanged.

- **命令与验证基线**：命令面板共 11 条命令；单元测试 123 pass / 0 fail / 1 skip；Extension Host 激活 smoke 默认在 VS Code 1.106 运行（`secondarySidebar` 贡献点自该版本起受支持）。
  Command & verification baseline: 11 commands in the command palette; unit tests 123 pass / 0 fail / 1 skip; the Extension Host activation smoke runs on VS Code 1.106 by default (`secondarySidebar` is supported from that version onward).

- **密钥扫描门禁（W6-4/W6-5 本地部分）**：新增 `scripts/check-secrets.js` 与 `npm run test:secrets`，扫描将进入 VSIX 的源码/文档（不扫 `node_modules`、`.git`、`.vscode-test`），检测硬编码 DSH 桥接 token 字面量、`Authorization: Bearer` 凭据、OpenAI/AWS key、私钥与密码字面量；示例/测试 fixture 使用显式 `// allow-secret-scan` 注释放行；`check:w0` 末尾纳入该门禁。
  Secret-scan gate (local part of W6-4/W6-5): add `scripts/check-secrets.js` and `npm run test:secrets` to scan the source/docs that will enter the VSIX (never `node_modules`, `.git`, or `.vscode-test`), detecting hardcoded DSH bridge token literals, `Authorization: Bearer` credentials, OpenAI/AWS keys, private keys, and password literals; example/test fixtures are released with an explicit `// allow-secret-scan` comment; `check:w0` now runs this gate.

- **自管实例自动绑定工作区（PR #2）**：扩展自管（owned）DSH 实例启动后自动通过 `ensureWorkspaceSession` 复用/创建当前工作区 cwd 的 blank 根会话，iframe 携带 `dsh_session` 打开正确工作区；reused 外部实例绝不触碰。绑定失败/超时仅跳过，不影响连接。
  Owned-instance workspace auto-binding (PR #2): after an owned DSH instance starts, the extension auto-reuses/creates a blank root session for the current workspace cwd via `ensureWorkspaceSession` and passes `dsh_session` to the iframe; reused external instances are never touched, and binding failures/timeouts only skip the binding.

- **同进程 fresh-origin 端口（PR #2）**：同一 `ServerManager` 实例每次 spawn 都从上次使用端口之后扫描，确保每次启动使用全新 origin，避免 DSH 按 origin 缓存旧工作区；跨 VS Code 重启仍优先配置端口。
  Same-process fresh-origin ports (PR #2): each spawn in the same `ServerManager` scans from after the previously used port, giving every launch a fresh origin so DSH does not cache the previous workspace under one origin; across VS Code restarts the configured port is still preferred.

### Changed / 变更

- **测试入口标准化**：`ServerManager` 的内嵌自测迁移到 `node:test`，由 `npm test` 在本地和三平台 CI 运行；运行时代码不再包含直接执行分支。
  Standardize tests: move the embedded `ServerManager` self-test to `node:test`, run it through `npm test` locally and in the three-platform CI matrix, and remove the direct-execution branch from runtime code.

- **W0 回归骨架**：新增可注入 VS Code facade、Webview 消息路由、持久化 ID、生命周期、工作区单元门禁；CI 同时校验 VSIX 文件清单并运行真实 Extension Host 激活 smoke。
  W0 regression foundation: add unit gates for the injectable VS Code facade, Webview routing, persistent IDs, lifecycle, and workspace behavior; CI also checks the VSIX file list and runs a real Extension Host activation smoke.

### Fixed / 修复

- **嵌入 iframe 剪贴板权限**：iframe 增加 `allow="clipboard-write"`，修复跨源嵌入时 DSH UI 复制按钮被 Permissions Policy 拦截的问题。
  Embedded iframe clipboard permission: add `allow="clipboard-write"` so DSH UI copy buttons are not blocked by the cross-origin Permissions Policy.

- **崩溃后状态僵死与重启门禁**：DSH 子进程 ready 后意外退出时清空 `currentServer` / `currentExternalUrl` / `currentSessionId` / `boundCwd` 并渲染带 Retry 的错误页；`dsh.restartServer` 不再把崩溃残留句柄误判为“复用实例”而拒绝重启。
  Crash-after-ready state reconciliation: clear stale server/session state and render a Retry status page when an owned DSH child exits unexpectedly; `dsh.restartServer` no longer misclassifies a stale crashed handle as a reused instance and refuses to restart.

- **Text-document 桥工作区门禁**：DSH 通过 text-document bridge 打开的路径现在必须是受信任工作区内某个文件夹下的绝对路径，拒绝任意盘符/工作区外文件。
  Text-document bridge workspace gate: DSH-opened paths must be absolute paths inside a trusted workspace folder; paths outside the workspace are rejected.

- **VS Code 引擎基线 1.106**：`engines.vscode` 与 `@types/vscode` 提升到 `^1.106.0`，Extension Host smoke 默认改用 1.106，文档同步移除 `<1.106` 降级说明。
  VS Code engine baseline 1.106: bump `engines.vscode` and `@types/vscode` to `^1.106.0`, default the Extension Host smoke to 1.106, and remove the pre-1.106 fallback notes from docs.

- **会话 id 校验**：New Session / Switch Session 在写入 `currentSessionId` 前使用 `sessionIdFromValue`，超长或含 NUL 的 id 不再出现“UI 提示已切换但 iframe 静默丢弃”的不一致。
  Session id validation: New Session / Switch Session validate ids through `sessionIdFromValue` before use, so over-long or NUL-containing ids cannot silently diverge from the iframe URL.

- **Webview 外壳 CSP 与嵌入 URL 白名单**：status/frame 两页均加入 CSP meta（`default-src 'none'`，iframe 仅允许 `http:`/`https:`）；`withVscodeEmbedMode` 拒绝 `javascript:`、`data:` 等非 http(s) scheme，不再把这类 URL 追加嵌入参数。
  Webview shell CSP and embed URL whitelist: both generated pages now carry a CSP meta (`default-src 'none'`, iframe restricted to `http:`/`https:`); `withVscodeEmbedMode` rejects non-http(s) schemes such as `javascript:` or `data:` instead of appending embed parameters.

- **关停路径加固**：扩展停用会 abort 仍在进行的 runtime provisioning（不触碰已就绪的 owned 子进程）；Windows `taskkill` 增加 5s 超时兜底，避免停止/退出被挂起的 taskkill 永久阻塞。
  Shutdown hardening: deactivation aborts in-flight runtime provisioning (never touching a ready owned child); Windows `taskkill` gains a 5s timeout so a stuck killer cannot block stop/deactivation forever.

- **Runtime 版本号白名单**：`dshVersion` 统一限制为 1–64 位字母数字与 `._+-`，解析 manifest 与读取 current/last-good 指针时都先校验，杜绝版本串参与 `path.join` 时的路径穿越纵深缺口。
  Runtime version whitelist: `dshVersion` is restricted to 1–64 alphanumeric/`._+-` characters and validated in both manifest parsing and current/last-good pointer reads, closing the defense-in-depth gap where a version string feeds `path.join`.

- **openInBrowser 失败保护**：连接失败时该命令改为显示 `DSH: unavailable`，不再打开一个必定的死 fallback URL。
  openInBrowser failure guard: after a failed connect the command now shows `DSH: unavailable` instead of opening the guaranteed-dead fallback URL.

- **移除未接线的 PATH 修复**：删除从未被调用的 `runtimeEnvironment.js`（`ensureDshOnPath`）及其测试与文档条目；`autoStart=false` 只复用端点、从不 spawn，因此该代码无实际作用。
  Remove the unwired PATH helper: delete the never-called `runtimeEnvironment.js` (`ensureDshOnPath`) plus its tests and doc entries; `autoStart=false` only reuses an endpoint and never spawns, so the helper had no effect.

- **Rollback 恢复闭环**：无 `last-good.json` 时 rollback 改为移除 `current.json`（首次 promote 失败也能恢复）；promote 后 `resolveCurrent()` 失败会自动 best-effort rollback 并保留原始错误，下次带 `manifestUrl` 启动可重新 provision。
  Rollback recovery loop: with no `last-good.json`, rollback removes `current.json` so even a failed first promote can recover; a failed `resolveCurrent()` right after promote now triggers a best-effort rollback while preserving the original error, letting the next manifest-URL run provision again.

- **Text-document 桥 realpath 门禁**：工作区包含判断改用 realpath（候选文件不存在时解析父目录），防止工作区内的符号链接/目录联接把 DSH 指向工作区外文件。
  Text-document bridge realpath gate: workspace containment now resolves realpaths (or the parent dir for not-yet-existing files), so a symlink/junction inside the workspace can no longer point DSH at files outside it.

- **Rollback 跨窗口保护**：`RuntimeInstaller.rollback()` 只在当前指针仍是本次 promote 的候选时回滚/删除；`last-good.json` 损坏时 best-effort 移除 `current.json`，并给 `cleanup()` 补上 `dshVersion` 白名单。
  Cross-window rollback guard: `RuntimeInstaller.rollback()` only rolls back when the current pointer still matches the candidate this installer promoted; a corrupt `last-good.json` best-effort removes `current.json`, and `cleanup()` now enforces the `dshVersion` whitelist.

- **Webview URL 无效输入硬化**：无法解析 / 非 http(s) / 协议相对的嵌入 URL 统一返回 `about:blank`；frame fallback 链接同样安全化；statusPage 的 openBrowser 消息仅在确有可用 server 时打开浏览器。
  Webview invalid-URL hardening: unparseable, non-http(s), and protocol-relative embed URLs become `about:blank`; the frame fallback link is sanitized the same way, and the statusPage openBrowser message only opens a browser when a usable server exists.

- **taskkill 超时二次树杀**：Windows 停止服务时若 taskkill 挂起，超时后补发 detached `taskkill /T /F` 并放行退出；`onStatus('error')` 即使无 message 也清空残留状态。
  taskkill timeout retry: on Windows a hung taskkill is followed by a detached `taskkill /T /F` retry and stop() proceeds; `onStatus('error')` now clears stale state even without a message.

- **发布卫生**：installed-smoke 固定到 VS Code 1.106；publish workflow 的 marketplace token 改为 step 级 env 注入（不再出现在命令行参数）；`.agents/` 加入 `.gitignore`；移除 CHANGELOG 中已删除的 PATH 门禁表述。
  Release hygiene: the installed-smoke targets VS Code 1.106; marketplace tokens are injected via step-level env (no longer command-line arguments); `.agents/` is gitignored; stale PATH-gate wording removed from the changelog.

## [0.3.1] - 2026-08-15

### Added / 新增

- **VS Code 嵌入约定**：iframe 增加 `dsh_embed=vscode`，兼容版本的 DSH 会隐藏内部左右栏；每窗口回环桥接以随机 token 鉴权，把 DSH 配置路径交回所属扩展宿主并由 VS Code API 在准确窗口打开。`DSH_TEXT_EDITOR=vscode` 仅作为旧版 CLI 回退；浏览器入口和被复用的外部实例保持原行为。
  VS Code embed contract: the iframe adds `dsh_embed=vscode` so compatible DSH builds hide their internal side columns; a random-token loopback bridge returns DSH configuration paths to the owning extension host, whose VS Code API opens the exact window. `DSH_TEXT_EDITOR=vscode` remains only as an older CLI fallback; browser entry points and reused external instances keep their original behavior.

- **VS Code 启动即拉取**：新增 `onStartupFinished` 激活事件；`dsh.autoStart` 开启时扩展在 VS Code 启动阶段即确保 DSH 服务存在（未打开侧边栏视图时同样安全，视图稍后打开再接管渲染）。
  Start DSH at VS Code startup: `onStartupFinished` activation ensures the server exists when `dsh.autoStart` is on, even if the sidebar view is never opened (null-safe; a later-resolved view takes over rendering).

- **新增命令 `dsh.stopServer`**：只停止本扩展实例自管（spawn）的进程；被复用的外部实例绝不终止。
  New `dsh.stopServer` command: stops only a process this extension instance owns; a reused external instance is never killed.

- **关闭策略 `dsh.closePolicy`**：新增配置键，取值 `onVscodeExit`（默认）/ `onViewClose` / `never`；默认保守——关闭视图不停止服务，除非用户显式选择 `onViewClose`。
  New `dsh.closePolicy` setting: `onVscodeExit` (default) / `onViewClose` / `never`; conservative default keeps the server alive across view close unless the user opts into `onViewClose`.

### Changed / 变更

- **每窗口独占进程**：默认 `dsh.autoStart=true` 不再接管其他 VS Code 窗口或手动启动的 DSH；每个扩展宿主在独立端口启动自己的子进程，并由默认 `onVscodeExit` 在该窗口关闭时清理。`autoStart=false` 仍提供显式的用户自管端点复用模式。
  One process per window: default `dsh.autoStart=true` no longer adopts DSH from another VS Code window or a manual launch; every extension host starts its own child on an independent port and default `onVscodeExit` cleans it up with that window. `autoStart=false` remains the explicit user-managed endpoint reuse mode.

- **进程所有权与取消修复**：同端点重新确保时保留自管所有权；视图销毁与扩展停用会取消尚未 spawn 的连接，并在队列结算后再次清理可能刚拉起的子进程；重启命令不再对被复用实例给出误导性成功反馈。
  Process ownership and cancellation fixes: re-ensuring the same endpoint preserves managed ownership; view disposal and extension deactivation invalidate pending pre-spawn connections and re-check for a just-created child after the lifecycle queue settles; restart no longer reports misleading success for a reused instance.

- **生命周期串行化**：连接 / 停止 / 工作区重绑 / 配置协调统一走一条串行队列，连接期间到达的视图销毁不会误杀重绑刚拉起的进程（反之亦然）；`dsh.host` / `dsh.port` / `dsh.autoStart` / `dsh.closePolicy` 变更经单一协调器合并，杜绝并发重启。
  Serialized lifecycle: connect / stop / workspace rebind / config reconcile share one queue so a dispose during connect can never kill a process a rebind just started; host/port/autoStart/closePolicy changes are coalesced by a single reconciler (no parallel restarts).

- **决策函数独立可测**：关闭策略判定、所有权/停止判定、配置协调判定抽为 `serverManager.js` 内的纯函数并导出，`node src/serverManager.js` 自测覆盖命令可见行为（“仅自管才停止”）。
  Decision logic extracted into pure, exported functions in `serverManager.js` (close-policy gate, ownership/stop check, config reconcile) covered by the standalone self-test, including command-visible behavior ("stop only when owned").

- **文档同步**：README / README.zh-CN / CHANGELOG / package.nls.* / l10n 打包同步新命令、新配置与策略语义；明确 Windows 侧 `taskkill /T /F` 为强制终止（非优雅停止）。
  Docs synced across README / README.zh-CN / CHANGELOG / package.nls.* / l10n bundles; the Windows `taskkill /T /F` force-terminate (not graceful) behavior is stated explicitly.

## [0.3.0] - 2026-08-14

### Fixed / 修复

- 修复同工作区 DSH 位于顺延端口时无法复用、连接失败页“在浏览器打开”无响应，以及 Remote-SSH / WSL 浏览器命令未使用转发 URL 的问题；实例注册表改用扩展全局存储。
  Reuse workspace-matched DSH instances on scanned-forward ports, make the unavailable-page browser action functional, use forwarded URLs for Remote-SSH / WSL browser commands, and store the instance registry in extension-global storage.

- 发布流水线移入 `.github/workflows/`；VSIX 排除 `.agents`、旧 `ci` 目录和已有 `.vsix` 产物；侧栏与命令分类字符串全部接入本地化。
  Move the release workflow under `.github/workflows/`, exclude `.agents`, legacy `ci`, and existing `.vsix` artifacts from packages, and route view/category strings through localization.

### Changed / 变更

- **界面语言跟随 VS Code**：manifest（含 `displayName`、`configuration.title`、设置项/命令/capabilities 描述）全部走 `package.nls.json` + `package.nls.zh-cn.json`；运行期文案走 `vscode.l10n`（`l10n/bundle.l10n.*.json`）；中英随 VS Code 显示语言自动切换，不再中英混写。
  UI language follows VS Code: every manifest string (incl. `displayName`, `configuration.title`, and all setting/command/capability descriptions) now lives in `package.nls.json` + `package.nls.zh-cn.json`; runtime copy goes through `vscode.l10n` (`l10n/bundle.l10n.*.json`); switches with the VS Code display language, no more mixed zh/en.

- **文案精简**：所有用户可见描述压成一句话（如不受信任工作区提示、`dsh.host` 说明）；`serverManager` 状态消息改为「英文模板 + 参数」，由扩展侧按当前语言渲染。
  Concise copy: every user-facing description is one short line (e.g. untrusted-workspace notice, `dsh.host` hint); `serverManager` status messages are "English template + params", rendered by the extension in the current UI language.

- **README 双语拆分**：原中英对照堆叠的单文件改为 `README.md`（英文）+ `README.zh-CN.md`（中文），顶部互链切换；各节表格化、去冗余补注。
  README split into two single-language files: `README.md` (en) + `README.zh-CN.md` (zh) with a top-of-file language toggle, replacing the old interleaved zh/en blob; sections are table-driven with padding trimmed.

## [0.2.1] - 2026-08-14

### Changed / 变更

- **图标换为官方 DeepSeek 品牌图标**：media/dsh.svg 改用官方 24×24 品牌鲸鱼图标（deepseek.svg，currentColor 单色、符合 VS Code 视图容器图标规范）；media/dsh.png 为官方 logo（deepseek-logo.webp，WIC 解码 + GDI+ 合成）生成的 512×512 黑鲸鱼，SVG 与 PNG 均出自 DeepSeek 官方素材。
  Icon replaced with the official DeepSeek 24×24 brand whale (media/dsh.svg, monochrome currentColor per VS Code view-container icon spec); media/dsh.png stays a 512×512 black whale rendered from the official logo (deepseek-logo.webp via WIC + GDI+) — both files come from official DeepSeek artwork.

- **跨平台（Windows / macOS / Linux）**：PATH 袒底扩展到 POSIX —— macOS（Finder/Dock 启动）、Linux（桌面启动）被精简时自动补入存在的常见 npm 全局 bin（~/.npm-global/bin、~/.local/bin、/usr/local/bin、/opt/homebrew/bin 等）；POSIX 下 dsh 以 detached 启动，清理时对进程组 SIGTERM（kill(-pid)），子进程一起清理；CI 新增 ubuntu / macos / windows 三平台自测矩阵（node src/serverManager.js）。
  Cross-platform (Windows / macOS / Linux): PATH fallback extended to POSIX — macOS (Finder/Dock launch) and Linux (desktop launch) get the common npm-global bin dirs appended when missing (~/.npm-global/bin, ~/.local/bin, /usr/local/bin, /opt/homebrew/bin, existing dirs only); on POSIX dsh is spawned detached and cleanup SIGTERMs the whole process group (kill(-pid)) so worker children die too; CI gained a ubuntu/macos/windows self-test matrix (node src/serverManager.js).

- **向上/向下兼容（按 VS Code 开发者手册）**：显式声明 activationEvents（onView + 三条命令，不依赖自动生成）；extensionKind 固定为 workspace（远程场景扩展随工作区侧运行，DSH 进程与文件同侧）；capabilities 明确不支持不受信任工作区与虚拟工作区（扩展会启动本地进程并操作工作区文件）；容器/视图 ID（dsh-sidebar / dsh.webview）标注为持久化契约——升级时不可变更，否则用户侧边栏布局会丢失。
  Forward/backward compatibility per the VS Code developer docs: explicit activationEvents (onView + 3 commands, no reliance on auto-generation); extensionKind fixed to workspace (remote sessions run the extension on the workspace side so the DSH process and files stay on the same side); capabilities declare untrusted and virtual workspaces as unsupported (the extension spawns a local process and touches workspace files); container/view ids (dsh-sidebar / dsh.webview) documented as a persistent contract — never change them in a release or users lose their sidebar layout.

## [0.2.0] - 2026-08-14

### Added / 新增

- **侧边栏随工作区更新**：工作区文件夹增删或活动编辑器切换目录（多根工作区）时，侧边栏自动停止旧工作区的实例（仅限本扩展拉起的，复用实例不动）并按新 cwd 重新探测/拉起/渲染（rebindToWorkspace / scheduleRebind，见 src/extension.js）。
  Sidebar follows the workspace: on folder add/remove or active-editor moves to another root (multi-root), the sidebar stops the old workspace's owned instance and re-probes/re-spawns for the new cwd (rebindToWorkspace / scheduleRebind in src/extension.js).

### Changed / 变更

- **名称与图标**：扩展显示名改为 **DeepSeek Harness Sidebar (DSH)**，侧边栏标签改为 **DeepSeek Harness (DSH)**；图标换成 DeepSeek Harness 官方黑鲸鱼（media/dsh.svg 为官方 favicon 图形、currentColor 适配主题，media/dsh.png 为官方 logo 的 512x512 PNG）。
  Name & icon: display name is now **DeepSeek Harness Sidebar (DSH)**, sidebar tab label is **DeepSeek Harness (DSH)**; icons replaced with the official DeepSeek Harness black whale (media/dsh.svg = official favicon artwork, theme-adaptive currentColor; media/dsh.png = 512x512 PNG from the official logo).

- **README 精简**：只保留安装需求、使用/配置要点与实现说明（实现透明，便于其他 AI 发现 bug）。
  README slimmed down to install requirements, key usage/config and the implementation notes (transparency for AI bug-hunting).

[0.4.2]: https://github.com/Xizhi1024/deepseek-harness-dsh-for-vscode/releases/tag/v0.4.2
[0.4.1]: https://github.com/Xizhi1024/deepseek-harness-dsh-for-vscode/releases/tag/v0.4.1
[0.4.0]: https://github.com/Xizhi1024/deepseek-harness-dsh-for-vscode/releases/tag/v0.4.0
[0.3.1]: https://github.com/Xizhi1024/deepseek-harness-dsh-for-vscode/releases/tag/v0.3.1
[0.3.0]: https://github.com/Xizhi1024/deepseek-harness-dsh-for-vscode/releases/tag/v0.3.0
[0.2.0]: https://github.com/Xizhi1024/deepseek-harness-dsh-for-vscode/releases/tag/v0.2.0
[0.1.0]: https://github.com/Xizhi1024/deepseek-harness-dsh-for-vscode/releases/tag/v0.1.0

### Added / 新增

- **辅助侧边栏嵌入**：以全屏 iframe 把本地 DeepSeek Harness (DSH) web UI 嵌入 VS Code 辅助侧边栏（secondarySidebar 容器，与 Copilot Chat 同处右侧栏）。
  Embed the local DeepSeek Harness (DSH) web UI via a full-bleed iframe inside the VS Code auxiliary sidebar (secondarySidebar container, same rail as Copilot Chat).

- **按工作区匹配实例**：实例注册表 `dsh-instances.json` 记录每个由扩展拉起的实例（pid/端口/cwd）；只复用 cwd 与本窗口工作区一致的实例，其余情况为本窗口拉起独立实例。
  Per-workspace instance matching: the `dsh-instances.json` registry records every instance the extension spawned (pid/port/cwd); only instances whose cwd matches the current workspace are reused, otherwise the window gets its own instance.

- **自动拉起 / 复用 dsh web**：端口探测（默认 `dsh.port`=3080）以响应体中的 `__DSH_BOOT__` 标记识别 DSH 实例；探测带重试（防止 DSH 繁忙时误判导致多开）；端口被占用时自动向后寻找空闲端口。
  Auto-start / reuse of dsh web: port probing (default `dsh.port`=3080) identifies a DSH instance by the `__DSH_BOOT__` marker in the response body; probes retry so a busy DSH is never misjudged as absent (which would spawn a duplicate instance); occupied ports are scanned forward for a free one.

- **cwd 绑定当前 VS Code 工作区**：以当前工作区作为 DSH 的工作区根（多根工作区优先活动编辑器所在目录）；未打开工作区时进程 cwd 空置（继承父进程目录，不回退用户主目录）。
  cwd bound to the current VS Code workspace: the workspace root becomes the DSH workspace root (in multi-root setups the active editor's folder wins); with no workspace open the spawned process cwd is left unset (inherits the parent's cwd, no fallback to the home directory).

- **Windows PATH 修复**：Windows 下从开始菜单/资源管理器启动 VS Code 时 PATH 常被截断，现自动把 npm 全局 bin 目录（`%APPDATA%\npm`）补进 PATH，确保能找到 `dsh` 命令。
  Windows PATH fix: VS Code launched from the Start menu/Explorer often gets a truncated PATH; the npm global bin dir (`%APPDATA%\npm`) is now appended if missing so the `dsh` command can be found.

- **远程场景支持**：WSL / Remote-SSH 下通过 `vscode.env.asExternalUri` 自动建立端口转发，侧边栏可访问远端 DSH web。
  Remote support: in WSL / Remote-SSH scenarios the extension uses `vscode.env.asExternalUri` to set up port forwarding so the sidebar can reach the remote DSH web.

- **三条命令与三项配置**：命令 `dsh.openInBrowser`（浏览器打开）、`dsh.restartServer`（重启本扩展启动的服务）、`dsh.focusSidebar`（聚焦侧栏）；配置 `dsh.port`、`dsh.host`、`dsh.autoStart`。
  Three commands and three settings: commands `dsh.openInBrowser`, `dsh.restartServer`, `dsh.focusSidebar`; settings `dsh.port`, `dsh.host`, `dsh.autoStart`.

- **安全的实例清理**：关闭 VS Code 时只清理本扩展自行启动的进程（Windows 用 `taskkill /T` 树级清理）；注册表清理只删除已死进程的条目，绝不杀死其他窗口复用的存活实例。
  Safe instance cleanup: on VS Code close only processes this extension spawned are stopped (tree-kill via `taskkill /T` on Windows); registry cleanup deletes only dead entries and never kills live instances reused by other windows.

