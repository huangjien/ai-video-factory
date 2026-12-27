#!/usr/bin/env node
import { installStreamGuard } from "./stream-guard.js";

// Undici http2 teardown noise must not kill long LLM steps mid-run
// (2026-10-24: a 480s GLM draft crashed on a stray h2 stream error
// while the bounded retry could have recovered it).
installStreamGuard();

import { Command } from "commander";
import { buildBanner } from "./minimal-api.js";
import { recordCliProgress } from "./progress-hook.js";
import { VERSION } from "./version.js";

const invocationStartedAt = Date.now();
const invocationArgv = process.argv.slice(2);

export { VERSION };
const program = new Command();

program
  .name("video")
  .description("AI Video Factory — turn a topic into a finished 1080p MP4.")
  .version(VERSION);

/** Banner + README/doc tables are generated from minimal-api.ts + theme.ts
 *  (single source) — run `pnpm run docs:commands` after adding a verb or
 *  theme; never hand-edit the docs' generated sections. */
const shortVersion = VERSION.split(".").slice(0, 2).join(".");
program.addHelpText("before", buildBanner(shortVersion));

// Keep root help in this order. A known command only needs its own
// registration. Other invocations use the full tree for help and suggestions.
const registrations = [
  {
    names: ["new"],
    load: () => import("./new-command.js").then((m) => m.registerNew),
  },
  {
    names: ["draft"],
    load: () => import("./draft-command.js").then((m) => m.registerDraft),
  },
  {
    names: ["story"],
    load: () => import("./story-command.js").then((m) => m.registerStory),
  },
  {
    names: ["make-footage", "make"],
    load: () => import("./make-command.js").then((m) => m.registerMake),
  },
  {
    names: ["voice-cast"],
    load: () =>
      import("./voice-cast-command.js").then((m) => m.registerVoiceCast),
  },
  {
    names: ["review"],
    load: () => import("./review-command.js").then((m) => m.registerReview),
  },
  {
    names: ["youtube"],
    load: () => import("./youtube-command.js").then((m) => m.registerYouTube),
  },
  {
    names: ["bilibili"],
    load: () => import("./bilibili-command.js").then((m) => m.registerBilibili),
  },
  {
    names: ["douyin"],
    load: () => import("./douyin-command.js").then((m) => m.registerDouyin),
  },
  {
    names: ["wechat"],
    load: () => import("./wechat-command.js").then((m) => m.registerWechat),
  },
  {
    names: ["thumbnail"],
    load: () =>
      import("./thumbnail-command.js").then((m) => m.registerThumbnail),
  },
  {
    names: ["shorts"],
    load: () => import("./shorts-command.js").then((m) => m.registerShorts),
  },
  {
    names: ["publish"],
    load: () => import("./publish-command.js").then((m) => m.registerPublish),
  },
  {
    names: ["validate"],
    load: () => import("./validate-command.js").then((m) => m.registerValidate),
  },
  {
    names: ["status"],
    load: () => import("./status-command.js").then((m) => m.registerStatus),
  },
  {
    names: ["character"],
    load: () =>
      import("./character-command.js").then((m) => m.registerCharacter),
  },
  {
    names: ["approve", "reject", "rollback", "resume", "reset"],
    load: () =>
      import("./workflow-commands.js").then((m) => m.registerWorkflow),
  },
  {
    names: ["visuals"],
    load: () => import("./visuals-command.js").then((m) => m.registerVisuals),
  },
  {
    names: ["storyboard-migrate"],
    load: () =>
      import("./storyboard-command.js").then((m) => m.registerStoryboard),
  },
  {
    names: ["preview"],
    load: () => import("./render-command.js").then((m) => m.registerPreview),
  },
  {
    names: ["qa"],
    load: () => import("./qa-command.js").then((m) => m.registerQa),
  },
  {
    names: ["final"],
    load: () => import("./render-command.js").then((m) => m.registerFinal),
  },
  {
    names: ["backlog"],
    load: () => import("./backlog-command.js").then((m) => m.registerBacklog),
  },
  {
    names: ["db"],
    load: () => import("./db-command.js").then((m) => m.registerDb),
  },
  {
    names: ["corpus"],
    load: () => import("./corpus-command.js").then((m) => m.registerCorpus),
  },
  {
    names: ["prices"],
    load: () => import("./prices-command.js").then((m) => m.registerPrices),
  },
  {
    names: ["analytics"],
    load: () =>
      import("./channel-analytics.js").then((m) => m.registerAnalytics),
  },
  {
    names: ["vertical"],
    load: () => import("./vertical-command.js").then((m) => m.registerVertical),
  },
  {
    names: ["prompts"],
    load: () => import("./prompts-command.js").then((m) => m.registerPrompts),
  },
  {
    names: ["translate"],
    load: () =>
      import("./translate-command.js").then((m) => m.registerTranslate),
  },
  {
    names: ["credits"],
    load: () => import("./credits-command.js").then((m) => m.registerCredits),
  },
];
const firstArg = process.argv[2] ?? "";
if (firstArg !== "--version" && firstArg !== "-V") {
  const selected = registrations.find(({ names }) => names.includes(firstArg));
  const needed = selected ? [selected] : registrations;
  const registerCommands = await Promise.all(needed.map(({ load }) => load()));
  for (const register of registerCommands) register(program);
}

// When invoked with no args, print the banner + verb list (Commander
// would otherwise silently exit 0 and the user sees nothing).
if (process.argv.length <= 2) {
  program.help({ error: false });
}

let commandFailed = false;
try {
  await program.parseAsync(process.argv);
} catch (err) {
  commandFailed = true;
  // 2026-12-19 (credits design §3 #4): a quota/balance refusal gets the
  // failing provider's remaining balance appended to the error, once per
  // run. Dynamic import so a plain `video --help` pays nothing for it.
  try {
    const { reportQuotaHint } = await import("./credits-display.js");
    await reportQuotaHint(err);
  } catch {
    /* the hint must never hide the real error */
  }
  throw err;
} finally {
  // Close the shared LLM connection pool (packages/llm/src/http.ts).
  // An idle pooled socket can otherwise hold the event loop open and
  // delay the exit by a second or two.
  const { closeLlmHttp } = await import("@video/llm");
  await closeLlmHttp();
  // Consolidated progress + time ledger in projects/<slug>/state.yaml.
  const exitCode =
    commandFailed
      ? 1
      : typeof process.exitCode === "number"
        ? process.exitCode
        : process.exitCode !== undefined
          ? 1
          : 0;
  await recordCliProgress(
    invocationArgv,
    process.cwd(),
    invocationStartedAt,
    exitCode,
  );
}
