"""从 SVG 母版生成 LiteShell 桌面图标及全蓝备选资源"""

from __future__ import annotations

import struct
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
ICONS = ROOT / "apps" / "desktop" / "src-tauri" / "icons"
TAURI_CLI = ROOT / "apps" / "desktop" / "node_modules" / "@tauri-apps" / "cli" / "tauri.js"
SIZES = (16, 20, 24, 32, 40, 48, 64, 128, 256)


def generate_resources(source: Path, destination: Path) -> None:
    """复用 Tauri 的 SVG 渲染，生成透明 PNG 和多分辨率 ICO"""
    temporary_root = ROOT / "target"
    temporary_root.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="liteshell-icons-", dir=temporary_root) as temporary:
        output = Path(temporary)
        command = ["node", str(TAURI_CLI), "icon", str(source), "--output", str(output)]
        for size in (*SIZES, 1024):
            command.extend(("--png", str(size)))
        subprocess.run(command, cwd=ROOT, check=True)

        images = [(size, (output / f"{size}x{size}.png").read_bytes()) for size in SIZES]
        directory = bytearray(struct.pack("<HHH", 0, 1, len(images)))
        offset = 6 + 16 * len(images)
        for size, image in images:
            # ICO 使用 0 表示 256 像素，每档直接保留 Tauri 生成的 RGBA PNG
            directory.extend(struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(image), offset))
            offset += len(image)

        destination.with_suffix(".ico").write_bytes(bytes(directory) + b"".join(image for _, image in images))
        destination.with_suffix(".png").write_bytes((output / "1024x1024.png").read_bytes())
        print(f"Generated {destination.relative_to(ROOT)}.ico / .png")


def main() -> None:
    if not TAURI_CLI.is_file():
        raise SystemExit("缺少项目 Tauri CLI，请先运行 npm --prefix apps/desktop ci")

    master = ICONS / "icon.svg"
    variants = ICONS / "variants"
    variants.mkdir(parents=True, exist_ok=True)
    blue_source = variants / "icon-blue.svg"
    ET.register_namespace("", "http://www.w3.org/2000/svg")
    tree = ET.parse(master)
    left = tree.getroot().find("{http://www.w3.org/2000/svg}g[@id='left-column']")
    right = tree.getroot().find("{http://www.w3.org/2000/svg}g[@id='right-column']")
    if left is None or right is None or not left.get("fill"):
        raise SystemExit("SVG 母版需保留 left-column、right-column 分组和左列填充色")
    right.set("fill", left.attrib["fill"])
    tree.write(blue_source, encoding="utf-8")
    generate_resources(master, ICONS / "icon")
    generate_resources(blue_source, variants / "icon-blue")


if __name__ == "__main__":
    main()
