import type { Command } from "commander";
import { statSync } from "node:fs";
import path from "node:path";
import { writeQaArtifacts } from "@video/qa";
import { resolveProjectDir, resolveProjectRoot } from "./project-path.js";
import { loadOrCompileStoryboard } from "@video/video-renderer";
import { MARK_FAIL, MARK_OK, brandBannerLine, channelHeader } from "./ui.js";
import { forecastLine } from "./completion-forecast-line.js";

export interface QaOptions {
  project?: string | undefined;
  cwd?: string | undefined;
  /** Exit non-zero on error-level findings (default true — this is the
   * gate surface T6.2 wires into the export path). */
  strict?: boolean | undefined;
}

/** Standalone QA run (plan T6.1): rebuild the report for the current
 * preview artifact and print the findings. `--strict` (default) exits 1
 * on error-level findings so CI/pipelines can gate on it. */
export async function runQa(opts: QaOptions): Promise<number> {
  let root: string;
  if (opts.project) {
    const resolved = resolveProjectDir(opts.project, opts.cwd);
    if (!resolved.ok) {
      console.error(resolved.message);
      return 1;
    }
    root = resolved.root;
  } else {
    const resolved = resolveProjectRoot(opts.cwd);
    if (!resolved.ok) {
      console.error(resolved.message);
      return 1;
    }
    root = resolved.root;
  }
  const legacyPreview = path.join(root, "output", "preview.mp4");
  const streamablePreview = path.join(root, "output", "preview-faststart.mp4");
  const rawTime = statSync(legacyPreview, { throwIfNoEntry: false })?.mtimeMs;
  const streamableTime = statSync(streamablePreview, {
    throwIfNoEntry: false,
  })?.mtimeMs;
  const video =
    streamableTime !== undefined && streamableTime >= (rawTime ?? 0)
      ? streamablePreview
      : legacyPreview;
  if (rawTime === undefined && streamableTime === undefined) {
    console.error(
      `qa: no preview at ${video} — run \`video preview\` first (QA reports always analyze a real render)`,
    );
    return 1;
  }

  const { renderPlan } = await loadOrCompileStoryboard(root);
  const report = await writeQaArtifacts(root, renderPlan, video);

  const errors = report.findings.filter(
    (f: { level: string }) => f.level === "error",
  );
  const warns = report.findings.filter(
    (f: { level: string }) => f.level === "warn",
  );

  console.log(brandBannerLine());
  console.log(
    channelHeader(
      path.basename(root),
      report.ok
        ? `qa · ok · ${errors.length} err / ${warns.length} warn`
        : `qa · failed · ${errors.length} err / ${warns.length} warn`,
    ),
  );
  console.log("");
  console.log(`Preview: ${path.basename(video)}`);
  const fps = renderPlan?.project?.fps;
  const forecast = forecastLine(
    typeof fps === "number" && fps > 0 && typeof renderPlan.totalFrames === "number"
      ? renderPlan.totalFrames / fps
      : null,
  );
  if (forecast !== null) console.log(`  ${forecast}`);
  console.log("");
  if (report.findings.length === 0) {
    console.log(`  ${MARK_OK} no findings`);
  } else {
    for (const f of report.findings) {
      const tag = f.level === "error" ? MARK_FAIL : "!";
      console.log(`  ${tag} [${f.level}] ${f.check}: ${f.message}`);
      if (f.fix) console.log(`         fix: ${f.fix}`);
    }
  }
  console.log("");
  console.log(`  details: qa/render-report.json + qa/contact-sheet.png`);

  const strict = opts.strict !== false;
  if (strict && !report.ok) {
    console.error(`qa: error-level findings present (strict mode)`);
    return 1;
  }
  return 0;
}

export function registerQa(program: Command): void {
  program
    .command("qa")
    .description(
      "QA Agent: rebuild the render report for the current preview (plan §28/T6.1); exits 1 on error-level findings",
    )
    .argument(
      "[project]",
      "project name (slug) — optional if exactly one project exists",
    )
    .option("--cwd <dir>", "project root base directory")
    .option("--no-strict", "report findings without failing the command")
    .action(
      async (
        project: string | undefined,
        opts: { cwd?: string; strict?: boolean },
      ) => {
        process.exitCode = await runQa({
          ...(project !== undefined ? { project } : {}),
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          strict: opts.strict !== false,
        });
      },
    );
}
