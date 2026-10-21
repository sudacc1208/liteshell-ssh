# TermArc

TermArc 是一款面向 Windows 的远程服务器工作台，目标提供 SSH 终端、SFTP、服务器监控、端口转发和独立 MCP Server。

当前仓库处于 **Phase 3：独立 MCP Server**。每台服务器可设为 Level 0 关闭、Level 1 运行状态只读、Level 2 文件只读、Level 3 文件读写或 Level 4 文件读写和删除。进程、监听端口和服务查询由 TermArc 内置，不需要配置 Shell 命令；文本文件通过 SFTP 读取，不调用 `cat` 或 `grep`。Level 3/4 写入仅限配置目录，Level 4 删除和单独开启的任意 Shell 都需要桌面逐次批准。MCP 文件上传/下载仍关闭，桌面 SFTP 不受影响。端口转发、MCP 审计和运行日志已接入工作台，Phase 2/3 的 Windows 桌面交互与 MCP 客户端联调仍待完成。进度见 [阶段状态](docs/development/phase-status.md)。

## 技术栈

- Tauri 2、React、TypeScript、Vite
- Rust 稳定版、Tokio
- russh / russh-sftp（SSH PTY 与 SFTP 核心已通过回环 fixture 和隔离 Linux 实机验证）
- rmcp stdio（独立 MCP Server，支持 Level 0–4 主机权限、文件读写、固定状态查询和经桌面审批的高风险操作）
- SQLite、Windows Credential Manager（连接配置和凭据保护已接入）

## 当前能力

- 多服务器 SSH 连接、交互式终端、多标签与终端分屏
- SFTP 双栏文件管理、传输队列、文件预览/编辑、常用远程目录、目录比较与单向同步
- Linux CPU、内存、磁盘和网络监控，支持历史趋势
- SSH 本地、远程和 SOCKS5 端口转发
- 独立 MCP stdio Server，按主机和权限等级授权并记录审计
- 支持最多四跳的 SSH ProxyJump

MCP 默认关闭；文件上传和下载工具当前关闭。删除与任意 Shell 命令需 TermArc 桌面逐次批准。版本实现和未完成的验收项见 [阶段状态](docs/development/phase-status.md)。

## 开发环境

- Windows 10/11 x64
- Microsoft C++ Build Tools（MSVC x64）
- Rust stable `x86_64-pc-windows-msvc`，含 rustfmt 和 clippy
- Node.js 24、npm
- WebView2 Runtime

## 启动桌面壳

```powershell
cd apps/desktop
npm ci
npm run tauri dev
```

## 构建 Windows 安装包

在 Windows x64 开发环境的 `apps/desktop` 目录运行：

```powershell
npm run tauri -- build
```

Release 构建会自动编译并捆绑 `termarc-mcp-server.exe`。MSI 需要 WiX Toolset 3，NSIS 安装包需要 NSIS；具体要求见 [Tauri Windows 安装文档](https://v2.tauri.app/distribute/windows-installer/)。构建结果位于 workspace 的 `target/release/bundle/`。

打包前会从 Cargo 和 npm 锁定文件生成 SPDX 2.3 SBOM，保存到 `target/release/sbom/`，并作为 `sbom/TermArc.spdx.json` 放入安装包资源。SBOM 不代表 TermArc 根许可证已确定，发布前仍需完成 [许可证评估](docs/development/license-review.md) 和 [SBOM 复核](docs/development/sbom.md)。

## 检查

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm --prefix apps/desktop run typecheck
npm --prefix apps/desktop run lint
npm --prefix apps/desktop run test:unit
npm --prefix apps/desktop run build
```

项目规则见 [AGENTS.md](AGENTS.md)。架构、验证和研究文档位于 `docs/`。

贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题报告状态见 [SECURITY.md](SECURITY.md)。

MCP 客户端接入步骤见 [Codex、Claude Code 与 Cursor 配置指南](docs/user-guide/mcp-client-setup.md)。

## 许可

项目许可证尚待维护者确认。第三方依赖许可清单见 [依赖许可证清单](docs/development/dependency-licenses.md)；项目许可证确认前不对外发布或声明项目许可证。
