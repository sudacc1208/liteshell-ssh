# LiteShell

LiteShell 是一款面向 Windows 的独立 SSH 桌面客户端，提供多服务器终端、SFTP 文件管理、Linux 监控、SSH 端口转发和可独立运行的 MCP Server。

项目仍在开发中，尚未发布正式版本。当前实现包括：

- 多服务器 SSH 连接、交互式终端和多标签
- SFTP 双栏文件管理、传输队列、文件预览与编辑、远程目录比较和单向同步
- Linux CPU、内存、磁盘和网络监控，支持历史趋势
- SSH 本地、远程和 SOCKS5 端口转发
- 独立 MCP stdio Server，按主机和权限等级授权并记录审计
- 最多四跳的 SSH ProxyJump

MCP 默认关闭，服务器需逐台授权。Level 1 提供系统状态查询，Level 2 增加远程目录浏览和文本读取，Level 3 允许受限目录内创建或编辑文件，Level 4 增加逐次桌面审批的单路径删除。任意 Shell 命令需单独启用并逐次桌面审批；桌面不可用时拒绝执行。MCP 文件上传和下载当前关闭，桌面 SFTP 不受影响。

为兼容已有本机配置和 MCP 客户端，Cargo/npm 包名、MCP 工具名与配置键、应用数据标识中的 `termarc` 前缀暂时保留；桌面应用和发布展示统一使用 LiteShell。

## 技术栈

- Tauri 2、React、TypeScript、Vite
- Rust stable、Tokio
- russh / russh-sftp
- rmcp stdio
- SQLite、Windows Credential Manager

## 开发环境

- Windows 10/11 x64
- Microsoft C++ Build Tools（MSVC x64）
- Rust stable `x86_64-pc-windows-msvc`，含 rustfmt 和 clippy
- Node.js 24、npm
- WebView2 Runtime

## 启动桌面应用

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

打包前会从 Cargo 和 npm 锁定文件生成 SPDX 2.3 SBOM，保存到 `target/release/sbom/`，并作为 `sbom/LiteShell.spdx.json` 放入安装包资源。项目根许可证尚未确定，正式公开或发布前需要先完成许可证选择。

## 应用图标

应用图标的矢量母版为 `apps/desktop/src-tauri/icons/icon.svg`。修改母版后运行以下命令，复用已安装的 Tauri CLI 生成透明 PNG 和 Windows 多分辨率 ICO；全蓝备选保存在同目录的 `variants/` 中，原始全蓝概念图也单独保留。

```powershell
python scripts/generate_termarc_icon.py
```

生成图标后需重新构建桌面程序，已运行的程序和已有安装包不会自动更新图标。

## 检查

```powershell
cargo fmt --all -- --check
npm --prefix apps/desktop run build:mcp
npm --prefix apps/desktop run sbom
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm --prefix apps/desktop run typecheck
npm --prefix apps/desktop run lint
npm --prefix apps/desktop run test:unit
npm --prefix apps/desktop run build
```

项目开发规则见 [AGENTS.md](AGENTS.md)。贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题报告说明见 [SECURITY.md](SECURITY.md)。MCP 客户端配置由桌面应用的 MCP 设置页生成。

## 许可证

LiteShell 根许可证尚待维护者确认。正式公开仓库或发布二进制前，需要确定项目许可证并复核第三方依赖许可证。
