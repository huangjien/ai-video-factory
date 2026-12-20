import { storyHtml } from "./story-review.js";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import {
  parseArticle,
  splitFrontmatterParts,
  findScenesHeading,
  findYamlFence,
} from "@video/draft";
import { MiniMaxProvider, stripReasoning } from "@video/llm";
import {
  hybridImagePolicy,
  planSceneImageProviders,
  planStory,
  readSceneRoutes,
  resolveImageProvider,
} from "@video/make";
import { loadPrompt } from "@video/prompts";

// The story-plan prompt is part of the prompt registry: it is loaded at
// import time so the registry's coverage check sees it (a prompt file
// that no import-time loader reads is an orphan).
const STORY_PLAN_PROMPT = loadPrompt("story-plan");
import { sha256Hex } from "@video/shared";
import { parse, stringify } from "yaml";
import { resolveProjectDir } from "./project-path.js";
import {
  enforceProductionGates,
  productionProjectContext,
} from "./production-gates.js";

function object(x: unknown): Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x))
    throw new Error("Expected a story plan object");
  return x as Record<string, unknown>;
}

/** Whitelist annotations. Neither a model nor a stale proposal may replace narration. */
export function annotateStory(md: string, proposal: unknown): string {
  const a = parseArticle(md);
  const plan = object(proposal);
  const shots = object(plan.shots);
  if (Object.keys(shots).length !== a.scenes.length)
    throw new Error("Story plan must cover every scene exactly once");
  const fm = {
    ...a.frontmatter,
    story: { art: plan.art, roles: plan.roles },
    require_visual_approval: true,
    historical_images: "off",
    video_sources: "off",
  };
  const scenes = a.scenes.map((s) => {
    const t = object(shots[s.id]);
    if (
      !Array.isArray(t.on_screen) ||
      !Array.isArray(t.speakers) ||
      typeof t.visual !== "string" ||
      !t.visual.trim()
    )
      throw new Error("Incomplete story shot " + s.id);
    return {
      ...s,
      component: "ImageBackground",
      on_screen: t.on_screen,
      speakers: t.speakers,
      visual: t.visual,
    };
  });
  const body = splitFrontmatterParts(md)!.body;
  const h = findScenesHeading(body)!;
  const fence = findYamlFence(h.afterHeading)!;
  const output = [
    "---",
    stringify(fm).trimEnd(),
    "---",
    body.slice(0, h.headingIndex) + h.heading + fence.before + "```yaml",
    stringify({ ...object(parse(fence.yaml)), scenes }).trimEnd(),
    "```" + fence.after,
  ].join("\n");
  const updated = parseArticle(output);
  planStory(updated);
  if (updated.scenes.some((s, i) => s.narration !== a.scenes[i]?.narration))
    throw new Error("Narration changed");
  return output;
}

type Options = { cwd?: string; plan?: boolean; apply?: boolean };
export async function runStory(project: string, opts: Options) {
  const resolved = resolveProjectDir(project, opts.cwd);
  if (!resolved.ok) throw new Error(resolved.message);
  const root = resolved.root,
    src = path.join(root, "article.md"),
    review = path.join(root, "review"),
    file = path.join(review, "story-plan.yaml");
  const md = await readFile(src, "utf8"),
    digest = sha256Hex(md);
  const article = parseArticle(md);
  if (opts.plan && opts.apply)
    throw new Error("Choose --plan or --apply separately");
  let draft = md;
  if (opts.plan || opts.apply) {
    if (
      article.frontmatter.language !== "zh-CN" ||
      article.frontmatter.tts_provider !== "minimax"
    )
      throw new Error(
        "Use a zh-CN draft with --tts minimax-system for automatic planning",
      );
    if (opts.plan) {
      if (article.frontmatter.story)
        throw new Error(
          "This article already has a story plan. Run video story without --plan to inspect it.",
        );
      const prior = await readFile(file, "utf8").catch(
        (err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return "";
          throw err;
        },
      );
      if (prior && object(parse(prior)).sourceSha256 === digest) {
        console.log("Using existing story-plan.yaml (no request)");
      } else {
        const gate = enforceProductionGates({
          ...productionProjectContext(root, opts.cwd),
          projectArg: project,
          command: "story",
        });
        if (gate !== null) return gate;
        const voices = [
          "Sincere_Adult",
          "Gentle_Youth",
          "Humorous_Elder",
          "Reliable_Executive",
          "Crisp_Girl",
          "Straightforward_Boy",
        ]
          .map((v) => "Chinese (Mandarin)_" + v)
          .filter((v) => v !== article.frontmatter.voice);
        const result = await new MiniMaxProvider().chat({
          thinking: "disabled",
          temperature: 0.2,
          messages: [
            { role: "system", content: STORY_PLAN_PROMPT },
            {
              role: "user",
              content: JSON.stringify({
                voices,
                setting: article.frontmatter.setting,
                style: article.frontmatter.image_style,
                scenes: article.scenes,
              }),
            },
          ],
        });
        const plan: unknown = JSON.parse(
          stripReasoning(result.content)
            .trim()
            .replace(/^```(?:json)?\s*|\s*```$/g, ""),
        );
        await mkdir(review, { recursive: true });
        if (prior)
          await writeFile(
            file + "." + sha256Hex(prior).slice(0, 12) + ".bak",
            prior,
          );
        await writeFile(file, stringify({ sourceSha256: digest, plan }));
      }
    }
    const proposal = object(parse(await readFile(file, "utf8")));
    if (proposal.sourceSha256 !== digest)
      throw new Error("article.md changed; regenerate the plan");
    draft = annotateStory(md, proposal.plan);
    if (opts.apply) {
      if ((await readFile(src, "utf8")) !== md)
        throw new Error("article.md changed during review");
      await writeFile(src + "." + digest.slice(0, 12) + ".bak", md);
      const tmp = src + "." + process.pid + ".tmp";
      await writeFile(tmp, draft, { flag: "wx" });
      await rename(tmp, src);
    }
  }
  const parsed = parseArticle(draft);
  const shots = planStory(parsed);
  if (!shots)
    throw new Error(
      "No story metadata. Use --plan or add story to the article",
    );
  // Which model draws each shot (the hybrid route splits the film). The
  // review sheet says so BEFORE the spend.
  const provider = resolveImageProvider(
    undefined,
    undefined,
    parsed.frontmatter.image_provider,
  );
  const routes = planSceneImageProviders({
    article: parsed,
    provider,
    policy: hybridImagePolicy(),
    overrides: readSceneRoutes(root),
    style: parsed.frontmatter.image_style,
  });
  const lines = shots.flatMap((s) => s.lines);
  const summary = {
    shots: shots.length,
    segments: lines.length,
    voices: [...new Set(lines.map((l) => l.voice))],
    imageProvider: parsed.frontmatter.image_provider ?? "routing",
    imageProviders: routes.map((r) => r.provider),
    ttsProvider: parsed.frontmatter.tts_provider ?? "routing",
    characters: lines.reduce((n, l) => n + [...l.text].length, 0),
  };
  await mkdir(review, { recursive: true });
  await writeFile(
    path.join(review, "story.html"),
    storyHtml(root, parsed, shots, !!opts.plan, routes),
  );
  await writeFile(
    path.join(review, "story.json"),
    JSON.stringify({ summary, shots }, null, 2),
  );
  console.log(
    JSON.stringify(summary),
    "review/story.html",
    opts.plan
      ? "Review review/story-plan.yaml, then --apply"
      : "review/story.json",
  );
  return 0;
}

export function registerStory(program: Command) {
  program
    .command("story")
    .argument("<project>")
    .description("check illustrated fiction locally or prepare a MiniMax plan")
    .option("--cwd <dir>")
    .option("--plan", "propose scene looks and speaking roles with MiniMax")
    .option("--apply", "apply the reviewed proposal locally")
    .action(async (project: string, opts: Options) => {
      try {
        process.exitCode = await runStory(project, opts);
      } catch (err) {
        console.error("story:", (err as Error).message);
        process.exitCode = 1;
      }
    });
}
