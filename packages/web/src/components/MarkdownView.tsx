import "@pierre/words/styles.css";
import { everforestDark, everforestLight } from "@pierre/highlights/themes";
import { createHighlightsPlugin } from "@pierre/words/highlights";
import { Markdown } from "@pierre/words/react";
import { useMemo } from "react";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/markdown.module.css";

export interface MarkdownViewProps {
  content: string;
  mode?: "static" | "streaming";
  className?: string;
}

/**
 * Isolated Markdown renderer wrapping @pierre/words (WASM incremental parser)
 * with native CJK support and shared @pierre/highlights syntax highlighting.
 */
export function MarkdownView({ content, mode = "static", className }: MarkdownViewProps) {
  const theme = useVaelStore((s) => s.theme);

  const plugins = useMemo(
    () => ({
      code: createHighlightsPlugin({
        theme: theme === "dark" ? everforestDark : everforestLight,
      }),
    }),
    [theme],
  );

  return (
    <div className={className ? `${styles.markdown} ${className}` : styles.markdown}>
      <Markdown mode={mode} cjk={true} plugins={plugins}>
        {content}
      </Markdown>
    </div>
  );
}
