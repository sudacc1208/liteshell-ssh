// SQLite datetime('now') 按 UTC 保存，不带时区标记
export function normalizeSqliteTime(value: string) {
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return value;
  return value.replace(" ", "T") + "Z";
}
