import type { Terminal } from "@xterm/xterm";

/** 终端报告的目录只用于发起当前会话的 SFTP 浏览请求 */
export type TerminalDirectory = {
  hostname: string;
  username?: string;
  path: string;
};

function usablePath(path: string): boolean {
  return path.length <= 4096 && !/[\p{Cc}\uFFFD]/u.test(path)
    && !path.split("/").some((part) => part === ".." || part === ".");
}

/** 只认完整提示符，短目录名、截断路径和输入的命令都无法证明当前目录 */
export function directoryFromPrompt(prompt: string): TerminalDirectory | null {
  const match = /^([^@:\s]+)@([^@:\s]+):(.+)[#$]$/.exec(prompt)
    ?? /^\[([^@\s]+)@([^@\s\]]+) ([^\]]+)\][#$]$/.exec(prompt);
  if (!match) return null;
  const [, username, hostname, path] = match;
  if (!username || !hostname || !path || !usablePath(path)) return null;
  // 行尾可能是命令回显中的 $ 或 #，无法区分时等待下一条明确的目录报告
  if (/[#$]\s/.test(path) || path.split("/").some((part) => part === "..." || part === "…")) return null;
  // 让 SFTP 以登录目录为基准解析 ~，不假定用户的主目录位于 /home
  if (path === "~" || path.startsWith("~/")) return { username, hostname, path: "." + path.slice(1) };
  return path.startsWith("/") ? { username, hostname, path } : null;
}

/** xterm 已经处理分包、BEL 和 ST，此处只解析 OSC 7 中的文件 URI */
export function directoryFromOsc(data: string): TerminalDirectory | null {
  if (data.length > 16384) return null;
  const match = /^file:\/\/(\[[0-9a-f:]+\]|[^/?#@:\s\\]*)(\/[^?#]*)$/i.exec(data);
  if (!match || !match[2] || /%2f/i.test(match[2])) return null;
  try {
    const path = decodeURIComponent(match[2]);
    if (!usablePath(path)) return null;
    return { hostname: match[1] ?? "", path };
  } catch {
    return null;
  }
}

function normalizedHost(hostname: string) {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function matchesHost(name: string, candidate: string): boolean {
  const fullName = normalizedHost(candidate);
  return name === fullName || (!/^[\d.]+$/.test(fullName) && name === fullName.split(".")[0]);
}

/** 主机只与本次连接的地址或监控采集到的主机名匹配，不从远端输出切换连接 */
export function resolveTerminalDirectory(
  report: TerminalDirectory | null,
  host: { hostname: string; username: string },
  serverHostname?: string | null,
): string | null {
  if (!report || (report.username !== undefined && report.username !== host.username)) return null;
  const name = normalizedHost(report.hostname);
  if (!name) return null;
  const matches = [host.hostname, serverHostname].some((candidate) => candidate && matchesHost(name, candidate));
  return matches ? report.path : null;
}

/** 同一提示行优先使用 OSC 7 的精确路径。全屏程序和无法确认来源的报告暂停跟随 */
export function watchTerminalDirectory(terminal: Terminal, report: (directory: TerminalDirectory | null) => void) {
  let osc: TerminalDirectory | null = null;
  const handler = terminal.parser.registerOscHandler(7, (data) => {
    if (terminal.buffer.active.type !== "normal") return true;
    osc = directoryFromOsc(data);
    report(osc);
    return true;
  });
  const newline = terminal.onLineFeed(() => { osc = null; });
  const reset = () => {
    osc = null;
    report(null);
  };
  // 命令执行中可能已经进入另一台主机，恢复跟随时不能再使用上一条提示符
  const input = terminal.onData((data) => {
    if (/[\r\n]/.test(data)) reset();
  });
  const screen = terminal.buffer.onBufferChange(reset);
  return {
    onPrompt(prompt: string) {
      const directory = directoryFromPrompt(prompt);
      if (osc && directory) {
        const consistent = !osc.hostname || matchesHost(normalizedHost(directory.hostname), osc.hostname);
        report(consistent ? { ...directory, hostname: osc.hostname || directory.hostname, path: osc.path } : null);
      } else {
        report(directory ?? osc);
      }
      osc = null;
    },
    dispose() {
      handler.dispose();
      newline.dispose();
      input.dispose();
      screen.dispose();
    },
  };
}
