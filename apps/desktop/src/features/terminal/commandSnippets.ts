export type CommandSnippet = { id: string; name: string; command: string };
export type CommandSnippetDraft = { name: string; command: string };

export const maximumSnippetCount = 100;
export const maximumCommandLength = 4096;

/** 校验单条快捷命令草稿 */
export function validateCommandSnippetDraft(draft: CommandSnippetDraft, t: (text: string) => string): string {
  if (draft.name.trim().length === 0) return t("请填写快捷命令名称");
  if (/[\r\n]/.test(draft.command)) return t("每条快捷命令只能保存一行命令");
  return validateCommandLine(draft.command, t);
}

/** 校验直接送入终端的单行文本，保留原有空格 */
export function validateCommandLine(command: string, t: (text: string) => string): string {
  if (command.trim().length === 0) return t("请填写命令内容");
  if (command.length > maximumCommandLength) return t("命令长度不能超过 4096 字符");
  if (/[\r\n\u2028\u2029]/.test(command)) return t("一次只能发送一行命令");
  if (/\p{Cc}/u.test(command)) return t("命令不能包含控制字符");
  return "";
}
