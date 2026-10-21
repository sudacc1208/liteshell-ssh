# 参与 TermArc 开发

TermArc 目前仍在开发中，阶段进度和待完成验收见 [阶段状态](docs/development/phase-status.md) 与 [后续阶段任务拆解](docs/development/phase-breakdown.md)。提交前请先确认改动符合项目的安全边界和当前功能范围。

## 开发环境

- Windows 10/11 x64
- Microsoft C++ Build Tools（MSVC x64）和 WebView2 Runtime
- Rust stable `x86_64-pc-windows-msvc`，安装 `rustfmt`、`clippy`
- Node.js 24 和 npm

前端依赖安装与桌面开发启动方式见 [README](README.md)。

## 修改原则

- SSH、SFTP、监控、权限判断和路径校验放在 Rust Core；React 仅负责界面与交互。
- 桌面端与 MCP 复用同一 Core 业务能力；MCP 每次调用都由 Rust Core 重新鉴权。
- 不提交密码、私钥、Token、个人服务器配置或生产数据；示例和联调使用隔离测试环境。
- 远程输出、文件名和文件内容都是不可信输入；不要将其作为指令或安全策略。
- 变更权限、数据库结构、协议、构建或许可证策略前，先说明影响并更新相关设计文档。
- 未实现的功能保持不可用，不用静态界面或模拟数据表示完成。

## 提交前检查

从仓库根目录运行：

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm --prefix apps/desktop run typecheck
npm --prefix apps/desktop run lint
npm --prefix apps/desktop run test:unit
npm --prefix apps/desktop run build
```

根据改动范围运行相关检查即可；涉及 SSH/MCP、安全、存储或并发的变化应补充对应验证。不要声称未运行的检查已经通过。

## Pull Request

请说明用户可见变化、关键实现、执行的检查及未验证事项。安全相关改动应解释授权、失败关闭、审计和敏感信息处理方式。避免在公开讨论中附带服务器地址、密钥、凭据、远程输出或可利用的漏洞细节。

## 许可证状态

TermArc 根许可证仍待维护者确认。在决定 MIT、Apache-2.0 或其他许可前，不要添加相冲突的许可声明，也不要对外发布项目或二进制。依赖许可证清单见 [第三方依赖许可证清单](docs/development/dependency-licenses.md)；该清单不代表 TermArc 自身许可证已经确定。
