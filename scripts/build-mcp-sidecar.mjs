import { execFileSync } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rustcDetails = execFileSync("rustc", ["-vV"], {
  cwd: repositoryRoot,
  encoding: "utf8",
});
const hostTriple = rustcDetails.match(/^host: (.+)$/m)?.[1];
const targetTriple = process.env.TAURI_ENV_TARGET_TRIPLE ?? hostTriple;
const debug = process.argv.includes("--debug");

if (targetTriple !== "x86_64-pc-windows-msvc") {
  throw new Error(
    `LiteShell Windows sidecar packaging requires x86_64-pc-windows-msvc; received ${targetTriple ?? "unknown"}`,
  );
}

execFileSync(
  "cargo",
  [
    "build",
    "--locked",
    "--manifest-path",
    "Cargo.toml",
    "--package",
    "termarc-mcp-server",
    "--bin",
    "termarc-mcp-server",
    ...(debug ? [] : ["--release", "--target", targetTriple]),
  ],
  { cwd: repositoryRoot, stdio: "inherit" },
);

const executableName = "termarc-mcp-server.exe";
const source = path.join(
  repositoryRoot,
  "target",
  ...(debug ? ["debug"] : [targetTriple, "release"]),
  executableName,
);
const binaryDirectory = path.join(repositoryRoot, "apps", "desktop", "src-tauri", "binaries");
const destination = path.join(
  binaryDirectory,
  `termarc-mcp-server-${targetTriple}.exe`,
);

await mkdir(binaryDirectory, { recursive: true });
await copyFile(source, destination);
process.stdout.write(`Staged MCP sidecar: ${path.relative(repositoryRoot, destination)}\n`);
