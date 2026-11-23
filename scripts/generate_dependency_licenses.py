"""从 Cargo 锁定依赖生成第三方 Rust 许可证清单"""

from __future__ import annotations

import argparse
import json
import subprocess
from pathlib import Path


def main() -> None:
    repository = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output", type=Path, default=repository / "docs" / "development" / "dependency-licenses.md"
    )
    parser.add_argument("--check", action="store_true", help="检查已有清单是否与当前锁定依赖一致")
    args = parser.parse_args()

    metadata = subprocess.run(
        [
            "cargo",
            "metadata",
            "--locked",
            "--format-version",
            "1",
            "--filter-platform",
            "x86_64-pc-windows-msvc",
        ],
        cwd=repository,
        capture_output=True,
        check=True,
        text=True,
        encoding="utf-8",
    )
    document = json.loads(metadata.stdout)
    packages = {package["id"]: package for package in document["packages"]}
    workspace_members = set(document["workspace_members"])
    resolved_nodes = {
        node["id"]: {dependency["pkg"] for dependency in node["deps"]}
        for node in document["resolve"]["nodes"]
    }
    direct = {
        dependency_id
        for member in workspace_members
        for dependency_id in resolved_nodes.get(member, set())
        if dependency_id not in workspace_members
    }
    third_party = [packages[package_id] for package_id in resolved_nodes if package_id not in workspace_members]
    third_party.sort(key=lambda package: (package["name"].casefold(), package["version"]))

    rows = []
    for package in third_party:
        license_name = (package.get("license") or "UNKNOWN — license metadata missing").replace("|", "\\|")
        if package["source"] and package["source"].startswith("registry+"):
            source = f"[crates.io](https://crates.io/crates/{package['name']}/{package['version']})"
        else:
            source = package.get("source") or "local path dependency"
        directness = "Direct" if package["id"] in direct else "Transitive"
        rows.append(
            f"| `{package['name']}` | `{package['version']}` | {directness} | "
            f"{license_name} | {source} |"
        )

    report = (
        "# Rust 第三方依赖许可证清单\n\n"
        "依据根目录 `Cargo.lock` 与 `cargo metadata --locked --filter-platform x86_64-pc-windows-msvc` 自动生成。"
        "清单包含 Windows x64 构建实际解析到的第三方依赖；许可证字段来自各 crate 发布元数据；"
        "本清单用于定位来源，不替代对许可证文本、NOTICE、构建脚本和二进制分发义务的人工复核。\n\n"
        "`UNKNOWN` 表示发布元数据没有声明许可证，发布前必须人工确认并解决。\n\n"
        "桌面前端本轮新增 `@xterm/addon-fit` `0.11.0`，用于根据终端面板尺寸调整 xterm.js PTY 行列数；"
        "npm 元数据声明为 MIT，见 [npm 包信息](https://www.npmjs.com/package/@xterm/addon-fit/v/0.11.0) "
        "和 [上游仓库](https://github.com/xtermjs/xterm.js)。\n\n"
        "| Crate | 版本 | 依赖关系 | 声明许可证 | 来源 |\n"
        "|---|---:|---|---|---|\n"
        + "\n".join(rows)
        + "\n"
    )
    output = args.output
    if args.check:
        if not output.is_file() or output.read_text(encoding="utf-8") != report:
            raise SystemExit(f"清单缺失或与锁定的 Windows 依赖不一致：{output}")
        print(f"Verified {len(third_party)} crates")
        return
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(report, encoding="utf-8")
    print(f"Wrote {output} ({len(third_party)} crates)")


if __name__ == "__main__":
    main()
