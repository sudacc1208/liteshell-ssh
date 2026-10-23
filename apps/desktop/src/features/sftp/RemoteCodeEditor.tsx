import type { Extension } from "@codemirror/state";
import { HighlightStyle, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import CodeMirror from "@uiw/react-codemirror";
import { EditorView } from "@codemirror/view";
import { useEffect, useMemo, useState } from "react";
import { useLocaleText } from "../../lib/localization";

type Props = {
  fileName: string;
  value: string;
  readOnly: boolean;
  onChange: (value: string) => void;
};

const remoteTextEditorHighlighting = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword], color: "var(--syntax-keyword)", fontWeight: "600" },
  { tag: tags.string, color: "var(--syntax-string)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--syntax-number)" },
  { tag: tags.comment, color: "var(--syntax-comment)", fontStyle: "italic" },
  { tag: tags.function(tags.variableName), color: "var(--syntax-function)" },
  { tag: tags.typeName, color: "var(--syntax-type)" },
  { tag: tags.propertyName, color: "var(--syntax-property)" },
  { tag: [tags.operator, tags.punctuation], color: "var(--syntax-punctuation)" },
]));

const remoteTextEditorTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--app-surface)", color: "var(--app-text-primary)", fontSize: "14px" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--mono)", lineHeight: "1.55" },
  ".cm-gutters": { borderRight: "1px solid var(--line)", backgroundColor: "var(--app-editor-gutter)", color: "var(--app-editor-gutter-text)" },
  ".cm-activeLine": { backgroundColor: "var(--app-editor-active-line)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--app-editor-active-gutter)", color: "var(--app-editor-active-gutter-text)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--blue)" },
  ".cm-selectionBackground": { backgroundColor: "var(--app-editor-selection) !important" },
  "&.cm-focused": { outline: "none" },
});

async function languageForFile(fileName: string): Promise<Extension[]> {
  const normalizedName = fileName.toLowerCase();
  if (normalizedName.startsWith(".env.")) {
    const { properties } = await import("@codemirror/legacy-modes/mode/properties");
    return [StreamLanguage.define(properties)];
  }
  if ([".bashrc", ".zshrc", ".profile"].includes(normalizedName)) {
    const { shell } = await import("@codemirror/legacy-modes/mode/shell");
    return [StreamLanguage.define(shell)];
  }
  if (normalizedName === "dockerfile" || normalizedName.endsWith(".dockerfile")) {
    const { dockerFile } = await import("@codemirror/legacy-modes/mode/dockerfile");
    return [StreamLanguage.define(dockerFile)];
  }
  if (normalizedName === "nginx.conf" || normalizedName.endsWith(".nginx")) {
    const { nginx } = await import("@codemirror/legacy-modes/mode/nginx");
    return [StreamLanguage.define(nginx)];
  }

  const extension = normalizedName.split(".").pop() ?? "";
  switch (extension) {
    case "json": {
      const { json } = await import("@codemirror/lang-json");
      return [json()];
    }
    case "yaml":
    case "yml": {
      const { yaml } = await import("@codemirror/lang-yaml");
      return [yaml()];
    }
    case "toml": {
      const { toml } = await import("@codemirror/legacy-modes/mode/toml");
      return [StreamLanguage.define(toml)];
    }
    case "env":
    case "ini":
    case "properties": {
      const { properties } = await import("@codemirror/legacy-modes/mode/properties");
      return [StreamLanguage.define(properties)];
    }
    case "sh":
    case "bash":
    case "zsh": {
      const { shell } = await import("@codemirror/legacy-modes/mode/shell");
      return [StreamLanguage.define(shell)];
    }
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
    case "ts":
    case "tsx": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return [javascript({
        jsx: extension === "jsx" || extension === "tsx",
        typescript: extension === "ts" || extension === "tsx",
      })];
    }
    case "py": {
      const { python } = await import("@codemirror/lang-python");
      return [python()];
    }
    case "css": {
      const { css } = await import("@codemirror/legacy-modes/mode/css");
      return [StreamLanguage.define(css)];
    }
    case "sql": {
      const { standardSQL } = await import("@codemirror/legacy-modes/mode/sql");
      return [StreamLanguage.define(standardSQL)];
    }
    case "html":
    case "xml":
    case "svg": {
      const { xml } = await import("@codemirror/legacy-modes/mode/xml");
      return [StreamLanguage.define(xml)];
    }
    case "rs": {
      const { rust } = await import("@codemirror/legacy-modes/mode/rust");
      return [StreamLanguage.define(rust)];
    }
    case "go": {
      const { go } = await import("@codemirror/legacy-modes/mode/go");
      return [StreamLanguage.define(go)];
    }
    default:
      return [];
  }
}

export default function RemoteCodeEditor({ fileName, value, readOnly, onChange }: Props) {
  const t = useLocaleText();
  const [loadedLanguage, setLoadedLanguage] = useState<{ fileName: string; extensions: Extension[] } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void languageForFile(fileName)
      .then((extensions) => {
        if (!cancelled) setLoadedLanguage({ fileName, extensions });
      })
      .catch(() => {
        if (!cancelled) setLoadedLanguage({ fileName, extensions: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [fileName]);

  const extensions = useMemo(() => {
    const languageExtensions = loadedLanguage?.fileName === fileName ? loadedLanguage.extensions : [];
    return [...languageExtensions, remoteTextEditorHighlighting];
  }, [fileName, loadedLanguage]);

  return (
    <CodeMirror
      className="remote-text-editor-code-editor"
      aria-label={t("文件内容")}
      value={value}
      extensions={extensions}
      theme={remoteTextEditorTheme}
      readOnly={readOnly}
      editable={!readOnly}
      onChange={onChange}
    />
  );
}
