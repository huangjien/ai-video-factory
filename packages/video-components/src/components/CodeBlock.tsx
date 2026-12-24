import type { FC } from "react";
import { AbsoluteFill } from "remotion";
import { fade } from "../animations.js";
import { darkTechTheme, type Theme } from "../theme.js";

export interface CodeBlockProps {
  theme?: Theme;
  code: string;
  language?: string;
  /** 1-indexed line numbers to highlight (e.g. `[3, 5, 7]`). The
   *  highlight is a soft accent-tinted band over the line. */
  highlightLines?: number[];
  /** Optional file name / path rendered in a "window chrome" bar
   *  above the code (e.g. `agent.ts` or `src/agent.py`). */
  fileName?: string;
  /** Show the left gutter with 1-based line numbers (default true).
   *  Terminal transcripts set false so the chrome reads as a shell. */
  lineNumbers?: boolean;
  /** Layout variant: the default code-editor card, or a larger terminal
   *  window over a computer-desktop backdrop. */
  layout?: "editor" | "terminal";
  startFrame: number;
  durationInFrames: number;
  frame: number;
}

const KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "function",
  "return",
  "if",
  "else",
  "for",
  "while",
  "import",
  "from",
  "export",
  "class",
  "new",
  "await",
  "async",
  "yield",
  "def",
  "in",
  "with",
  "try",
  "except",
  "raise",
  "pass",
  "lambda",
  "public",
  "private",
  "static",
  "void",
  "null",
  "true",
  "false",
  "None",
  "True",
  "False",
  "self",
  "this",
]);

/** Cheap, language-agnostic tokenizer. Splits on whitespace, keeps
 *  punctuation as its own token. A real syntax highlighter would do
 *  better; this is enough to give code blocks some visual texture
 *  without pulling in a heavy dependency. */
function tokenize(line: string): Array<{ text: string; kind: string }> {
  const out: Array<{ text: string; kind: string }> = [];
  // Match identifiers, numbers, operators, whitespace, and other chars
  const re = /(\s+|[A-Za-z_][A-Za-z0-9_]*|\d+|[^\s\w]|\w+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const text = m[0];
    let kind = "id";
    if (/^\s+$/.test(text)) kind = "ws";
    else if (KEYWORDS.has(text)) kind = "kw";
    else if (/^\d+$/.test(text)) kind = "num";
    else if (/^[^\s\w]$/.test(text)) kind = "op";
    out.push({ text, kind });
  }
  return out;
}

const KIND_COLORS: Record<string, string> = {
  kw: "#C586C0", // keyword — soft purple
  num: "#B5CEA8", // number — sage
  op: "#9CDCFE", // operator / punctuation — light blue
  id: "#D4D4D4", // identifier — neutral
  ws: "#1E1E1E", // whitespace — invisible
};

export const CodeBlock: FC<CodeBlockProps> = ({
  theme = darkTechTheme,
  code,
  highlightLines = [],
  fileName,
  lineNumbers = true,
  layout = "editor",
  frame,
}) => {
  const terminal = layout === "terminal";
  const lines = code.split("\n");
  const opacity = fade(frame);
  const lineNumberWidth = 48;
  return (
    <AbsoluteFill
      style={{
        backgroundColor: "transparent",
        justifyContent: "center",
        alignItems: "center",
        opacity,
      }}
    >
      {terminal ? (
        <>
          <div
            style={{
              position: "absolute",
              inset: 0,
              background:
                "linear-gradient(135deg, #07111C 0%, #0D1D2B 50%, #102A33 100%)",
            }}
          />
          <div
            style={{
              position: "absolute",
              inset: 0,
              background:
                "radial-gradient(circle at 18% 28%, rgba(34,255,34,0.12), transparent 36%), radial-gradient(circle at 82% 72%, rgba(56,189,248,0.16), transparent 40%)",
            }}
          />
          <div
            style={{
              position: "absolute",
              inset: 0,
              backgroundImage:
                "linear-gradient(rgba(255,255,255,0.035) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.035) 1px, transparent 1px)",
              backgroundSize: "72px 72px",
            }}
          />
          <div
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              height: 46,
              backgroundColor: "rgba(4,10,16,0.72)",
              borderBottom: "1px solid rgba(255,255,255,0.08)",
              display: "flex",
              alignItems: "center",
              padding: "0 26px",
              gap: 12,
            }}
          >
            <span
              style={{
                width: 12,
                height: 12,
                borderRadius: "50%",
                backgroundColor: "#33FF66",
              }}
            />
            <span
              style={{
                width: 86,
                height: 8,
                borderRadius: 4,
                backgroundColor: "rgba(255,255,255,0.18)",
              }}
            />
            <span style={{ flex: 1 }} />
            <span
              style={{
                width: 54,
                height: 8,
                borderRadius: 4,
                backgroundColor: "rgba(255,255,255,0.16)",
              }}
            />
            <span
              style={{
                width: 22,
                height: 8,
                borderRadius: 4,
                backgroundColor: "rgba(255,255,255,0.12)",
              }}
            />
          </div>
          <div
            style={{
              position: "absolute",
              bottom: 28,
              left: 28,
              display: "flex",
              gap: 12,
              padding: "12px 14px",
              borderRadius: 18,
              backgroundColor: "rgba(5,12,18,0.58)",
              border: "1px solid rgba(255,255,255,0.12)",
              boxShadow: "0 12px 32px rgba(0,0,0,0.35)",
            }}
          >
            {[
              "#4E8CFF",
              "#33C27F",
              "#F4B740",
              "#A855F7",
              "#EC4899",
              "#22D3EE",
            ].map((c, i) => (
              <span
                key={i}
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 10,
                  backgroundColor: c,
                  boxShadow: "0 4px 10px rgba(0,0,0,0.3)",
                }}
              />
            ))}
          </div>
        </>
      ) : null}
      <div
        style={{
          position: "relative",
          zIndex: 1,
          width: terminal ? 1680 : 1480,
          minHeight: terminal ? 320 : undefined,
          backgroundColor: terminal ? "#0C110D" : "#1E1E1E",
          borderRadius: terminal ? 16 : 12,
          border: terminal
            ? `1px solid ${theme.colors.accent}44`
            : `1px solid ${theme.colors.secondary}33`,
          boxShadow: terminal
            ? "0 32px 80px rgba(0,0,0,0.55), 0 6px 18px rgba(0,0,0,0.4)"
            : "0 24px 56px rgba(0,0,0,0.32), 0 4px 12px rgba(0,0,0,0.18)",
          overflow: "hidden",
        }}
      >
        {/* Window chrome — a thin title bar with the file name on the
            left and three small circles on the right (a subtle IDE-style
            decoration). The circles are not interactive; they're a
            nod to the visual convention. */}
        {fileName !== undefined ? (
          <div
            style={{
              padding: terminal ? "14px 24px" : "10px 18px",
              backgroundColor: terminal ? "#151D16" : "#252526",
              borderBottom: terminal
                ? "1px solid rgba(34,255,34,0.16)"
                : "1px solid #333",
              display: "flex",
              alignItems: "center",
              gap: terminal ? 14 : 12,
              color: terminal ? "#8FE39A" : "#9CDCFE",
              fontFamily: theme.typography.code.fontFamily,
              fontSize: terminal ? 18 : 16,
            }}
          >
            <div style={{ display: "flex", gap: 7 }}>
              {["#FF5F57", "#FEBC2E", "#28C840"].map((c) => (
                <span
                  key={c}
                  style={{
                    width: terminal ? 13 : 11,
                    height: terminal ? 13 : 11,
                    borderRadius: "50%",
                    backgroundColor: c,
                  }}
                />
              ))}
            </div>
            <div
              style={{
                marginLeft: 8,
                fontSize: terminal ? 17 : 15,
              }}
            >
              {fileName}
            </div>
          </div>
        ) : null}
        <div
          style={{
            padding: terminal ? "34px 0" : "24px 0",
            fontFamily: theme.typography.code.fontFamily,
            fontSize: terminal ? 34 : 26,
            lineHeight: terminal ? 1.5 : 1.45,
            color: terminal ? "#E6F2E6" : "#D4D4D4",
          }}
        >
          {lines.map((line, i) => {
            const isHighlighted = highlightLines.includes(i + 1);
            return (
              <div
                key={i}
                style={{
                  display: "flex",
                  paddingLeft: terminal ? 28 : 18,
                  paddingRight: terminal ? 28 : 18,
                  backgroundColor: isHighlighted
                    ? `${theme.colors.accent}1A`
                    : "transparent",
                  borderLeft: isHighlighted
                    ? `3px solid ${theme.colors.accent}`
                    : "3px solid transparent",
                }}
              >
                {lineNumbers ? (
                  <span
                    style={{
                      width: lineNumberWidth,
                      color: isHighlighted ? theme.colors.accent : "#6B7280",
                      fontWeight: 600,
                      textAlign: "right",
                      paddingRight: 16,
                      userSelect: "none",
                    }}
                  >
                    {i + 1}
                  </span>
                ) : null}
                <span style={{ flex: 1, whiteSpace: "pre" }}>
                  {tokenize(line).map((tok, j) => (
                    <span
                      key={j}
                      style={{ color: KIND_COLORS[tok.kind] ?? "#D4D4D4" }}
                    >
                      {tok.text}
                    </span>
                  ))}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
};
