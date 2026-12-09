import type { Command } from "commander";
import {
  GLMProvider,
  MiniMaxProvider,
  defaultModel,
  loadProviderConfig,
  type Provider,
} from "@video/llm";
import {
  TranslateArticleError,
  canonicalLanguage,
  captionsSourceFor,
  translateArticle,
  type TranslateProgress,
} from "@video/draft";
import { resolveProjectDir } from "./project-path.js";
import { MARK_OK, brandBannerLine } from "./ui.js";
import { findRepoRoot } from "./learn-command.js";
import { recordProgress } from "./backlog-store.js";
import { syncBacklogQuietly } from "./backlog-cloud.js";
import { formatRunId, writeRun } from "@video/workflow";
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface TranslateOptions {
  project: string;
  lang: string;
  cwd?: string;
  model?: "glm" | "minimax";
  voice?: string;
  force?: boolean;
}

const SUPPORTED_LANGS = new Set(["zh-CN", "en-US"]);

/** Voice default per target language — mirrors draft's pickVoice(). */
function defaultVoice(lang: string): string {
  if (lang === "en-US") return "en-US-ChristopherNeural";
  return "zh-CN-YunjianNeural";
}

function providerInstance(name: string): Provider {
  if (name === "minimax") return new MiniMaxProvider();
  return new GLMProvider();
}

/** The commit the work started from — "unknown" outside a checkout. */
function safeGitHead(cwd: string): string {
  try {
    return execSync("git rev-parse HEAD", { cwd, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

/** What each model call was for, in the operator's words. */
const STAGE_LABEL: Record<TranslateProgress["stage"], string> = {
  translate: "translate article",
  condense: "shorten over-budget narration",
  "rewrite-narration": "rewrite narration",
  "rewrite-prose": "rewrite prose",
};

export async function runTranslate(opts: TranslateOptions): Promise<number> {
  if (!SUPPORTED_LANGS.has(opts.lang)) {
    console.error(
      `unsupported language "${opts.lang}" — supported: ${[...SUPPORTED_LANGS].join(", ")}`,
    );
    return 1;
  }
  const resolved = resolveProjectDir(opts.project, opts.cwd);
  if (!resolved.ok) {
    console.error(resolved.message);
    return 1;
  }
  const projectRoot = resolved.root;
  const canonicalMd = readFileSync(
    path.join(projectRoot, "article.md"),
    "utf8",
  );
  const sourceLang = canonicalLanguage(canonicalMd);
  if (sourceLang === opts.lang) {
    console.error(
      `project is already ${sourceLang} — pick a different target language`,
    );
    return 1;
  }

  console.log(brandBannerLine());
  console.log(
    `▷ ${path.basename(projectRoot)}  ·  translate ${sourceLang} → ${opts.lang}`,
  );
  console.log("");

  // The role's routing (config/llm.yaml roles.translate): the primary
  // provider, and the configured backup that takes over when the
  // primary's quota is exhausted (GLM's weekly/monthly cap did that on
  // 2026-12-09 and killed the whole translation).
  const roleCfg = loadProviderConfig()["translate"];
  const chosenName = opts.model ?? roleCfg.primary;
  const provider = providerInstance(chosenName);
  const fallbackName =
    chosenName === roleCfg.primary
      ? roleCfg.fallback
      : chosenName === roleCfg.fallback
        ? roleCfg.primary
        : undefined;
  const fallback = fallbackName ? providerInstance(fallbackName) : undefined;
  const startedAt = Date.now();
  // A translation can take minutes; before this it printed nothing at
  // all until the end, so a slow call looked exactly like a hung
  // process. Each model call now announces itself and reports what it
  // cost — the reasoning tokens in particular, because a provider that
  // ignores `thinking: "disabled"` shows up here first.
  const onProgress = (event: TranslateProgress): void => {
    if (event.phase === "start") {
      console.log(`  ▷ [${event.call}] ${STAGE_LABEL[event.stage]} …`);
      return;
    }
    const secs = ((event.elapsedMs ?? 0) / 1000).toFixed(1);
    const reasoning = event.reasoningTokens ?? 0;
    console.log(
      `  ${MARK_OK} [${event.call}] ${STAGE_LABEL[event.stage]} — ${secs}s` +
        `  in=${event.usage?.input ?? 0} out=${event.usage?.output ?? 0}` +
        (reasoning > 0 ? ` reasoning=${reasoning}` : ""),
    );
  };

  try {
    const result = await translateArticle({
      projectRoot,
      targetLang: opts.lang,
      provider,
      ...(fallback !== undefined ? { fallback } : {}),
      voice: opts.voice ?? defaultVoice(opts.lang),
      ...(opts.force !== undefined ? { force: opts.force } : {}),
      onProgress,
    });
    console.log(`  ${MARK_OK} translated article → ${result.articlePath}`);
    for (const w of result.warnings) console.log(`  ! ${w}`);
    console.log(
      `  calls=${result.calls} tokens in=${result.usage.input} out=${result.usage.output}` +
        ` reasoning=${result.reasoningTokens}`,
    );
    // The run record — translate used to write none, so a slow or failed
    // translation left no trace of what it cost. It lives in the l10n
    // workdir, so its file lists are relative to THAT root.
    await writeRun(result.l10nRoot, {
      run_id: formatRunId("translate"),
      stage: "translate",
      status: "succeeded" as const,
      actor: "tool" as const,
      tool: provider.name,
      input_commit: safeGitHead(projectRoot),
      input_files: ["article.md"],
      output_files: ["article.md", "storyboard/storyboard.yaml"],
      created_at: new Date().toISOString(),
      duration_ms: Date.now() - startedAt,
      provider: provider.name,
      model: defaultModel("chat", provider.name),
      tokens: result.usage,
      telemetry: {
        requests: result.calls,
        streams: 0,
        headers_timeout_retries: 0,
        reasoning_tokens: result.reasoningTokens,
      },
    });
    const captions = captionsSourceFor(opts.lang);
    const rel = path.relative(process.cwd(), result.l10nRoot);
    console.log(
      `\nnext: video approve storyboard --cwd ${rel}` +
        ` && video make ${opts.project} --lang ${opts.lang}` +
        (captions ? "  (captions_source: caption auto-set)" : ""),
    );
    // The store is the source of truth for `backlog status` — record the
    // translation and push it to Cloudflare (best-effort: an entry made
    // outside the backlog has nothing to stamp).
    const repoRoot = findRepoRoot(opts.cwd ?? process.cwd());
    if (
      recordProgress(repoRoot, path.basename(projectRoot), [
        `translate-${opts.lang === "zh-CN" ? "zh" : "en"}`,
      ])
    ) {
      syncBacklogQuietly(repoRoot);
    }
    return 0;
  } catch (err) {
    if (err instanceof TranslateArticleError) {
      console.error(`translate failed: ${err.message}`);
      for (const v of err.violations) console.error(`  - ${v}`);
      return 1;
    }
    console.error(`translate failed: ${(err as Error).message}`);
    return 1;
  }
}

export function registerTranslate(program: Command): void {
  program
    .command("translate")
    .description(
      "translate a project's article into a language workdir (l10n/<lang>/) that shares the canonical image set — same pictures, new narration language",
    )
    .argument(
      "<project>",
      "project: topic, folder name, path, or unique prefix",
    )
    .argument("<lang>", "target language: zh-CN | en-US")
    .option("--cwd <dir>", "base directory for the project")
    .option(
      "--model <provider>",
      "translation model provider: glm (default) | minimax",
    )
    .option(
      "--voice <id>",
      `voice id for the translated audio-config (default: per-language Edge voice)`,
    )
    .option("--force", "overwrite an existing translation")
    .action(async (project: string, lang: string, opts) => {
      process.exitCode = await runTranslate({
        project,
        lang,
        ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
        ...(opts.model !== undefined ? { model: opts.model } : {}),
        ...(opts.voice !== undefined ? { voice: opts.voice } : {}),
        ...(opts.force === true ? { force: true } : {}),
      });
    });
}

/** Used by make --lang: the l10n workdir doubles as a project root. */
export function l10nRootOrThrow(projectRoot: string, lang: string): string {
  const root = path.join(projectRoot, "l10n", lang);
  if (!existsSync(path.join(root, "article.md"))) {
    throw new Error(
      `no translation at ${root} — run \`video translate <project> ${lang}\` first`,
    );
  }
  return root;
}
