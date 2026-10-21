"""为 Windows Tauri 壳生成简洁的 LiteShell ICO 资源"""

from __future__ import annotations

import math
import struct
from pathlib import Path


SIZE = 64
BACKGROUND = (24, 35, 52, 255)
ACCENT = (68, 211, 196, 255)
FOREGROUND = (232, 240, 247, 255)


def distance_to_segment(x: float, y: float, start: tuple[int, int], end: tuple[int, int]) -> float:
    dx = end[0] - start[0]
    dy = end[1] - start[1]
    length_squared = dx * dx + dy * dy
    projection = 0.0 if length_squared == 0 else max(
        0.0,
        min(1.0, ((x - start[0]) * dx + (y - start[1]) * dy) / length_squared),
    )
    nearest_x = start[0] + projection * dx
    nearest_y = start[1] + projection * dy
    return math.hypot(x - nearest_x, y - nearest_y)


def pixel_color(x: int, y: int) -> tuple[int, int, int, int]:
    color = BACKGROUND
    center_x, baseline_y = 32, 35
    distance = math.hypot(x - center_x, y - baseline_y)
    if y <= baseline_y and 14.5 <= distance <= 19.5:
        color = ACCENT
    if distance_to_segment(x, y, (13, 35), (13, 49)) <= 2.5:
        color = ACCENT
    if distance_to_segment(x, y, (51, 35), (51, 49)) <= 2.5:
        color = ACCENT
    if distance_to_segment(x, y, (13, 49), (51, 49)) <= 2.5:
        color = ACCENT
    if distance_to_segment(x, y, (24, 28), (34, 35)) <= 2.5:
        color = FOREGROUND
    if distance_to_segment(x, y, (34, 35), (24, 42)) <= 2.5:
        color = FOREGROUND
    if distance_to_segment(x, y, (38, 42), (45, 42)) <= 2.5:
        color = ACCENT
    return color


def main() -> None:
    rgba = [pixel_color(x, y) for y in range(SIZE - 1, -1, -1) for x in range(SIZE)]
    bgra = bytes(channel for red, green, blue, alpha in rgba for channel in (blue, green, red, alpha))
    mask_row_bytes = ((SIZE + 31) // 32) * 4
    mask = bytes(mask_row_bytes * SIZE)
    image = struct.pack(
        "<IiiHHIIiiII",
        40,
        SIZE,
        SIZE * 2,
        1,
        32,
        0,
        len(bgra) + len(mask),
        0,
        0,
        0,
        0,
    ) + bgra + mask
    directory = struct.pack("<HHH", 0, 1, 1)
    entry = struct.pack("<BBBBHHII", SIZE, SIZE, 0, 0, 1, 32, len(image), 22)
    output = Path(__file__).resolve().parents[1] / "apps" / "desktop" / "src-tauri" / "icons" / "icon.ico"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(directory + entry + image)
    print(f"Wrote {output}")


if __name__ == "__main__":
    main()
