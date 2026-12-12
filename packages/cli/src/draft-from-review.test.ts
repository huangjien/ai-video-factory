import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Command } from "commander";
import { expect, it, vi } from "vitest";
import { registerDraft } from "./draft-command.js";
import { closeLlmHttp } from "@video/llm";

const ARTICLE_MD = `---
project: revise-test
language: zh-CN
duration_target_sec: 40
voice: zh-CN-YunjianNeural
---

# 评审回灌测试

> **Hook** (≤20s): 评审发现的钩子。

## 1. 第一节

第一节正文,保持不变。增长率为 37%。

## 2. 第二节

第二节正文,增长率为 37%。

## Scenes

\`\`\`yaml
scenes:
  - id: scene_01
    duration: 20
    caption: A
    visual: "flow: 输入输出流程图"
    narration: 第一场景旁白,保持不变。
  - id: scene_02
    duration: 20
    caption: B
    visual: "compare: 左右对比"
    narration: 第二场景旁白,保持不变。
\`\`\`
`;

/** The reviser's answer: only the second scene's narration changes. */
const REVISION_JSON = JSON.stringify({
  title: "评审回灌测试",
  hook: "评审发现的钩子。",
  sections: [
    { heading: "第一节", body: "第一节正文,保持不变。增长率为 37%。" },
    { heading: "第二节", body: "第二节正文,增长率为 37%。" },
  ],
  scenes: [
    {
      id: "scene_01",
      duration: 20,
      caption: "A",
      visual: "flow: 输入输出流程图",
      narration: "第一场景旁白,保持不变。",
    },
    {
      id: "scene_02",
      duration: 20,
      caption: "B",
      visual: "compare: 左右对比",
      narration: "第二场景旁白,已经改过。",
    },
  ],
});

/** A judge answer that scores every indicator 5/5 → 100. */
const SCORE_JSON = JSON.stringify({
  dimension_scores: [..."ABCDEFGH"].map((id) => ({
    id,
    indicators: [1, 2, 3].map((n) => ({ id: id + n, score: 5 })),
  })),
  findings: [],
  risk_flags: [],
  limitations: [],
  summary: {
    strengths: [],
    main_weaknesses: [],
    conclusion: "",
    confidence: 1,
  },
  comment: "ok",
  suggestions: [],
});

const CONTENT_REVIEW = `content:
  accuracy:
    status: ok
    evidence: null
    recommendation: null
  logic:
    status: ok
    evidence: null
    recommendation: null
  unsupported_claims:
    - id: F001
      severity: major
      reference: scene-02
      observation: 第二场景旁白缺少数据来源
      evidence: "第二场景旁白,保持不变。"
      recommendation: 补上来源说明
  contradictions: []
  repetition: []
  overall: warn
`;

const VISUAL_REVIEW = `visual:
  readability:
    status: ok
    evidence: null
    recommendation: null
  density:
    status: ok
    evidence: null
    recommendation: null
  pacing:
    status: ok
    evidence: null
    recommendation: null
  visual_hierarchy:
    status: ok
    evidence: null
    recommendation: null
  caption_length:
    status: ok
    evidence: null
    recommendation: null
  overall: pass
`;

const TECHNICAL_REVIEW = `technical:
  resolution:
    status: ok
    evidence: null
    recommendation: null
  fps:
    status: ok
    evidence: null
    recommendation: null
  audio:
    status: ok
    evidence: null
    recommendation: null
  subtitle:
    status: ok
    evidence: null
    recommendation: null
  missing_assets: []
  render_errors: []
  overall: pass
`;

/** The research agent's answer — a claim that could NOT be verified. */
const RESEARCH_JSON = JSON.stringify({
  markdown: "# 调研结果\n\n未能找到可核实的来源。",
  sources: [],
  claims: [
    {
      id: "c1",
      claim: "第二场景旁白,保持不变。",
      status: "uncertain",
      sources: [],
      note: "未找到可核实的来源，旁白应弱化该表述",
    },
  ],
  meta: {
    web_search_used: false,
    web_search_failed: true,
    provider: "minimax",
    model: "MiniMax-M3",
  },
});

it("draft --from-review applies an existing review without regenerating the article", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "video-draft-from-review-"));
  const root = path.join(cwd, "projects", "demo");
  const bodies: string[] = [];
  let judgeCalls = 0;
  const server: Server = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => {
        body += chunk;
      });
      req.on("end", () => {
        bodies.push(body);
        const content = body.includes("Article Reviser")
          ? REVISION_JSON
          : body.includes("Research Agent")
            ? RESEARCH_JSON
            : judgeCalls++ === 0
              ? SCORE_JSON.replaceAll('"score":5', '"score":3')
              : SCORE_JSON;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            choices: [
              { message: { content }, index: 0, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 400, completion_tokens: 250 },
          }),
        );
      });
    },
  );
  const previousExitCode = process.exitCode;
  try {
    mkdirSync(path.join(root, "review"), { recursive: true });
    mkdirSync(path.join(root, "storyboard"), { recursive: true });
    writeFileSync(path.join(root, "article.md"), ARTICLE_MD);
    writeFileSync(
      path.join(root, "review", "content-review.yaml"),
      CONTENT_REVIEW,
    );
    writeFileSync(
      path.join(root, "review", "visual-review.yaml"),
      VISUAL_REVIEW,
    );
    writeFileSync(
      path.join(root, "review", "technical-review.yaml"),
      TECHNICAL_REVIEW,
    );
    const audio = "voice: zh-CN-YunjianNeural\nbgm: calm\n";
    writeFileSync(path.join(root, "audio-config.yaml"), audio);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    vi.stubEnv("MINIMAX_API_KEY", "test-key");
    vi.stubEnv(
      "MINIMAX_API_HOST",
      "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    );
    const program = new Command();
    program.exitOverride();
    registerDraft(program);
    await program.parseAsync(
      [
        "draft",
        "--from-review",
        "demo",
        "--cwd",
        cwd,
        "--model",
        "minimax",
        "--judge-model",
        "minimax",
        "--judge-samples",
        "1",
        "--no-ask",
        "--no-web",
      ],
      { from: "user" },
    );
    expect(process.exitCode).toBe(0);
    expect(readFileSync(path.join(root, "article.md"), "utf8")).toBe(
      ARTICLE_MD.replace("第二场景旁白,保持不变。", "第二场景旁白,已经改过。"),
    );
    expect(
      readFileSync(path.join(root, "storyboard", "storyboard.yaml"), "utf8"),
    ).toContain("已经改过");
    expect(
      readFileSync(path.join(root, "article-review.yaml"), "utf8"),
    ).toContain("final_overall: 100");
    expect(readFileSync(path.join(root, "audio-config.yaml"), "utf8")).toBe(
      audio,
    );
    expect(bodies.some((body) => body.includes("Article Reviser"))).toBe(true);
    expect(bodies.some((body) => body.includes("Article Drafter"))).toBe(false);
  } finally {
    process.exitCode = previousExitCode;
    vi.unstubAllEnvs();
    await closeLlmHttp();
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(cwd, { recursive: true, force: true });
  }
});
