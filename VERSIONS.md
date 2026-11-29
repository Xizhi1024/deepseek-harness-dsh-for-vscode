# Version Ledger / 版本台账

> 每轮开发会话的版本更变记录（扩展版本 ↔ 验证过的 DSH runtime 范围 ↔ 上游问题状态）。
> Per-round version changes: extension version, verified DSH runtime range, upstream issue status.
> 本文件不进 VSIX（check-package-contents 阻断）。Not shipped in the VSIX.

## 当前支持范围 / Current support envelope

| 项 / Item | 值 / Value |
|---|---|
| 扩展版本 / Extension | `2.0.0`（IDE 核心减法版） |
| 集成包 / Integration | `0.12.0` |
| 目标 / Target | 精确 DSH `0.2.2-rc.1`（单一精确 adapter），自有认证 facade + 公共 controller adapter；已对照本地安装运行时表面核验 |
| 旧版 / Legacy | 无（`0.2.0-rc.x`、`0.1.2-rc.1` 已移除支持） |
| Node 子进程 / Child | `^22.19.0 \|\| >=24.0.0`，验证实际选定可执行文件 |
| Profile / Home | 目标后缀 `-dsh022rc1`；同 home 的会话及凭据仍共享 |
| 未验证版本 / Unverified | 不启动受管集成；未验证外部实例仅 browser-only，不调用会话写操作 |
| 验证 / Evidence | 逐文件单测 64 文件 517 通过 0 失败；check:w0 门等价（宿主 430/1 跳过、集成 117）；真实 0.2.2-rc.1 端到端：契约探针 13/13、生命周期探针 3/3、VS Code 1.106 扩展宿主冒烟、VSIX 打包验证；安装态 UI 验收未包含在本轮 |

## 轮次记录 / Rounds

### Round 2026-11-28 · Unreleased（超长粘贴转附件 + 侧栏标签缩短）

- 版本号未动（扩展 `2.0.0` / 集成包 `0.12.0`，未发版）。集成文件按内容同步（`dshIntegration.js` 的 `contentEquals`），改动随下次激活进入 profile；浏览器侧需 Reload Window。
- 侧栏标签：`2dd8078` 已把 `dsh.view.title`/`dsh.view.name` 缩短为 "DSH"；本机安装态 2.0.0 构建于 11/21，早于该提交，需重装本轮重打的 VSIX 并重载窗口。
- 超长粘贴：已知问题取证（上游 0.2.2-rc.1 composer 的 `pasteText → DraftEditorRuntime.paste → selection.insertText` 单事务无上限，单 TextNode + `pre-wrap/overflow-wrap:anywhere` 排版，每次提交全量重投影并同步持久化草稿到 localStorage；见 CHANGELOG Known issues）。处置：集成包 `client.js` 捕获阶段 `paste` 守卫——`text/plain` 超 256 KB 且隐藏文件输入可用时，拦下原生粘贴并派发只含单个 `text/plain` File 的合成 `paste`，走上游 `intakeFiles → ctx.fileUpload.upload`（Worker 流式上传、staged receipt）；其余一律 fail-open；macOS `execCommand('paste')` 回退同路径。纯函数经 `__largePaste` 导出。
- **验证**：check:w0 门等价执行（沙箱禁止命名管道：lint 等价 117 文件 0 失败；密钥门通过；打包门改为直接解析 VSIX）。宿主单测 `--test-isolation=none` 431：430 通过 / 1 跳过；集成包 129 通过（含新增 `test/largePasteAttachment.test.js` 12 例）。VSIX 73 文件无禁入项（打包门改为直接解析 VSIX 复核），包内 nls 标签为 "DSH"。**打包修正**：`.vscodeignore` 的 `test/**` 只匹配根目录，集成包自己的 `test/`（8 个用例文件）一直随 VSIX 发布，打包门的 `^test/` 也只锚定根路径并在“打包树==工作树"校验里如实镜像了这一泄漏；本轮加入 `runtime-integration/**/test/**`，门禁改为 `(?:^|/)test/`，VSIX 由 81 文件降为 73（扣除 8 个旧测试与 1 个新测试）。安装态验收：待用户安装 + Reload Window。
- **真实 VS Code E2E（新增 `test/e2e/largePaste.e2e.js` + `suite/index.js`，`npm run test:e2e:paste`）**：安装版 VS Code 1.123（`VSCODE_TEST_EXECUTABLE` 覆盖；归档 1.106 的 `Code.exe` 在本机启动即以 `0x80000003` 退出，无日志无 WER，根因未查）+ 工作区 prefix 安装的 DSH 0.2.2-rc.1（`.vscode-test/e2e-runtime`，沙箱内 npm 需 `--ignore-scripts`）+ 隔离 DSH_HOME/user-data；宿主内 suite 打开侧栏，驱动经 CDP（Playwright `connectOverCDP`）在 iframe 自身会话上派发原生 Ctrl+V。**结果 ok=true，VS Code 退出码 0**：25 字符粘贴进编辑器（bubble 记录器见到 trusted paste）；356 KB 粘贴的 trusted 事件被捕获阶段守卫吞掉（bubble 记录器无该事件），composer 收到 1 个合成文件 paste（`trusted:false, fileItems:1`），真实流式上传 `POST /api/session/uploadFileBinary?...&name=pasted-2026-11-30_00-01-25.txt` → 200 `application/octet-stream`，卡片 “TXT 356KB”，编辑器文本仍为 25 字符。踩坑：冒烟 fixture 的 `dsh.autoStart: false` 会让扩展只显示未运行页（E2E 自带 fixture）；fresh home 的 “Preview Notice” 模态在嵌入侧栏里点 Continue 不落盘（home 未生成 settings.yaml，根因未查），E2E 预置 `ui-settings-general.welcomeNoticeVersion` 绕开；隐藏文件输入要等 `attached` 而非可见；跨源 iframe 的原生粘贴要派发到其自身 CDP 会话；Chromium 命名管道使 VS Code 在沙箱内无法启动，需完整权限。本轮 `check:w0` 真实执行全绿（119 文件 / 431：430 过 1 跳 / 打包门 71 / 密钥 198）。

### Round 2026-11-17 · 2.0.0（IDE 核心减法）

- 目标收敛到 DSH `0.2.2-rc.1` 单版本；本地解析取代下载管线；CH1 桥收敛为通知通道（`bridgeNotify.js`）。
- 保留：侧栏前端映射、多实例面板、加入会话、编辑器链接、Ctrl+K/I、看门狗/生命周期设施。
- 移除：聊天参与者、LM 路由、FIM、MCP、导出 API、Changes 审查子系统（含 feed/transcript/chatClient 管线与 DSH 侧观察通道）、诊断/目录/探测、引导、旧版绑定、全部规划/证据文档。
- 集成包 `0.12.0`：适配表、身份表、契约枚举统一到 `dsh-0.2.2-rc.1`；能力契约必填特性收敛为 6 项。

### Round 2026-09-30 · 1.2.0 candidate

- 完成 runtime/session 边界、共享验证器、版本门控、共享有界 SSE、浏览器 session bridge 与确认编辑投影；保留 1.1.8 修复。
- 已通过真实浏览器 60 轮三种宽度搜索及 IME、真实 DSH 配可控 provider 的 prompt/cancel/tools、601 秒稳态重连和 10 次启停。安装态候选验证进行中，不能据此宣称完整发布。
- A07 partial：附件支持主 Conversation，内部右侧栏展开时拒绝、收起可用；`@dsh` progress + committed 正文。非文本 file/image prompt 上传、FIM 与全面 optional 尚未认证。
- 未发布到 Marketplace，未替换日常安装。后续记录以下最终验证交接为准。

### Historical rounds / 历史记录（以下范围不是 1.2.0 支持承诺）

- 扩展 1.1.6 → 1.1.7。三件事：①多窗口多实例侧栏抢焦点根治（`changeTree.reveal` 无条件 `dsh.changes.focus` + `onEntry` 全来源 reveal 联动 → 现全来源只静默 refresh，focus 命令仅兜底）；②`profileScaffold` 首建 profile 继承 donor（默认 `web`）的 dependencies/bundles/cordis.patch.yml，扩展自管的 `dsh-vscode-integration` 排除；③全库 codemap（根 Atlas + 14 目录级 + AGENTS.md + REFACTOR-PLAN.md），codemap 不进 VSIX。
- **测试**：changeTree 23（+2 新例：reveal 成功不执行 focus、reveal 失败才兜底）；profileScaffold 7（+3 新例：继承/不重继承/坏 donor 容错）；全套件 744+37 通过（`extension.test.js` 子测试 37/37，进程退出僵死为既有问题、与本轮无关，已用基线 stash 对比确认）。
- **发版产物**：dsh-vs-sidebar-1.1.7.vsix；lint / test:unit / test:package（115 文件）/ test:secrets 全绿。
- **遗留**：`extension.test.js` 退出僵死（某测试激活的 server/watcher 未 dispose，`npm test` 全量体验受阻）；Diagnose U7 人话化、U8 findFiles 超时、U9 端口 tooltip 仍未做（见 REFACTOR-PLAN.md Phase 4）。

### Round 2026-09-05 · 1.1.2（变更树移交收尾 + 发版）

- 扩展 1.1.1 → 1.1.2。包含前轮 Unreleased 全部内容（事故根治轮 F1-F2、变更树 F3-F9）+ 本轮 HANDOFF-3 两个未解 bug 修复（跨窗口 additionalRoots 注入 / undo 终态反馈 announceUndoResult）。
- **测试**：changeTree 22/22（+2 新例：跨窗口注入根解析、undo 静默分支反馈）；changeTracker 23、toolEditAttribution 4、extension 37、extension-features 6、extension-notifications 1、webviewMessages 6、editObserver 12 全绿。
- **已知未检测项（发版声明）**：FIM Tab 补全（dsh.features.tab-completion，POC）未做端到端检测——本轮未连接真实上游验证补全链路；README 双语已标注。其余功能面以各轮测试坐标为准。
- **运维待办（非代码，延续）**：卸载 0.9.3/1.0.0 旧版扩展；多版本开发期避免 shared home 并存。

### Round 2026-09-04 · Unreleased（事故根治轮：多版本互写 + hmr 自动止血）

- **事故**：session-984d0aad（D:\Coding\DSH 窗口实例）所有工具调用（含空 run_code）0ms 报 `Cannot read properties of undefined (reading 'kind')`，新开会话不愈。取证：会话 zstd 解码 6/6 调用全败、实例启动 38 秒即坏 → 排除 HMR 暂态窗口 → 本机共存 0.9.3/1.0.0 已安装版 + 1.1.1 dev 版共用 profile web，`INTEGRATION_FILES` 清单 5 vs 8 互写同一 `node_modules/dsh-vscode-integration/`（profile mtime 21:52/21:59 翻转实录）→ 新实例加载混合字节 → dsh-tools waterfall（lib/index.js:3105 `gate.kind`）崩。
- **修复①**：dshIntegration 版本守卫（marker + 外来文件清扫 + versionChanged/foreignRemoved 诊断）。
- **修复②**：hmrGuard.ensureHmrDisabled + ServerManager `runtimeProfileGuard` spawn 前注入（手动 hmr disable patch 自动化）。
- **测试**：+13 例（syncGuard 6 + hmrGuard 7 全绿）；serverManager/cleanRestart/extension 旧套件回归全绿（13/6/37）。
- **运维待办（非代码）**：卸载 0.9.3/1.0.0 旧版扩展；多版本开发期避免 shared home 并存。

### Round 2026-09-02 · 1.1.0（session-5f3403fe，HEAD 36a5991）

- 扩展 1.0.2 → 1.1.0：B2 会话治理 / D1 断点桥(32→35) / D2 Diagnose 改版 / D3 onboarding / F-f 端口释放 / D5 发版准备 + 三实测后续修复（标题键名 332cc10、打包加固 d882375、HMR 抖动止损 efad8e5）。
- DSH runtime：本地 `0.1.1-rc.2`；上游源码仓已更新（用户告知），本地未核对。
- 已知上游问题（三件，本轮实测取证）：①双前缀导出命名 ②session.list 投影列缺失 ③HMR 窗口工具崩溃。

### Round 2026-09-03 · 1.1.1（本会话，兼容/适配轮）

- 扩展 1.1.0 → 1.1.1。
- **上游核对结论**（vs master 49a606bc5b = 0.1.2-alpha.5，修复均落在 0.1.2-alpha.1）：
  - ① 双前缀导出命名：**未修**。`sessionLogZipFilename` 移至 `packages/session-query/session-log-export/src/archive.ts:277` + `client/controller.ts:31`，仍拼 `dsh-session-` + 完整 sessionId；测试只覆盖 `a/b→a_b`，无双前缀用例。本地全局安装热修保留；复现与建议修法见 `docs/dev/upstream-issues.md`。
  - ② session.list 投影列缺失：**已修**（`cdb4cc3c68`→`49df707c86`，per-session projection cache 冷读种子 + 创建期 checkpoint + 跨版本读兼容；0.1.1-rc.2 不含）。注意：投影列仍为可选列（缓存缺失 + 大会话跳过 probe 时整列省略）——双形状标题读取器继续有效。
  - ③ HMR 窗口工具崩溃：**默认暴露已移除**（`fd814589fb` module HMR 全面 opt-in，shipped profiles 全关；vendored hmr 源码本身 1.0.16→1.0.17 仅版本号变更）。旧 runtime（≤0.1.1-rc.2）仍暴露——内容感知同步（efad8e5）继续作为扩展侧防线。
- **兼容层**：`dshCompat.js` 新增 `deriveRuntimeIssues`（supported / exportDoublePrefix / sparseProjectionTitles / moduleHmrWindowCrash 四旗标，诊断专用）+ 三个版本常量；Diagnose 报告 compat 区渲染。
- **适配**：`managedRuntimeLaunch.compareDshVersions` 支持 `-alpha.N`/`-beta.N` 预发布（此前 `0.1.2-alpha.5` 解析为 null，全部版本门控落入乐观路径——本轮修复的 bug）；上游包更名注释化（apiproxy → session-controller，双版本注记）。

**同轮事故处置（00:41 开发测试失败）**：session-49fad0a7 里所有工具调用（含无工具 run_code）0ms 即报 `Cannot read properties of undefined (reading 'kind')`——即问题③在 0.1.1-rc.2 的实测复现。取证链：profile `node_modules/dsh-vscode-integration/lib/` 文件在 00:19:37 与 01:18:29 两次被扩展激活同步改写 → rc.2 base 以 `id: hmr` 启用 cordis-plugin-hmr（module HMR 默认开）→ fiber 热重载 → `tools/pre-execute` waterfall 返回 undefined → `gate.kind` 抛错（dsh-tools lib/index.js:3105-3106）。**本地止血（对齐上游 fd814589fb 方向）**：`~/.dsh/profiles/web/cordis.patch.yml` 追加 `id: hmr` disabled 行（备份 cordis.patch.yml.bak-20260903）；杀掉 3081 旧子进程（17:46 起、已污染）；一次性实例 3099 以修补后 profile 端到端复测原测试——run_code 写盘 + node 执行全通、kind 错误 0 次。后续扩展同步集成文件不再触发模块重载；窗口 runtime 由扩展按需重生（自动带新 profile）。

### Round 2026-09-03 深夜 · 1.1.1 P0 修复（reading-kind 事故闭环 + 发版门禁）

- **根因（984d0aad/49fad0a7 等 reading-kind 全灭事故）**：runtime-integration/lib/editObserver.js 的 tools/pre-execute 监听器返回值不调 next()——cordis waterfall 语义为「不调 next() 即以返回值短路整条链」（上游 AGENTS.md 明文），于是 gate=undefined → dsh-tools 读 gate.kind 崩溃 → 该子进程内所有工具调用 0ms 报错（run_code 也是工具）。挂载条件 = 扩展子进程且 versioned bridge 成功启动（index.js:389），故 API 直连探针与无 bridge 实例全部健康、用户侧栏会话必死——「时好时坏」表象由此而来。事故起点 2026-09-02 00:19（C2 文件首次进 profile），今日 21:23/21:59 两轮复现同一根因。
- **次生根因（输入框消失 / #6 回归）**：1.0.0 VSIX 从落后于提交树的脏工作区打包，捆绑 client.js 缺 startEmbeddedSessionFollow；1.0.0 窗口每次激活把回归字节同步进 profile junction，与 F5 dev-host（同步仓库正确字节）乒乓互覆。
- **修复**：① editObserver 恒 return next()（回归测试覆盖全部工具名与抛错路径）；② 发版门禁新增「打包树==git HEAD 逐文件 + sessionFollow 金丝雀」；③ junction 已恢复为仓库字节（editObserver 5823B 修复版在位）。
- **运维事实**：rc.2 不支持 --patch（PATCH_OVERLAY_MIN=0.1.0 断言错误）——扩展子进程全部经 patch-drop 自愈启动，embed overlay 在 rc.2 上从不生效；双窗口（1.0.0 + F5 dev-host）争夺子进程/端口（3082 四次重生、3080 于 21:52 被抢占重生）。F5 测试期间建议禁用 1.0.0 扩展窗口。
- 门禁：integration 101/101、editObserver 12/12、check:w0 全绿后提交。
## 历史上游行为速查 / Historical runtime behavior matrix

以下仅保存 2026-09-03 的旧版本调查结果，不代表当前适配器选择或支持范围；当前精确版本边界见页首。

| DSH runtime | supported | sparseTitles | moduleHmrWindowCrash | 备注 |
|---|---|---|---|---|
| < 0.1.0-rc.7 | no | — | — | 拒启动旗标，spawn 前自愈重试兜底 |
| 0.1.0-rc.7 .. 0.1.1-rc.2 | yes | yes | yes | 本轮实测基线；标题靠 one-shot rename 兜底 |
| 0.1.2-alpha.1 .. alpha.5 | yes | no | no | projection cache + HMR opt-in 生效 |
| 任意已发布版本 | — | — | — | exportDoublePrefix 恒为 yes（上游未修） |

