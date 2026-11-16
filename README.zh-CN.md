# DeepSeek Harness (DSH) for VS Code

[English](README.md) · [简体中文](README.zh-CN.md)

把 DSH 网页前端映射进 VS Code 辅助侧栏，附加编辑器上下文、内联改写选区、审查工作区变更记录 —— 全部运行在你本地安装的 DSH 运行时上。

## 2.0.0 —— IDE 核心减法

本版本是一次刻意的减法：扩展只做三件事，别无其他。

1. **前端映射** —— DSH 网页 UI 运行在 VS Code 侧栏（以及额外的编辑器分栏面板）内，由扩展自有的本地 `dsh web` 子进程支撑。
2. **只跟最新版本** —— 目标版本精确为 DSH `0.2.2-rc.1`。旧版本（`0.2.0-rc.x`、`0.1.2-rc.1`）有意不再支持；下载/安装管线已移除，改为解析本地安装。
3. **少数 IDE 功能** —— 把文件/文件夹/选区/Problems 加入会话、聊天里的文件链接在编辑器打开、Ctrl+K / Ctrl+I 内联编辑、Changes 审查树（diff/接受/撤销）。

2.0.0 砍掉：VS Code 聊天参与者 `@dsh`、LM 模型路由、FIM Tab 补全、MCP 接入、扩展导出 API、诊断/目录/探测面板、引导向导、旧版 CH1/CH2 桥接通道，以及全部规划/证据文档。

## 兼容性

| 项 | 要求 |
|---|---|
| VS Code | ≥ 1.106 桌面版；不支持 remote、虚拟与不受信任工作区 |
| 目标 DSH | 精确 `0.2.2-rc.1`；`npm i -g @deepseek-ai/dsh@0.2.2-rc.1` 或使用桌面版安装 |
| 子进程 Node.js | `^22.19.0 \|\| >=24.0.0`；独立检查所选可执行文件，与 VS Code 自带 Node 无关 |
| 集成包 | `dsh-vscode-integration@0.12.0`，随扩展捆绑并同步进目标 profile |

其他 DSH 版本一律视为未验证，启动前即拒绝。已在运行且无已验证集成握手的外部实例仅作浏览器式展示，绝不接收会话写入。

## 用法

1. `Ctrl+Alt+B` 连接侧栏。
2. **Add to DSH Thread** 把文件/选区/文件夹/Problems 以紧凑链接追加进 **主 Conversation** 草稿（启用后 `Ctrl+L` 直接附加当前选区）。
3. 聊天中的文件引用经认证文档桥直接在编辑器打开。
4. **Ctrl+K**（选区）与 **Ctrl+I**（文件）把编辑指令送入会话草稿（经 `dsh.features.ctrl-k` / `dsh.features.ctrl-i` 启用）。
5. 用 **Changes** 树审查 DSH 改动：每条记录可 diff、接受或撤销。确认的原生工具编辑在执行后记录；该视图不构成对任意工作区的等价性认证。
6. `Ctrl+Alt+N` 打开额外的 DSH 编辑器分栏面板，共用同一子进程。

## 安装

已发布构建见 [Marketplace](https://marketplace.visualstudio.com/items?itemName=Xizhi1024.dsh-vs-sidebar)。开发验证：`npm run check:w0`（lint + 单元测试 + 打包门 + 密钥门）。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `dsh.port` | 3080 | 配置的 DSH web 端口 |
| `dsh.autoStart` | true | VS Code 启动时拉起自有服务 |
| `dsh.home.mode` | shared | `shared`：官方 `~/.dsh`；`isolated`：扩展私有 home |
| `dsh.profile` | vscode | 基础 profile；目标版本追加 `-dsh022rc1` |
| `dsh.launch.method` | auto | `auto`：解析本地安装，回退 `dsh` CLI；`command`：仅 CLI |
| `dsh.runtime.version` | 空 | 可选的精确版本锁定（必须为 `0.2.2-rc.1`） |
| `dsh.closePolicy` | onVscodeExit | 自有服务的生命周期策略 |
| `dsh.features.thread-attachment` | true | 加入会话系列命令 |
| `dsh.features.editor-links` | true | 聊天文件链接在编辑器打开 |
| `dsh.features.changes-review` | true | Changes 审查树 |
| `dsh.features.ctrl-k` / `ctrl-i` | false | 内联编辑命令 |
| `dsh.keybindings.ctrlL` | false | Ctrl+L 附加选区 |
| `dsh.multiInstance.entry` | true | 视图标题显示 New Instance 入口 |

完整列表见 `package.json`。
