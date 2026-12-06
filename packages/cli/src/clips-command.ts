import { createHash } from "node:crypto";
import { access, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { Option, type Command } from "commander";
import { defaultModel, mediaRouting, providerChain } from "@video/llm";
import { videoProviderAvailable } from "./video-routing.js";
import {
  CloudflareH3LiteVideoProvider,
  MiniMaxH3VideoProvider,
} from "@video/media-generators";
import { object, projectFile } from "./edit-plan.js";
import {
  compileShots,
  importTakes,
  lockCatalog,
  registerTake,
} from "./shot-catalog.js";
import {
  clipTake,
  hashFile,
  id,
  json,
  readJson,
  readShotPlan,
  readTakeIndex,
  scaffoldShots,
  SHOT_PATH,
  TAKE_PATH,
  sourceRange,
  writeJson,
  type Shot,
  type ShotPlan,
  type TakeIndex,
} from "./shot-plan.js";
import { resolveProjectDir } from "./project-path.js";

interface Options {
  cwd?: string;
  scenes?: string;
  shots?: string;
  import?: string;
  generate?: boolean;
  videoProvider?: "minimax-h3" | "cloudflare-h3-lite";
  variant?: string;
  approve?: string;
  reject?: string;
  range?: string;
  keep?: string;
  compile?: boolean;
  animatic?: boolean;
}
const isMissing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

type TaskReceipt = {
  status: "preflight" | "submitted" | "failed" | "downloaded";
  taskId?: string;
  downloadUrl?: string;
  error?: string;
};
async function generateTakes(
  root: string,
  plan: ShotPlan,
  index: TakeIndex,
  shots: Shot[],
  variant: string | undefined,
  providers: NonNullable<Options["videoProvider"]>[],
) {
  const prepare = async (
    shot: Shot,
    providerName: NonNullable<Options["videoProvider"]>,
  ) => {
    const cloudflare = providerName === "cloudflare-h3-lite";
    const model = defaultModel("video", providerName);
    const provider = cloudflare
      ? new CloudflareH3LiteVideoProvider(model)
      : new MiniMaxH3VideoProvider({ defaultModel: model });
    const {
      firstFrame,
      lastFrame,
      reference,
      action,
      endState,
      prompt,
      seconds,
    } = shot.generation!;
    const lastFrameMode = provider.supportsLastFrame ? "input" : "review";
    const hashes = [];
    for (const file of [firstFrame, reference])
      hashes.push(file ? await hashFile(await projectFile(root, file)) : null);
    if (lastFrame)
      hashes.push(await hashFile(await projectFile(root, lastFrame)));
    const recipe = {
      shot: shot.id,
      entry: shot.entry,
      exit: shot.exit,
      framing: shot.framing,
      model,
      ...(cloudflare ? { provider: providerName } : {}),
      prompt: action
        ? [`Action: ${action}`, `End state: ${endState}`, prompt]
            .filter(Boolean)
            .join("\n")
        : prompt,
      seconds,
      width: plan.width,
      height: plan.height,
      firstFrame,
      reference,
      ...(lastFrame ? { lastFrame, lastFrameMode } : {}),
      hashes,
      ...(variant ? { variant: id(variant) } : {}),
    };
    const key = createHash("sha256")
      .update(json(recipe))
      .digest("hex")
      .slice(0, 20);
    const takeId = "h3-" + key;
    const reused = index.takes.some(
      (take) => take.shot === shot.id && take.id === takeId,
    );
    const receiptPath = `assets/footage/${shot.id}/${takeId}.request.json`;
    const savedReceipt: TaskReceipt | undefined = reused
      ? undefined
      : await readJson(root, receiptPath).then(
          (value) => object(value) as TaskReceipt,
          (error) => {
            if (!isMissing(error)) throw error;
            return undefined;
          },
        );
    const receipt = savedReceipt ?? { status: "preflight" as const };
    return {
      shot,
      providerName,
      provider,
      takeId,
      receiptPath,
      recipe,
      receipt,
      savedReceipt,
      reused,
    };
  };

  const jobs: Awaited<ReturnType<typeof prepare>>[] = [];
  for (const shot of shots) {
    if (!shot.generation) continue;
    const candidates = await Promise.all(
      providers.map((name) => prepare(shot, name)),
    );
    const primary = candidates[0];
    if (!primary) throw new Error("Clips route is empty");
    const existing = candidates.find(
      ({ reused, savedReceipt }) => reused || savedReceipt,
    );
    if (existing?.reused) {
      console.log(`Reuse ${shot.id}/${existing.takeId}`);
    } else {
      jobs.push(existing ?? primary);
    }
  }
  if (
    jobs.length &&
    providers.includes("minimax-h3") &&
    !process.env["MINIMAX_VIDEO_API_KEY"]
  ) {
    const file = path.join(homedir(), ".config/secrets/ai.env");
    const env = await readFile(file, "utf8").then(parseEnv, (error) => {
      if (!isMissing(error)) throw error;
      return {};
    });
    const key = (env as Record<string, string>)["MINIMAX_VIDEO_API_KEY"];
    if (key) process.env["MINIMAX_VIDEO_API_KEY"] = key;
  }
  for (const [position, job] of jobs.entries()) {
    if (job.savedReceipt || videoProviderAvailable(job.providerName)) continue;
    const next = providers.find(videoProviderAvailable);
    if (next === undefined) continue;
    console.warn(
      `Video provider ${job.providerName} has missing credentials — using ${next}`,
    );
    jobs[position] = await prepare(job.shot, next);
  }
  for (const { shot, recipe, receipt, providerName } of jobs) {
    if (
      providerName === "minimax-h3" &&
      !videoProviderAvailable(providerName)
    ) {
      throw new Error("MINIMAX_VIDEO_API_KEY is required for --generate");
    }
    console.log(
      `${shot.id}: ${receipt.taskId ? "resume" : "request"} ${recipe.seconds}s (${recipe.model})`,
    );
  }
  console.log(
    `New generation requests: ${jobs.filter((job) => !job.receipt.taskId).reduce((sum, job) => sum + job.recipe.seconds, 0)}s`,
  );
  const image = async (relative: string) => {
    const file = await projectFile(root, relative);
    const extension = path.extname(relative).toLowerCase();
    if (![".jpg", ".jpeg", ".png", ".webp"].includes(extension))
      throw new Error(`unsupported reference image: ${relative}`);
    const subtype = extension === ".jpg" ? "jpeg" : extension.slice(1);
    return `data:image/${subtype};base64,${(await readFile(file)).toString("base64")}`;
  };

  for (const { shot, provider, takeId, receiptPath, recipe, receipt } of jobs) {
    let taskId = receipt.taskId;
    let downloadUrl = receipt.downloadUrl;
    const save = (status: TaskReceipt["status"], error?: string) =>
      writeJson(root, receiptPath, {
        ...recipe,
        status,
        taskId,
        downloadUrl,
        error,
      });
    const raw = receiptPath.replace(".request.json", ".download.mp4");
    const downloaded =
      receipt.status === "downloaded" &&
      (await access(path.join(root, raw)).then(
        () => true,
        (error) => {
          if (!isMissing(error)) throw error;
          return false;
        },
      ));
    if (!downloaded) {
      const first = recipe.firstFrame
        ? await image(recipe.firstFrame)
        : undefined;
      const ref = recipe.reference ? await image(recipe.reference) : undefined;
      const last =
        recipe.lastFrame && recipe.lastFrameMode === "input"
          ? await image(recipe.lastFrame)
          : undefined;
      await save(taskId ? "submitted" : "preflight");
      try {
        const result = await provider.generate(
          {
            prompt: recipe.prompt,
            width: recipe.width,
            height: recipe.height,
            durationSec: recipe.seconds,
            ...(first ? { firstFrameImageUrl: first } : {}),
            ...(last ? { lastFrameImageUrl: last } : {}),
            ...(ref ? { referenceImageUrl: ref } : {}),
          },
          {
            ...(taskId ? { id: taskId } : {}),
            ...(downloadUrl ? { downloadUrl } : {}),
            onSubmitted: async (accepted: string, url?: string) => {
              taskId = accepted;
              downloadUrl = url;
              await save("submitted");
              console.log(`Submitted ${shot.id}: ${accepted}`);
            },
          },
        );
        await writeFile(path.join(root, raw), result.bytes);
        await save("downloaded");
      } catch (error) {
        const message = (error as Error).message;
        const terminal = /video generation (failed|cancelled):/.test(message);
        if (terminal) taskId = undefined;
        await save(taskId ? "submitted" : "failed", message);
        throw new Error(`${shot.id}: ${message}`);
      }
    }
    const take = await registerTake(root, plan, index, {
      shot: shot.id,
      id: takeId,
      file: raw,
      kind: "generated",
      status: "candidate",
      source: receiptPath,
      generation: takeId,
    });
    console.log(`Candidate ${take.shot}/${take.id}: ${take.file}`);
  }
}

function timeRange(value: string) {
  const fields = value.split(":");
  if (fields.length !== 2 || fields.some((field) => !field.trim()))
    throw new Error("expected a start:end range in seconds");
  return sourceRange({ start: Number(fields[0]), end: Number(fields[1]) });
}
async function runClips(project: string, options: Options) {
  const resolved = resolveProjectDir(project, options.cwd);
  if (!resolved.ok) throw new Error(resolved.message);
  const root = await realpath(resolved.root);
  const only = (options.scenes?.split(",") ?? []).map((value) =>
    id(value.replace(/^(?:scene[-_]?)?0*(\d+)$/, "scene-$1")),
  );
  const shotIds = new Set((options.shots?.split(",") ?? []).map(id));
  const actions = [
    options.import,
    options.generate,
    options.approve,
    options.reject,
    options.compile,
  ].filter(Boolean);
  if (actions.length > 1) throw new Error("choose one action per invocation");
  if (options.videoProvider && !options.generate)
    throw new Error("--video-provider requires --generate");
  if (options.variant && !options.generate)
    throw new Error("--variant requires --generate");
  if ((options.range || options.keep) && !options.approve)
    throw new Error("--range and --keep require --approve");
  const existing = await projectFile(root, SHOT_PATH).catch((error) => {
    if (!isMissing(error) || actions.length) throw error;
    return null;
  });
  if (!existing) {
    const scaffold = await scaffoldShots(root, only);
    await writeJson(root, SHOT_PATH, scaffold, true);
    console.log(
      `Shot plan scaffold: ${path.join(root, SHOT_PATH)}. Refine the shot coverage and references before generating.`,
    );
    return;
  }
  const plan = await readShotPlan(root);
  const shots = plan.shots.filter(
    (shot) =>
      (!only.length || only.includes(shot.scene)) &&
      (!shotIds.size || shotIds.has(shot.id)),
  );
  for (const shot of shotIds)
    if (!shots.some((row) => row.id === shot))
      throw new Error(`unknown shot: ${shot}`);
  if (!shots.length) throw new Error("no matching shots");
  const lock =
    options.import || options.generate || options.approve || options.reject
      ? await lockCatalog(root)
      : undefined;
  try {
    const index = await readTakeIndex(root);
    if (options.import)
      return await importTakes(root, plan, index, options.import);
    if (options.generate)
      return await generateTakes(
        root,
        plan,
        index,
        shots,
        options.variant,
        providerChain(mediaRouting("clips"), options.videoProvider),
      );
    if (options.approve || options.reject) {
      const pathId = options.approve ?? options.reject;
      const previous = index.takes.find(
        (take) => pathId === `${take.shot}/${take.id}`,
      );
      if (!previous) throw new Error(`unknown take: ${pathId}`);
      if (
        options.approve &&
        previous.kind === "still" &&
        plan.shots.find((shot) => shot.id === previous.shot)?.motion
      )
        throw new Error("a still cannot be approved as a required motion shot");
      if (
        (await hashFile(await projectFile(root, previous.file))) !==
        previous.sha256
      )
        throw new Error("take changed");
      const range = options.range ? timeRange(options.range) : previous.range;
      if (range.start < previous.range.start || range.end > previous.range.end)
        throw new Error(
          "approval range must be inside the registered source range",
        );
      const take = clipTake({
        ...previous,
        status: options.approve ? "approved" : "rejected",
        range,
        ...(options.keep ? { keep: timeRange(options.keep) } : {}),
      });
      index.takes = [...index.takes.filter((row) => row !== previous), take];
      await writeJson(root, TAKE_PATH, index);
      console.log(`${pathId}: ${take.status}`);
      return;
    }
    if (options.compile) {
      if (shotIds.size)
        throw new Error("compile selects whole scenes using --scenes");
      const edit = await compileShots(
        root,
        plan,
        index,
        only,
        options.animatic === true,
      );
      await writeJson(root, "edit/plan.json", edit);
      console.log(
        `Edit plan: edit/plan.json${edit.previewOnly ? " (animatic only)" : ""}`,
      );
      return;
    }
    for (const shot of shots) {
      const rows = index.takes.filter((take) => take.shot === shot.id);
      console.log(
        `${shot.scene}/${shot.id} ${shot.duration}s edit · ${shot.generation?.seconds ?? 0}s generation · ${rows.map((take) => take.id + "/" + take.status).join(", ") || "no take"}`,
      );
      if (shot.generation?.lastFrame)
        console.log(
          `  Last-frame review reference: ${shot.generation.lastFrame}`,
        );
    }
  } finally {
    await lock?.();
  }
}

export function registerClips(program: Command) {
  program
    .command("clips")
    .description(
      "Plan, acquire and review individual shots, then compile an edit plan",
    )
    .argument("<project>", "project slug or path")
    .option("--cwd <dir>", "project lookup root")
    .option("--scenes <ids>", "select comma-separated storyboard scene IDs")
    .option(
      "--shots <ids>",
      "select comma-separated shot IDs for inspection or generation",
    )
    .option("--import <file>", "register a project-relative take manifest")
    .option(
      "--generate",
      "generate missing configured shots or resume their tasks",
    )
    .addOption(
      new Option(
        "--video-provider <name>",
        "generation provider (default minimax-h3)",
      ).choices(["minimax-h3", "cloudflare-h3-lite"]),
    )
    .option(
      "--variant <id>",
      "request another take without changing the shot brief",
    )
    .option("--approve <shot/take>", "approve an existing candidate take")
    .option("--reject <shot/take>", "reject a take without deleting it")
    .option("--range <start:end>", "usable source range for approval")
    .option("--keep <start:end>", "required action range for approval")
    .option(
      "--compile",
      "write edit/plan.json using the shot plan and take catalog",
    )
    .option(
      "--animatic",
      "allow explicitly registered animatic takes during compilation",
    )
    .action(async (project: string, options: Options) => {
      try {
        await runClips(project, options);
      } catch (error) {
        console.error(`video clips: ${(error as Error).message}`);
        process.exitCode = 1;
      }
    });
}
