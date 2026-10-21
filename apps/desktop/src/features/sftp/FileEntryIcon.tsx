import {
  File,
  FileArchive,
  FileAudio,
  FileCode2,
  FileCog,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  Link2,
  Package,
  type LucideIcon,
} from "lucide-react";

type EntryKind = "directory" | "file" | "symlink" | "other";
type IconTone = "archive" | "code" | "config" | "document" | "folder" | "generic" | "image" | "link" | "media" | "package" | "spreadsheet";

const archiveExtensions = new Set(["7z", "bz", "bz2", "gz", "rar", "tar", "tbz", "tbz2", "tgz", "xz", "zip", "zst"]);
const codeExtensions = new Set(["asm", "bash", "c", "cc", "clj", "cpp", "cs", "css", "go", "h", "hpp", "html", "java", "js", "jsx", "kt", "lua", "mjs", "php", "ps1", "py", "rb", "rs", "sh", "sql", "ts", "tsx", "vue", "xml", "zsh"]);
const configExtensions = new Set(["cfg", "conf", "env", "ini", "json", "properties", "service", "toml", "yaml", "yml"]);
const documentExtensions = new Set(["doc", "docx", "md", "odt", "pdf", "rtf", "tex", "txt"]);
const imageExtensions = new Set(["avif", "bmp", "gif", "ico", "jpeg", "jpg", "png", "svg", "tif", "tiff", "webp"]);
const audioExtensions = new Set(["aac", "flac", "m4a", "mp3", "ogg", "opus", "wav"]);
const videoExtensions = new Set(["avi", "m4v", "mkv", "mov", "mp4", "mpeg", "mpg", "webm"]);
const packageExtensions = new Set(["appimage", "deb", "dmg", "exe", "msi", "pkg", "rpm"]);
const spreadsheetExtensions = new Set(["csv", "ods", "xls", "xlsx"]);
const configFileNames = new Set([".bash_profile", ".bashrc", ".editorconfig", ".gitignore", ".profile", ".zshrc", "authorized_keys", "dockerfile", "known_hosts", "makefile", "ssh_config", "sshd_config"]);
const logFileNames = new Set([".bash_history"]);

function iconForFile(name: string): { icon: LucideIcon; tone: IconTone } {
  const normalizedName = name.toLowerCase();
  const extension = normalizedName.split(".").pop() ?? "";

  if (archiveExtensions.has(extension)) return { icon: FileArchive, tone: "archive" };
  if (imageExtensions.has(extension)) return { icon: FileImage, tone: "image" };
  if (audioExtensions.has(extension)) return { icon: FileAudio, tone: "media" };
  if (videoExtensions.has(extension)) return { icon: FileVideo, tone: "media" };
  if (spreadsheetExtensions.has(extension)) return { icon: FileSpreadsheet, tone: "spreadsheet" };
  if (documentExtensions.has(extension) || logFileNames.has(normalizedName)) return { icon: FileText, tone: "document" };
  if (packageExtensions.has(extension)) return { icon: Package, tone: "package" };
  if (configExtensions.has(extension) || normalizedName.startsWith(".env.") || configFileNames.has(normalizedName)) return { icon: FileCog, tone: "config" };
  if (codeExtensions.has(extension)) return { icon: FileCode2, tone: "code" };
  return { icon: File, tone: "generic" };
}

export function FileEntryIcon({ name, kind }: { name: string; kind: EntryKind }) {
  const entryIcon = kind === "directory"
    ? { icon: Folder, tone: "folder" as const }
    : kind === "symlink"
      ? { icon: Link2, tone: "link" as const }
      : kind === "file"
        ? iconForFile(name)
        : { icon: File, tone: "generic" as const };
  const Icon = entryIcon.icon;

  return <Icon className={`file-entry-icon file-entry-icon--${entryIcon.tone}`} size={16} strokeWidth={1.8} aria-hidden="true" />;
}
