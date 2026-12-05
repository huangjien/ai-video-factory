import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { resolveProjectDir } from "./project-path.js";
import {
  loadEditPlan,
  number,
  object,
  projectFile,
  readFinding,
  reviseCut,
  type EditPlan,
} from "./edit-plan.js";
import {
  detectScenes,
  extractFrame,
  parseSrt,
  renderEdit,
} from "./edit-render.js";
import { geminiKey, transcribe, watchCut } from "./edit-review.js";

interface Options {
  cwd?: string;
  plan: string;
  review: string;
  maxRevisions: string;
  feedback?: string;
  final?: string;
  indexOnly?: boolean;
  find?: string;
  whisperModel?: string;
  language: string;
}
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
async function optionalText(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}
async function fingerprint(root: string, plan: EditPlan) {
  const files = new Set(
    plan.cuts.flatMap((cut) =>
      cut.takes.flatMap((take) =>
        take.subtitles ? [take.file, take.subtitles] : [take.file],
      ),
    ),
  );
  for (const cut of plan.cuts) if (cut.broll) files.add(cut.broll.file);
  if (plan.music) files.add(plan.music.file);
  if (plan.soundtrack) {
    files.add(plan.soundtrack.file);
    if (plan.soundtrack.subtitles) files.add(plan.soundtrack.subtitles);
  }
  const hashes: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const relative of [...files].sort()) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(
      await projectFile(root, relative),
    ))
      hash.update(chunk);
    hashes[relative] = hash.digest("hex");
  }
  return hashes;
}

async function runEdit(project: string, options: Options): Promise<number> {
  const resolved = resolveProjectDir(project, options.cwd);
  if (!resolved.ok) throw new Error(resolved.message);
  const root = await realpath(resolved.root);
  const runs = path.join(root, "edit", "runs");
  if (options.final) {
    const requested = await projectFile(
      root,
      path.join(options.final, "edl.json"),
    );
    const relative = path.relative(root, requested);
    if (!/^edit\/runs\/run-[^/]+\/r\d+\/edl\.json$/.test(relative))
      throw new Error(
        "--final expects a revision folder from this project's edit/runs directory",
      );
    const plan = await loadEditPlan(root, relative);
    if (plan.previewOnly?.length)
      throw new Error(
        `animatic only; approved motion is missing for ${plan.previewOnly.join(", ")}`,
      );
    const dir = path.dirname(requested);
    const review = object(
      JSON.parse(await readFile(path.join(dir, "review.json"), "utf8")),
    );
    if (review.renderStatus !== "pass")
      throw new Error("only a technically passing preview can be exported");
    if (
      Array.isArray(review.findings) &&
      review.findings.some(
        (finding) => object(finding).status === "needs_source",
      )
    )
      throw new Error(
        "this revision has a shot that needs replacement footage",
      );
    if (
      JSON.stringify(review.sources) !==
      JSON.stringify(await fingerprint(root, plan))
    )
      throw new Error("source media changed since review; rerun the edit");
    if (
      review.edlHash !==
      createHash("sha256")
        .update(await readFile(requested))
        .digest("hex")
    )
      throw new Error("EDL changed since review; rerun the edit");
    const exported = await renderEdit(
      root,
      plan,
      await mkdtemp(path.join(dir, "export-")),
      true,
    );
    if (exported.black.length)
      throw new Error("final export contains black segments");
    console.log(`Final: ${exported.output}`);
    return 0;
  }
  if (options.review !== "local" && options.review !== "gemini")
    throw new Error("--review must be local or gemini");
  const limit = number(Number(options.maxRevisions), 0, 5);
  if (!Number.isInteger(limit))
    throw new Error("--max-revisions must be an integer");
  const plan = await loadEditPlan(root, options.plan);
  if (plan.previewOnly?.length)
    console.log(
      `Animatic: approved motion is missing for ${plan.previewOnly.join(", ")}`,
    );
  const feedback = options.feedback
    ? object(
        JSON.parse(
          await readFile(await projectFile(root, options.feedback), "utf8"),
        ),
      )
    : {};
  for (const id of Object.keys(feedback))
    if (!plan.cuts.some((cut) => cut.id === id))
      throw new Error(`unknown feedback cut: ${id}`);
  const key =
    options.review === "gemini" && !options.indexOnly && !options.find
      ? await geminiKey()
      : undefined;
  await mkdir(runs, { recursive: true });
  const run = await mkdtemp(path.join(runs, "run-"));
  console.log(`Edit run: ${run}`);

  if (options.indexOnly || options.whisperModel || options.find) {
    const index = [];
    for (const cut of plan.cuts) {
      for (const [i, take] of cut.takes.entries()) {
        const file = await projectFile(root, take.file);
        const label = `${cut.id}-take-${i}`;
        const thumbnail = `${label}.jpg`;
        await extractFrame(
          file,
          take.durationSec / 2,
          path.join(run, thumbnail),
        );
        if (options.whisperModel && take.hasAudio && !take.subtitles) {
          const srt = await transcribe(
            file,
            options.whisperModel,
            path.join(run, label),
            options.language,
          );
          take.subtitles = path.relative(root, srt);
        }
        const cues = take.subtitles
          ? parseSrt(
              await readFile(await projectFile(root, take.subtitles), "utf8"),
            )
          : [];
        index.push({
          id: cut.id,
          take: i,
          brief: cut.brief,
          ...take,
          thumbnail,
          cues,
          sceneChanges: await detectScenes(file),
        });
      }
    }
    await writeFile(path.join(run, "index.json"), json(index));
    await writeFile(path.join(run, "indexed-plan.json"), json(plan));
    if (options.find) {
      const query = options.find.trim().toLowerCase();
      if (!query) throw new Error("--find requires nonblank text");
      const matches = index.flatMap((take) => {
        const cues = take.cues.filter((cue) =>
          cue.text.toLowerCase().includes(query),
        );
        return cues.length ||
          take.brief.toLowerCase().includes(query) ||
          take.id.toLowerCase().includes(query)
          ? [
              {
                id: take.id,
                file: take.file,
                take: take.take,
                ranges: cues.length
                  ? cues
                  : [{ start: 0, end: take.durationSec }],
                thumbnail: take.thumbnail,
              },
            ]
          : [];
      });
      await writeFile(path.join(run, "matches.json"), json(matches));
      console.log(
        `Matches: ${matches.length} (${path.join(run, "matches.json")})`,
      );
      return 0;
    }
    if (options.indexOnly) return 0;
  }
  const sources = await fingerprint(root, plan);
  const context = (
    await Promise.all([
      optionalText(path.join(root, "article.md")),
      optionalText(path.join(root, "storyboard", "storyboard.yaml")),
    ])
  )
    .map((part) => part.slice(0, 3500))
    .join("\n");
  const seen = new Set<string>();
  let best: { score: number; revision: string } | undefined;
  for (let revision = 0; revision <= limit; revision++) {
    const dir = path.join(run, `r${revision}`);
    await mkdir(dir);
    const edl = json(plan);
    const edlHash = createHash("sha256").update(edl).digest("hex");
    seen.add(edlHash);
    await writeFile(path.join(dir, "edl.json"), edl);
    const rendered = await renderEdit(root, plan, dir);
    console.log(`Preview r${revision}: ${rendered.output}`);
    const findings = [];
    const next = [];
    for (const [index, cut] of plan.cuts.entries()) {
      const excerpt = rendered.cuts[index]!;
      const feedbackValue = revision === 0 ? feedback[cut.id] : undefined;
      let finding;
      if (feedbackValue !== undefined)
        finding = readFinding(feedbackValue, cut, plan.fps);
      else if (key) {
        try {
          finding = await watchCut({
            root,
            cut,
            fps: plan.fps,
            dir,
            output: rendered.output,
            key,
            context,
            at: excerpt.start,
            duration: excerpt.duration,
          });
        } catch (error) {
          console.warn(
            `${cut.id}: visual review unavailable: ${(error as Error).message}`,
          );
        }
      }
      const updated = finding ? reviseCut(cut, finding) : cut;
      next.push(updated);
      const frame =
        revision === 0 && finding ? finding.at : excerpt.duration / 2;
      await extractFrame(
        rendered.output,
        excerpt.start + Math.min(frame, excerpt.duration - 1 / plan.fps),
        path.join(dir, `${cut.id}-frame.jpg`),
      );
      findings.push({
        id: cut.id,
        ...finding,
        status: finding?.status ?? "unreviewed",
        outputAt: excerpt.start + (finding?.at ?? 0),
        actionable: updated !== cut,
        ...(updated === cut
          ? {}
          : {
              applied: {
                take: updated.take,
                start: updated.start,
                end: updated.end,
              },
            }),
      });
    }
    const renderStatus = rendered.black.length ? "fail" : "pass";
    const score = findings.reduce(
      (sum, finding) =>
        sum +
        (finding.status === "pass"
          ? 0
          : finding.status === "unreviewed"
            ? 1
            : finding.status === "revise"
              ? 2
              : 3),
      0,
    );
    await writeFile(
      path.join(dir, "review.json"),
      json({
        renderStatus,
        sources,
        edlHash,
        probe: rendered.probe,
        black: rendered.black,
        findings,
      }),
    );
    if (renderStatus === "pass" && (!best || score < best.score))
      best = { score, revision: path.relative(root, dir) };
    const nextPlan = { ...plan, cuts: next };
    const nextHash = createHash("sha256").update(json(nextPlan)).digest("hex");
    if (seen.has(nextHash)) break;
    plan.cuts = next;
  }
  await writeFile(
    path.join(run, "result.json"),
    json(best ?? { revision: null }),
  );
  if (!best)
    throw new Error(
      "no technically passing revision; see the run's review reports",
    );
  console.log(`Selected preview: ${best.revision}/preview.mp4`);
  return 0;
}

export function registerEdit(program: Command): void {
  program
    .command("edit")
    .description(
      "Cut existing footage with FFmpeg, review the preview, and revise the edit",
    )
    .argument("<project>", "project slug or path")
    .option("--cwd <dir>", "base directory for the project")
    .option(
      "--plan <file>",
      "project-relative JSON edit plan",
      "edit/plan.json",
    )
    .option(
      "--review <mode>",
      "local evidence or gemini motion review (sends clips and project context)",
      "local",
    )
    .option(
      "--feedback <file>",
      "project-relative JSON critique for the first preview, keyed by cut ID",
    )
    .option(
      "--max-revisions <n>",
      "maximum revision attempts after the first preview",
      "2",
    )
    .option(
      "--index-only",
      "inspect the takes, extract stills and detect scene changes",
    )
    .option("--find <text>", "search indexed cut briefs and timed subtitles")
    .option(
      "--whisper-model <file>",
      "optionally transcribe missing subtitles with local whisper-cli",
    )
    .option("--language <code>", "Whisper language code", "auto")
    .option(
      "--final <revision>",
      "export a reviewed revision by its project-relative directory",
    )
    .action(async (project: string, options: Options) => {
      try {
        process.exitCode = await runEdit(project, options);
      } catch (error) {
        console.error(`video edit: ${(error as Error).message}`);
        process.exitCode = 1;
      }
    });
}
