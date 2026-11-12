export type OpenSshConfigHost = {
  alias: string;
  hostname: string;
  port: number;
  username: string;
  usesIdentityFile: boolean;
  proxyJumpAlias: string | null;
  unsupportedProxyJump: boolean;
  proxyCommandUnsupported: boolean;
  requiresManualReview: boolean;
};

export type OpenSshConfigParseResult = {
  hosts: OpenSshConfigHost[];
  skippedCount: number;
  hasInclude: boolean;
  hasMatch: boolean;
  hasProxyCommand: boolean;
};

type Directive = { name: string; value: string };
type HostBlock = { patterns: string[]; directives: Directive[] };
type ParsedOption = { name: string; values: string[] };

const maxConfigLineLength = 8192;
const maxImportedAliasLength = 64;
const supportedOptions = new Set(["hostname", "port", "user", "identityfile", "proxyjump"]);

function tokenizeConfigLine(line: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let quote = "";
  let escaping = false;
  let started = false;

  for (const character of line) {
    if (escaping) {
      word += character;
      escaping = false;
      started = true;
    } else if (character === "\\" && quote !== "'") {
      escaping = true;
      started = true;
    } else if (quote) {
      if (character === quote) quote = "";
      else word += character;
    } else if (character === "'" || character === '"') {
      quote = character;
      started = true;
    } else if (character === "#") {
      break;
    } else if (/\s/.test(character)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += character;
      started = true;
    }
  }

  if (escaping) word += "\\";
  if (quote) return null;
  if (started) words.push(word);
  return words;
}

function splitOption(words: string[]): ParsedOption | null {
  const firstWord = words[0];
  if (!firstWord) return null;
  const equalsIndex = firstWord.indexOf("=");
  const name = (equalsIndex < 0 ? firstWord : firstWord.slice(0, equalsIndex)).toLowerCase();
  const firstValue = equalsIndex < 0 ? "" : firstWord.slice(equalsIndex + 1);
  const values = equalsIndex >= 0
    ? [firstValue, ...words.slice(1)].filter((part) => part !== "")
    : words[1]?.startsWith("=")
      ? [words[1].slice(1), ...words.slice(2)].filter((part) => part !== "")
      : words.slice(1);
  return name ? { name, values } : null;
}

function parseDirective(words: string[]): Directive | null {
  const option = splitOption(words);
  const value = option?.values.join(" ").trim();
  return option && value ? { name: option.name, value } : null;
}

function matchesHostPattern(pattern: string, alias: string): boolean {
  let patternIndex = 0;
  let aliasIndex = 0;
  let lastStarIndex = -1;
  let lastMatchIndex = 0;
  const normalizedPattern = pattern.toLowerCase();
  const normalizedAlias = alias.toLowerCase();

  while (aliasIndex < normalizedAlias.length) {
    const patternCharacter = normalizedPattern[patternIndex];
    if (patternCharacter === "?" || patternCharacter === normalizedAlias[aliasIndex]) {
      patternIndex += 1;
      aliasIndex += 1;
    } else if (patternCharacter === "*") {
      lastStarIndex = patternIndex;
      lastMatchIndex = aliasIndex;
      patternIndex += 1;
    } else if (lastStarIndex >= 0) {
      patternIndex = lastStarIndex + 1;
      lastMatchIndex += 1;
      aliasIndex = lastMatchIndex;
    } else {
      return false;
    }
  }

  while (normalizedPattern[patternIndex] === "*") patternIndex += 1;
  return patternIndex === normalizedPattern.length;
}

function hostBlockMatches(block: HostBlock, alias: string): boolean {
  const positivePatterns = block.patterns.filter((pattern) => !pattern.startsWith("!"));
  if (!positivePatterns.some((pattern) => matchesHostPattern(pattern, alias))) return false;
  return !block.patterns
    .filter((pattern) => pattern.startsWith("!"))
    .some((pattern) => matchesHostPattern(pattern.slice(1), alias));
}

function applyDirective(values: Map<string, string>, directive: Directive): void {
  if (!supportedOptions.has(directive.name)) return;
  if (directive.name === "identityfile") {
    if (directive.value.toLowerCase() !== "none") values.set("identityfile", "true");
    return;
  }
  if (!values.has(directive.name)) values.set(directive.name, directive.value);
}

function hostNameForAlias(value: string | undefined, alias: string): { hostname: string; requiresManualReview: boolean } {
  if (!value) return { hostname: alias, requiresManualReview: false };
  let requiresManualReview = false;
  const hostname = value.replace(/%./g, (token) => {
    if (token === "%%") return "%";
    if (token === "%h" || token === "%n") return alias;
    requiresManualReview = true;
    return token;
  });
  return requiresManualReview
    ? { hostname: alias, requiresManualReview: true }
    : { hostname, requiresManualReview: false };
}

/** 解析 OpenSSH 配置中的显式 Host 别名及连接参数 */
export function parseOpenSshConfig(contents: string): OpenSshConfigParseResult {
  const globalDirectives: Directive[] = [];
  const hostBlocks: HostBlock[] = [];
  let currentBlock: HostBlock | null = null;
  let section: "global" | "host" | "match" = "global";
  let skippedCount = 0;
  let hasInclude = false;
  let hasMatch = false;
  let hasProxyCommand = false;

  for (const line of contents.split(/\r?\n/)) {
    if (line.length > maxConfigLineLength) {
      skippedCount += 1;
      continue;
    }
    const words = tokenizeConfigLine(line.trim());
    if (!words) {
      skippedCount += 1;
      continue;
    }
    if (words.length === 0) continue;

    const option = splitOption(words);
    if (!option) continue;
    const { name } = option;
    if (name === "host") {
      const patterns = option.values.filter((pattern) => pattern.length > 0);
      if (patterns.length === 0) {
        currentBlock = null;
        section = "match";
        skippedCount += 1;
        continue;
      }
      currentBlock = { patterns, directives: [] };
      hostBlocks.push(currentBlock);
      section = "host";
      continue;
    }
    if (name === "match") {
      section = "match";
      currentBlock = null;
      hasMatch = true;
      continue;
    }
    if (name === "include") {
      hasInclude = true;
      continue;
    }
    if (name === "proxycommand") {
      const directive = parseDirective(words);
      if (directive && directive.value.toLowerCase() !== "none") {
        hasProxyCommand = true;
        if (section === "host" && currentBlock) currentBlock.directives.push(directive);
        else if (section === "global") globalDirectives.push(directive);
      }
      continue;
    }
    if (section === "match") continue;

    const directive = parseDirective(words);
    if (!directive) {
      skippedCount += 1;
      continue;
    }
    if (section === "host" && currentBlock) currentBlock.directives.push(directive);
    else globalDirectives.push(directive);
  }

  const aliases = new Map<string, string>();
  for (const block of hostBlocks) {
    for (const pattern of block.patterns) {
      if (pattern.startsWith("!") || pattern.includes("*") || pattern.includes("?") || pattern.length > maxImportedAliasLength) continue;
      const key = pattern.toLowerCase();
      if (!aliases.has(key)) aliases.set(key, pattern);
    }
  }

  const hosts: OpenSshConfigHost[] = [];
  for (const alias of aliases.values()) {
    const values = new Map<string, string>();
    globalDirectives.forEach((directive) => applyDirective(values, directive));
    const matchingBlocks = hostBlocks.filter((block) => hostBlockMatches(block, alias));
    matchingBlocks.forEach((block) => {
      block.directives.forEach((directive) => applyDirective(values, directive));
    });

    const name = hostNameForAlias(values.get("hostname"), alias);
    const portText = values.get("port") ?? "22";
    const port = Number(portText);
    if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535 || !name.hostname.trim()) {
      skippedCount += 1;
      continue;
    }

    const username = values.get("user") ?? "";
    const hasUsernameToken = /%[a-z]/i.test(username);
    const proxyJump = values.get("proxyjump");
    const normalizedProxyJump = proxyJump?.trim();
    const isSingleAlias = Boolean(normalizedProxyJump && normalizedProxyJump.toLowerCase() !== "none" && /^[a-z0-9._-]+$/i.test(normalizedProxyJump));
    const hasUnsupportedProxyJump = Boolean(normalizedProxyJump && normalizedProxyJump.toLowerCase() !== "none" && !isSingleAlias);

    hosts.push({
      alias,
      hostname: name.hostname,
      port,
      username: hasUsernameToken ? "" : username,
      usesIdentityFile: values.has("identityfile"),
      proxyJumpAlias: isSingleAlias ? normalizedProxyJump ?? null : null,
      unsupportedProxyJump: hasUnsupportedProxyJump,
      proxyCommandUnsupported: globalDirectives.some((directive) => directive.name === "proxycommand")
        || matchingBlocks.some((block) => block.directives.some((directive) => directive.name === "proxycommand")),
      requiresManualReview: name.requiresManualReview,
    });
  }

  return { hosts, skippedCount, hasInclude, hasMatch, hasProxyCommand };
}
