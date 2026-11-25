import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createDirectoriesWithCancellation,
  collectDirectoriesToCreate,
  compareDirectoryTrees,
  isWindowsCompatibleRelativePath,
  selectedRows,
  type DirectorySyncRow,
  type LocalDirectoryEntry,
} from "./directorySync.ts";
import type { RemoteDirectoryEntry } from "./RemoteDirectoryPane.tsx";

function localEntry(name: string, overrides: Partial<LocalDirectoryEntry> = {}): LocalDirectoryEntry {
  return { name, path: `C:\\sync\\${name}`, kind: "file", size: 10, modifiedAt: 100, ...overrides };
}

function remoteEntry(name: string, overrides: Partial<RemoteDirectoryEntry> = {}): RemoteDirectoryEntry {
  return { name, path: `/srv/${name}`, kind: "file", size: 10, permissions: 0o644, modifiedAt: 100, ...overrides };
}

function byPath(rows: DirectorySyncRow[]): Map<string, DirectorySyncRow> {
  return new Map(rows.map((row) => [row.relativePath, row]));
}

test("按相对路径、类型、大小和修改时间区分差异", () => {
  const local = new Map([
    ["local.txt", localEntry("local.txt")],
    ["same.txt", localEntry("same.txt")],
    ["size.txt", localEntry("size.txt")],
    ["time.txt", localEntry("time.txt")],
    ["unknown.txt", localEntry("unknown.txt", { modifiedAt: null })],
    ["link", localEntry("link", { kind: "symlink" })],
    ["type-conflict", localEntry("type-conflict", { kind: "directory", size: null })],
  ]);
  const remote = new Map([
    ["remote.txt", remoteEntry("remote.txt")],
    ["same.txt", remoteEntry("same.txt")],
    ["size.txt", remoteEntry("size.txt", { size: 11 })],
    ["time.txt", remoteEntry("time.txt", { modifiedAt: 101 })],
    ["unknown.txt", remoteEntry("unknown.txt", { modifiedAt: null })],
    ["type-conflict", remoteEntry("type-conflict")],
  ]);

  const rows = byPath(compareDirectoryTrees(local, remote));
  assert.equal(rows.get("local.txt")?.status, "local_only");
  assert.equal(rows.get("remote.txt")?.status, "remote_only");
  assert.equal(rows.get("same.txt")?.status, "same");
  assert.equal(rows.get("size.txt")?.status, "changed");
  assert.equal(rows.get("time.txt")?.status, "changed");
  assert.equal(rows.get("unknown.txt")?.status, "uncertain");
  assert.equal(rows.get("link")?.status, "unsupported");
  assert.equal(rows.get("type-conflict")?.status, "conflict");
});

test("将大小写冲突、Windows 不兼容名称和冲突子路径从同步中排除", () => {
  const rows = byPath(compareDirectoryTrees(
    new Map([
      ["README", localEntry("README")],
      ["bad:name", localEntry("bad:name", { kind: "directory", size: null })],
      ["bad:name/child.txt", localEntry("child.txt")],
    ]),
    new Map([
      ["readme", remoteEntry("readme")],
      ["bad:name", remoteEntry("bad:name", { kind: "directory", size: null })],
      ["bad:name/child.txt", remoteEntry("child.txt")],
    ]),
  ));

  assert.equal(rows.get("README")?.status, "conflict");
  assert.equal(rows.get("readme")?.status, "conflict");
  assert.equal(rows.get("bad:name")?.status, "conflict");
  assert.equal(rows.get("bad:name/child.txt")?.status, "conflict");
});

test("按同步方向筛选已勾选项目，并允许用户显式选择不确定项", () => {
  const rows = compareDirectoryTrees(
    new Map([
      ["upload.txt", localEntry("upload.txt")],
      ["changed.txt", localEntry("changed.txt", { size: 12 })],
      ["unknown.txt", localEntry("unknown.txt", { modifiedAt: null })],
      ["link", localEntry("link", { kind: "symlink" })],
    ]),
    new Map([
      ["download.txt", remoteEntry("download.txt")],
      ["changed.txt", remoteEntry("changed.txt")],
      ["unknown.txt", remoteEntry("unknown.txt", { modifiedAt: null })],
    ]),
  );
  const checked = new Set(["upload.txt", "download.txt", "changed.txt", "unknown.txt", "link"]);

  assert.deepEqual(new Set(selectedRows(rows, checked, "upload").map((row) => row.relativePath)), new Set(["upload.txt", "changed.txt", "unknown.txt"]));
  assert.deepEqual(new Set(selectedRows(rows, checked, "download").map((row) => row.relativePath)), new Set(["download.txt", "changed.txt", "unknown.txt"]));
  assert.deepEqual(selectedRows(null, checked, "upload"), []);
});

test("去重并按层级顺序创建同步目标所需目录", () => {
  const rows: DirectorySyncRow[] = [
    { relativePath: "assets", local: localEntry("assets", { kind: "directory", size: null }), status: "local_only", detail: "" },
    { relativePath: "assets/img", local: localEntry("img", { kind: "directory", size: null }), status: "local_only", detail: "" },
    { relativePath: "assets/img/logo.svg", local: localEntry("logo.svg"), status: "local_only", detail: "" },
  ];
  const fileAndSubdirectory = collectDirectoriesToCreate([rows[1]!, rows[2]!], rows, "upload");
  const selectedDirectory = collectDirectoriesToCreate([rows[0]!], rows, "upload");

  assert.deepEqual(fileAndSubdirectory, ["assets", "assets/img"]);
  assert.deepEqual(selectedDirectory, ["assets"]);
});

test("远程目录部分创建后取消时刷新文件区并停止后续创建", async () => {
  const createdPaths: string[] = [];
  let cancelled = false;
  let refreshCount = 0;

  const completed = await createDirectoriesWithCancellation(
    ["assets", "assets/img"],
    () => cancelled,
    async (path) => {
      createdPaths.push(path);
      cancelled = true;
      return true;
    },
    () => { refreshCount += 1; },
  );

  assert.equal(completed, false);
  assert.deepEqual(createdPaths, ["assets"]);
  assert.equal(refreshCount, 1);
});

test("远程目录部分创建后失败时仍刷新文件区", async () => {
  let refreshCount = 0;

  await assert.rejects(
    createDirectoriesWithCancellation(
      ["assets", "assets/img"],
      () => false,
      async (path) => {
        if (path === "assets/img") throw new Error("创建失败");
        return true;
      },
      () => { refreshCount += 1; },
    ),
    /创建失败/,
  );

  assert.equal(refreshCount, 1);
});

test("校验 Windows 文件名中的保留名称和非法字符", () => {
  assert.equal(isWindowsCompatibleRelativePath("src/main.ts"), true);
  assert.equal(isWindowsCompatibleRelativePath("folder/NUL.txt"), false);
  for (const prefix of ["com", "lpt"]) {
    for (const digit of ["¹", "²", "³"]) {
      const path = `folder/${prefix}${digit}.txt`;
      assert.equal(isWindowsCompatibleRelativePath(path), false, path);
    }
  }
  assert.equal(isWindowsCompatibleRelativePath("folder/COM⁴.txt"), true);
  assert.equal(isWindowsCompatibleRelativePath("folder/trailing."), false);
  assert.equal(isWindowsCompatibleRelativePath("folder/has:name"), false);
  assert.equal(isWindowsCompatibleRelativePath("folder/with\\slash"), false);
});
