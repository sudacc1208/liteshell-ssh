<p align="center">
  <img src="apps/desktop/src-tauri/icons/icon.png" width="80" height="80" alt="">
</p>

<h1 align="center">LiteShell</h1>

<p align="center">
  <strong>面向 Windows 的 SSH 客户端</strong><br>
  一个窗口看日志、查负载、改配置。
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#接入-mcp">MCP</a> ·
  <a href="CHANGELOG.md">更新日志</a> ·
  <a href="CONTRIBUTING.md">参与贡献</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/workspace-dark.png">
  <img src=".github/assets/workspace-light.png" alt="LiteShell 工作区，左侧显示 Linux 资源和网络趋势，右上是 SSH 终端，右下是 SFTP 文件列表">
</picture>

<p align="center"><sub>Linux 监控、SSH 终端和 SFTP 文件管理（示例数据）</sub></p>

## 主要功能

- **多主机管理**　从 OpenSSH 配置导入连接，用标签页切换会话。支持自动重连和最多四跳的 ProxyJump。
- **Linux 监控**　排查日志时，随时查看 CPU、内存、网络、磁盘和进程排行，或展开历史趋势回看异常时段。
- **SFTP 文件管理**　文件区可跟随终端报告的当前目录。你可以直接编辑远程文本，也可以比较本地与远程目录后单向同步。
- **断点续传**　上传和下载都能暂停。重启后，打开原连接的「传输」页，即可从已保存的进度继续。
- **端口转发**　支持本地转发、远程转发和动态 SOCKS5 代理。常用规则可以保存，按需启动。

## 快速开始

LiteShell 仍在开发中，尚未发布正式安装包。现在可以在 **Windows 10/11 x64** 上从源码运行。

请先安装 Git、Node.js 24 和 npm、Rust stable（`x86_64-pc-windows-msvc`）、Microsoft C++ Build Tools（MSVC x64）和 WebView2 Runtime。然后在 PowerShell 中运行以下命令。

```powershell
git clone https://github.com/sudacc1208/liteshell-ssh.git
cd liteshell-ssh/apps/desktop
npm ci
npm run tauri dev
```

### 连接第一台服务器

1. 在首页按 `用户名@主机地址:端口` 的格式输入自己的 SSH 地址，例如 `ops@192.0.2.14:22`。使用默认端口时可省略 `:22`。
2. 点击「连接」，确认连接名称，输入密码或选择 OpenSSH 私钥，然后点击「保存并连接」。
3. 首次连接时，通过服务器控制台或管理员核对主机密钥指纹，一致后点击「确认主机密钥」。已保存的指纹发生变化时，LiteShell 会阻止自动连接，等待你核实。

主机地址、用户名等连接信息保存在本机 SQLite 数据库中。密码、私钥和私钥口令由当前用户的 Windows 凭据管理器保管。

## 接入 MCP

LiteShell 提供独立的本地 MCP Server，通过 stdio 与 AI 客户端通信。**MCP 默认关闭，按服务器单独授权。** 日常使用 SSH 和 SFTP 无需启用它。

例如，想让 AI 帮忙查找占用 CPU 最高的进程，只需授予「运行状态只读」权限。

1. 打开「设置 → MCP 访问 → 权限管理」，勾选「启用 MCP 访问」，为目标服务器选择权限并保存。
2. 切换到「接入方式」，选择 Codex、Claude Code 或 Cursor，复制生成的配置，按页面提示添加到客户端。
3. 在客户端发起查询，回到「权限管理」查看调用记录和授权结果。

| 权限 | 在上一级基础上新增的能力 |
| --- | --- |
| 运行状态只读 | 查看系统信息、监控指标、进程、监听端口和运行中的服务 |
| 文件只读 | 浏览目录、读取普通 UTF-8 文本文件，范围取决于 SSH 用户权限 |
| 文件读写 | 在指定的写入目录内创建文件夹、创建和编辑文本文件 |
| 文件读写和删除 | 请求删除写入目录内的单个文件、符号链接或空目录，每次都需桌面审批 |

任意 Shell 命令需要单独启用并逐条审批。桌面端无法审批时，删除请求和 Shell 命令都会被拒绝。MCP 暂不支持文件上传和下载，桌面 SFTP 可正常使用。

## 开发与构建

[桌面端](apps/desktop) 使用 Tauri 2、React、TypeScript 和 xterm.js。[MCP Server](apps/mcp-server) 与桌面端共用 [Rust Core](crates/termarc-core)，由它统一处理 SSH、SFTP 和权限校验。为兼容已有配置，部分包名、工具名和配置键沿用 `termarc` 前缀。

<details>
<summary>构建 Windows x64 安装包</summary>

完成依赖安装后，在 `apps/desktop` 目录执行。构建 MSI 需要 WiX Toolset 3。

```powershell
npm run tauri -- build --bundles msi
```

安装包位于仓库根目录下的 `target/release/bundle/msi/`，包含 `termarc-mcp-server.exe`、项目许可证 `LICENSE.txt` 和 SPDX 2.3 格式的软件物料清单（SBOM）。构建步骤见 [Windows 打包工作流](.github/workflows/windows-package.yml)。

</details>

<details>
<summary>更新应用图标</summary>

修改 [SVG 母版](apps/desktop/src-tauri/icons/icon.svg) 后，在仓库根目录运行 `python scripts/generate_termarc_icon.py`。脚本会调用已安装的 Tauri CLI 生成 PNG 和 Windows ICO 图标。重新构建桌面程序后生效。

</details>

## 反馈与贡献

- 遇到问题或有功能建议，欢迎[提交 Issue](https://github.com/sudacc1208/liteshell-ssh/issues)。报告问题时请附上 Windows 版本、LiteShell 版本、复现步骤和预期结果。
- 准备提交 Pull Request，请先阅读[贡献指南](CONTRIBUTING.md)，其中列出了开发约定和检查命令。
- 安全问题请按[安全报告说明](SECURITY.md)私下反馈。请勿在公开 Issue 中粘贴凭据、真实服务器信息或漏洞细节。

## 许可证

LiteShell 采用 [Apache License 2.0](LICENSE) 开源。第三方依赖和资源遵循各自的许可证。
