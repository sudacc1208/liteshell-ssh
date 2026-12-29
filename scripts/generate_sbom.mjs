import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targetTriple = "x86_64-pc-windows-msvc";
const includeReleaseSidecar = process.argv.includes("--release-sidecar");
const packageLockPath = path.join(repositoryRoot, "apps", "desktop", "package-lock.json");
const packageJsonPath = path.join(repositoryRoot, "apps", "desktop", "package.json");
const tauriConfigPath = path.join(repositoryRoot, "apps", "desktop", "src-tauri", "tauri.conf.json");

function stableId(scope, value) {
  const digest = createHash("sha256").update(`${scope}:${value}`).digest("hex").slice(0, 24);
  return `SPDXRef-${scope}-${digest}`;
}

function cargoPurl(name, version) {
  return `pkg:cargo/${encodeURIComponent(name)}@${encodeURIComponent(version)}`;
}

function npmPurl(name, version) {
  const encodedName = name.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

function externalPackageRef(purl) {
  return {
    referenceCategory: "PACKAGE-MANAGER",
    referenceType: "purl",
    referenceLocator: purl,
  };
}

function parseSpdxLicenseExpression(value) {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;

  const tokens = [];
  const tokenPattern = /\s*(AND|OR|WITH|\(|\)|[A-Za-z0-9.+:-]+)\s*/gy;
  let offset = 0;
  while (offset < value.length) {
    tokenPattern.lastIndex = offset;
    const match = tokenPattern.exec(value);
    if (!match) return undefined;
    tokens.push(match[1]);
    offset = tokenPattern.lastIndex;
  }

  let cursor = 0;
  const isIdentifier = (token) =>
    typeof token === "string" && !["AND", "OR", "WITH", "(", ")"].includes(token);
  function parsePrimary() {
    if (tokens[cursor] === "(") {
      cursor += 1;
      if (!parseOrExpression() || tokens[cursor] !== ")") return false;
      cursor += 1;
      return true;
    }
    if (!isIdentifier(tokens[cursor])) return false;
    cursor += 1;
    if (tokens[cursor] === "WITH") {
      cursor += 1;
      if (!isIdentifier(tokens[cursor])) return false;
      cursor += 1;
    }
    return true;
  }
  function parseAndExpression() {
    if (!parsePrimary()) return false;
    while (tokens[cursor] === "AND") {
      cursor += 1;
      if (!parsePrimary()) return false;
    }
    return true;
  }
  function parseOrExpression() {
    if (!parseAndExpression()) return false;
    while (tokens[cursor] === "OR") {
      cursor += 1;
      if (!parseAndExpression()) return false;
    }
    return true;
  }

  return parseOrExpression() && cursor === tokens.length ? value.trim() : undefined;
}

function npmPackageName(lockPath, packageInfo) {
  if (typeof packageInfo.name === "string" && packageInfo.name.length > 0) {
    return packageInfo.name;
  }

  const segments = lockPath.split("/");
  const moduleIndex = segments.lastIndexOf("node_modules");
  const nameSegments = segments.slice(moduleIndex + 1);
  if (nameSegments[0]?.startsWith("@")) {
    return nameSegments.slice(0, 2).join("/");
  }
  return nameSegments[0] ?? lockPath;
}

function npmChecksum(integrity) {
  if (typeof integrity !== "string") return undefined;

  for (const token of integrity.split(/\s+/)) {
    const match = token.match(/^(sha512|sha256|sha1)-([A-Za-z0-9+/=]+)$/);
    if (!match) continue;
    return {
      algorithm: match[1].toUpperCase(),
      checksumValue: Buffer.from(match[2], "base64").toString("hex"),
    };
  }

  return undefined;
}

function npmDependencyLocation(importerPath, dependencyName, locations) {
  let current = importerPath;

  while (true) {
    const candidate = current
      ? `${current}/node_modules/${dependencyName}`
      : `node_modules/${dependencyName}`;
    if (locations.has(candidate)) return candidate;

    const nestedIndex = current.lastIndexOf("/node_modules/");
    if (nestedIndex >= 0) {
      current = current.slice(0, nestedIndex);
    } else if (current.startsWith("node_modules/")) {
      current = "";
    } else {
      return undefined;
    }
  }
}

function addRelationship(relationships, from, relationshipType, to) {
  if (!from || !to || from === to) return;
  relationships.set(`${from}:${relationshipType}:${to}`, {
    spdxElementId: from,
    relationshipType,
    relatedSpdxElement: to,
  });
}

function validateDocument(document, requireReleaseSidecar) {
  if (document.spdxVersion !== "SPDX-2.3" || document.dataLicense !== "CC0-1.0") {
    throw new Error("Generated document has an unsupported SPDX version or data license");
  }

  const packageIds = document.packages.map((packageInfo) => packageInfo.SPDXID);
  const knownIds = new Set([document.SPDXID, ...packageIds]);
  if (packageIds.length === 0 || new Set(packageIds).size !== packageIds.length) {
    throw new Error("Generated document has missing or duplicate package identifiers");
  }

  for (const packageInfo of document.packages) {
    if (
      !/^SPDXRef-[A-Za-z0-9.-]+$/.test(packageInfo.SPDXID) ||
      !packageInfo.name ||
      !packageInfo.versionInfo ||
      !packageInfo.downloadLocation ||
      !packageInfo.licenseConcluded ||
      !packageInfo.licenseDeclared ||
      !packageInfo.copyrightText
    ) {
      throw new Error(`Generated package record is incomplete: ${packageInfo.SPDXID}`);
    }
  }

  for (const relationship of document.relationships) {
    if (!knownIds.has(relationship.spdxElementId) || !knownIds.has(relationship.relatedSpdxElement)) {
      throw new Error("Generated document contains a relationship to an unknown SPDX identifier");
    }
  }

  if (requireReleaseSidecar) {
    const binaryNames = new Set(document.packages.map((packageInfo) => packageInfo.name));
    if (!binaryNames.has("LiteShell MCP server executable")) {
      throw new Error("Release SBOM is missing the built LiteShell MCP server sidecar");
    }
  }
}

const cargoMetadata = JSON.parse(
  execFileSync(
    "cargo",
    [
      "metadata",
      "--locked",
      "--format-version",
      "1",
      "--filter-platform",
      targetTriple,
    ],
    {
      cwd: repositoryRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    },
  ),
);
const [packageLock, desktopPackage, tauriConfig] = await Promise.all([
  readFile(packageLockPath, "utf8").then(JSON.parse),
  readFile(packageJsonPath, "utf8").then(JSON.parse),
  readFile(tauriConfigPath, "utf8").then(JSON.parse),
]);

if (packageLock.lockfileVersion !== 3) {
  throw new Error(`Unsupported npm lockfile version: ${packageLock.lockfileVersion}`);
}

const projectLicense = parseSpdxLicenseExpression(desktopPackage.license);
if (!projectLicense || packageLock.packages?.[""]?.license !== projectLicense) {
  throw new Error("Missing or inconsistent LiteShell license in npm manifests");
}

const rootPackageId = stableId("Package", `liteshell:${tauriConfig.version}:${targetTriple}`);
const packageRefs = new Map();
const packages = [];
const relationships = new Map();

function registerPackage(packageInfo, spdxId, extra = {}) {
  const licenseExpression = parseSpdxLicenseExpression(packageInfo.license);
  const licenseComment =
    typeof packageInfo.license === "string" && packageInfo.license.trim().length > 0 && !licenseExpression
      ? `来源元数据中的许可证字符串不是有效 SPDX 表达式，保留原文供人工复核：${packageInfo.license}`
      : undefined;

  packages.push({
    name: packageInfo.name,
    SPDXID: spdxId,
    versionInfo: packageInfo.version ?? "NOASSERTION",
    downloadLocation: packageInfo.downloadLocation ?? "NOASSERTION",
    filesAnalyzed: false,
    licenseConcluded: "NOASSERTION",
    licenseDeclared: licenseExpression ?? "NOASSERTION",
    copyrightText: "NOASSERTION",
    ...(licenseComment ? { licenseComments: licenseComment } : {}),
    ...extra,
  });
  return spdxId;
}

registerPackage(
  {
    name: "LiteShell",
    version: tauriConfig.version,
    license: projectLicense,
  },
  rootPackageId,
  {
    primaryPackagePurpose: "APPLICATION",
    packageComment: "依赖项来自锁定文件，包含构建期依赖。",
  },
);

for (const packageInfo of cargoMetadata.packages) {
  const spdxId = stableId("Cargo", packageInfo.id);
  packageRefs.set(packageInfo.id, spdxId);
  const isWorkspacePackage = cargoMetadata.workspace_members.includes(packageInfo.id);
  if (isWorkspacePackage && packageInfo.license !== projectLicense) {
    throw new Error(`Inconsistent LiteShell license in Cargo package: ${packageInfo.name}`);
  }
  const manifestPath = isWorkspacePackage
    ? path.relative(repositoryRoot, packageInfo.manifest_path).split(path.sep).join("/")
    : undefined;
  const purl = isWorkspacePackage ? undefined : cargoPurl(packageInfo.name, packageInfo.version);

  registerPackage(
    {
      name: packageInfo.name,
      version: packageInfo.version,
      license: packageInfo.license,
      downloadLocation: packageInfo.source?.startsWith("registry+")
        ? `https://crates.io/api/v1/crates/${encodeURIComponent(packageInfo.name)}/${encodeURIComponent(packageInfo.version)}/download`
        : undefined,
    },
    spdxId,
    {
      ...(manifestPath ? { packageFileName: manifestPath } : {}),
      sourceInfo: isWorkspacePackage
        ? "本地 workspace 包"
        : `由 Cargo.lock 针对 ${targetTriple} 解析`,
      primaryPackagePurpose: isWorkspacePackage ? "LIBRARY" : undefined,
      ...(purl ? { externalRefs: [externalPackageRef(purl)] } : {}),
    },
  );
}

for (const node of cargoMetadata.resolve?.nodes ?? []) {
  const from = packageRefs.get(node.id);
  for (const dependency of node.deps ?? []) {
    addRelationship(relationships, from, "DEPENDS_ON", packageRefs.get(dependency.pkg));
  }
}

const npmLocations = new Map();
for (const [lockPath, packageInfo] of Object.entries(packageLock.packages ?? {})) {
  if (lockPath === "" || packageInfo.link || !packageInfo.version) continue;
  npmLocations.set(lockPath, packageInfo);
}

const npmRefs = new Map();
for (const [lockPath, packageInfo] of npmLocations) {
  const name = npmPackageName(lockPath, packageInfo);
  const spdxId = stableId("Npm", `${lockPath}:${name}@${packageInfo.version}`);
  npmRefs.set(lockPath, spdxId);
  const checksum = npmChecksum(packageInfo.integrity);
  const resolved = typeof packageInfo.resolved === "string" ? packageInfo.resolved : undefined;

  registerPackage(
    {
      name,
      version: packageInfo.version,
      license: packageInfo.license,
      downloadLocation: resolved,
    },
    spdxId,
    {
      sourceInfo: "由 apps/desktop/package-lock.json 锁定",
      ...(checksum ? { checksums: [checksum] } : {}),
      externalRefs: [externalPackageRef(npmPurl(name, packageInfo.version))],
    },
  );
}

const npmRootId = stableId("NpmRoot", `${desktopPackage.name}@${desktopPackage.version}`);
registerPackage(
  { name: desktopPackage.name, version: desktopPackage.version, license: desktopPackage.license },
  npmRootId,
  {
    packageFileName: "apps/desktop/package.json",
    primaryPackagePurpose: "APPLICATION",
    packageComment: "前端应用依赖由 apps/desktop/package-lock.json 锁定",
  },
);
addRelationship(relationships, rootPackageId, "DEPENDS_ON", npmRootId);

for (const [importerPath, packageInfo] of [["", packageLock.packages?.[""] ?? {}], ...npmLocations]) {
  const importerId = importerPath ? npmRefs.get(importerPath) : npmRootId;
  const dependencyGroups = [
    packageInfo.dependencies,
    packageInfo.optionalDependencies,
    packageInfo.devDependencies,
    packageInfo.peerDependencies,
  ];

  for (const dependencyGroup of dependencyGroups) {
    for (const dependencyName of Object.keys(dependencyGroup ?? {})) {
      const dependencyPath = npmDependencyLocation(importerPath, dependencyName, npmLocations);
      addRelationship(relationships, importerId, "DEPENDS_ON", npmRefs.get(dependencyPath));
    }
  }
}

const workspacePackagesByManifest = new Map(
  cargoMetadata.packages.map((packageInfo) => [
    path.relative(repositoryRoot, packageInfo.manifest_path).split(path.sep).join("/"),
    packageInfo,
  ]),
);
for (const manifest of ["apps/desktop/src-tauri/Cargo.toml", "apps/mcp-server/Cargo.toml"]) {
  const packageInfo = workspacePackagesByManifest.get(manifest);
  if (packageInfo) addRelationship(relationships, rootPackageId, "DEPENDS_ON", packageRefs.get(packageInfo.id));
}

if (includeReleaseSidecar) {
  const buildArtifacts = [
    {
      name: "LiteShell MCP server executable",
      filePath: path.join(
        repositoryRoot,
        "apps",
        "desktop",
        "src-tauri",
        "binaries",
        `termarc-mcp-server-${targetTriple}.exe`,
      ),
      packageFileName: "termarc-mcp-server.exe",
    },
  ];

  for (const artifact of buildArtifacts) {
    let bytes;
    try {
      bytes = await readFile(artifact.filePath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new Error(`Release SBOM requires a built artifact: ${artifact.packageFileName}`);
      }
      throw error;
    }

    const spdxId = stableId("Binary", `${artifact.name}:${tauriConfig.version}:${targetTriple}`);
    registerPackage(
      {
        name: artifact.name,
        version: tauriConfig.version,
        license: projectLicense,
      },
      spdxId,
      {
        packageFileName: artifact.packageFileName,
        primaryPackagePurpose: "APPLICATION",
        checksums: [{ algorithm: "SHA256", checksumValue: createHash("sha256").update(bytes).digest("hex") }],
        packageComment: "SHA-256 校验值对应本次 Windows x64 打包输入",
      },
    );
    addRelationship(relationships, rootPackageId, "DEPENDS_ON", spdxId);
  }
}

const document = {
  spdxVersion: "SPDX-2.3",
  dataLicense: "CC0-1.0",
  SPDXID: "SPDXRef-DOCUMENT",
  name: `LiteShell ${tauriConfig.version} Windows x64 build dependency SBOM`,
  documentNamespace: `https://spdx.org/spdxdocs/liteshell-${randomUUID()}`,
  creationInfo: {
    created: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    creators: ["Tool: LiteShell SBOM generator"],
    comment:
      "依赖清单由 Cargo 与 npm 锁定文件生成，覆盖 Windows x64 Cargo 解析结果及 npm 全部锁定包（含开发依赖）；不代表每个开发依赖都被打入最终二进制。",
  },
  documentDescribes: [rootPackageId],
  packages,
  relationships: [...relationships.values()],
};

validateDocument(document, includeReleaseSidecar);

const outputDirectory = path.join(repositoryRoot, "target", "release", "sbom");
const versionedOutputPath = path.join(
  outputDirectory,
  `LiteShell_${tauriConfig.version}_windows-x64.spdx.json`,
);
const bundleResourcePath = path.join(outputDirectory, "LiteShell.spdx.json");
await mkdir(outputDirectory, { recursive: true });
const serializedDocument = `${JSON.stringify(document, null, 2)}\n`;
await Promise.all([
  writeFile(versionedOutputPath, serializedDocument, "utf8"),
  writeFile(bundleResourcePath, serializedDocument, "utf8"),
]);

process.stdout.write(
  `Generated SPDX 2.3 SBOM with ${packages.length} packages and ${relationships.size} dependency relationships` +
    `${includeReleaseSidecar ? " (including the MCP sidecar checksum)" : ""}:\n` +
    `  ${path.relative(repositoryRoot, versionedOutputPath)}\n` +
    `  ${path.relative(repositoryRoot, bundleResourcePath)}\n`,
);
