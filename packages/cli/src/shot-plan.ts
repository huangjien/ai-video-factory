import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArticleWithRecovery } from "@video/draft";
import { parse } from "yaml";
import { number, object, projectFile } from "./edit-plan.js";

export const SHOT_PATH = "production/shots.json";
export const TAKE_PATH = "assets/footage/index.json";
type Range = { start: number; end: number };
export type Shot = {
  id: string;
  scene: string;
  beat: string;
  brief: string;
  entry: string;
  exit: string;
  framing: string;
  checks: string[];
  duration: number;
  required: boolean;
  motion: boolean;
  insert?: { over: string; at: number };
  generation?: {
    prompt: string;
    firstFrame?: string;
    lastFrame?: string;
    action?: string;
    endState?: string;
    reference?: string;
    seconds: number;
  };
};
type Tracks = {
  soundtrack?: { file: string; subtitles?: string };
  music?: { file: string; gain: number };
};
export type ShotPlan = Tracks & {
  version: 1;
  width: number;
  height: number;
  fps: number;
  fit?: "cover" | "contain";
  shots: Shot[];
};
export type ClipTake = {
  shot: string;
  id: string;
  file: string;
  sha256: string;
  kind: "generated" | "provided" | "still";
  status: "candidate" | "approved" | "rejected" | "animatic";
  range: Range;
  keep?: Range;
  source?: string;
  generation?: string;
};
export type TakeIndex = { version: 1; takes: ClipTake[] };

export const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
export async function writeJson(
  root: string,
  relative: string,
  value: unknown,
  create = false,
) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  if (create) {
    await writeFile(file, json(value), { flag: "wx" });
    return;
  }
  const temp = file + "." + randomUUID() + ".tmp";
  await writeFile(temp, json(value), { flag: "wx" });
  await rename(temp, file);
}
export async function readJson(
  root: string,
  relative: string,
): Promise<unknown> {
  return JSON.parse(await readFile(await projectFile(root, relative), "utf8"));
}
export function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error("expected non-empty text");
  return value;
}
export function id(value: unknown): string {
  const label = text(value);
  if (!/^[\w-]{1,80}$/.test(label))
    throw new Error(`invalid shot or take ID: ${label}`);
  return label;
}
function sceneId(value: unknown) {
  return id(value).replace(/^scene[-_]?0*(\d+)$/, "scene-$1");
}
function bool(value: unknown, name: string) {
  if (typeof value !== "boolean")
    throw new Error(`${name} must be true or false`);
  return value;
}
function integer(value: unknown, min: number, max: number) {
  const n = number(value, min, max);
  if (!Number.isInteger(n)) throw new Error("expected an integer");
  return n;
}
export function sourceRange(value: unknown, max = 86400): Range {
  const input = object(value);
  const start = number(input.start, 0, max);
  return { start, end: number(input.end, start + 0.000001, max) };
}
export async function hashFile(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
export async function readStoryboard(root: string) {
  const file = await projectFile(root, "storyboard/storyboard.yaml");
  const board = object(parse(await readFile(file, "utf8")));
  if (!Array.isArray(board.scenes) || !board.scenes.length)
    throw new Error("storyboard has no scenes");
  return { project: object(board.project), scenes: board.scenes.map(object) };
}
export async function scaffoldShots(
  root: string,
  only: string[],
): Promise<ShotPlan> {
  const board = await readStoryboard(root);
  const articlePath = await projectFile(root, "article.md").catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  const article =
    articlePath === null
      ? undefined
      : parseArticleWithRecovery(await readFile(articlePath, "utf8")).article;
  const selected = board.scenes.filter(
    (scene) => !only.length || only.includes(sceneId(scene.id)),
  );
  for (const scene of only)
    if (!selected.some((row) => sceneId(row.id) === scene))
      throw new Error(`unknown scene: ${scene}`);
  return {
    version: 1,
    width: integer(board.project.width ?? 1920, 2, 3840),
    height: integer(board.project.height ?? 1080, 2, 3840),
    fps: integer(board.project.fps ?? 30, 1, 120),
    shots: selected.map((scene) => {
      const key = sceneId(scene.id);
      const authored = article?.scenes.find(
        (row) => row.id && sceneId(row.id) === key,
      );
      const narration =
        authored?.narration ??
        (scene.narration ? object(scene.narration).text : undefined);
      return {
        id: key + "-master",
        scene: key,
        beat:
          typeof narration === "string" && narration.trim() ? narration : key,
        brief: authored?.visual || JSON.stringify(scene.visual ?? {}),
        entry: "Specify the visible starting state.",
        exit: "Specify the required end state.",
        framing: "Specify framing.",
        checks: [
          "Confirm action, cut point and continuity against the storyboard.",
        ],
        duration: number(scene.duration, 0.001, 86400),
        required: true,
        motion: false,
      };
    }),
  };
}
export async function readShotPlan(root: string): Promise<ShotPlan> {
  const input = object(await readJson(root, SHOT_PATH));
  if (input.version !== 1 || !Array.isArray(input.shots) || !input.shots.length)
    throw new Error("shot plan must contain version 1 and at least one shot");
  const board = await readStoryboard(root);
  const scenes = new Set(board.scenes.map((scene) => sceneId(scene.id)));
  const shots: Shot[] = [];
  for (const raw of input.shots) {
    const row = object(raw);
    const scene = sceneId(row.scene);
    const shot = id(row.id);
    if (!scenes.has(scene) || shots.some((existing) => existing.id === shot))
      throw new Error(`unknown scene or duplicate shot: ${scene}/${shot}`);
    if (!Array.isArray(row.checks) || !row.checks.length)
      throw new Error(`${shot}: add acceptance checks`);
    const value: Shot = {
      id: shot,
      scene,
      brief: text(row.brief),
      beat: text(row.beat),
      entry: text(row.entry),
      exit: text(row.exit),
      framing: text(row.framing),
      checks: row.checks.map(text),
      duration: number(row.duration, 0.001, 86400),
      required: bool(row.required, "required"),
      motion: bool(row.motion, "motion"),
    };
    if (row.insert !== undefined) {
      const insert = object(row.insert);
      value.insert = { over: id(insert.over), at: number(insert.at, 0, 86400) };
    }
    if (row.generation !== undefined) {
      const generation = object(row.generation);
      const structured = [
        "first_frame",
        "action",
        "end_state",
        "last_frame",
      ].some((key) => key in generation);
      if (structured) {
        for (const key of ["first_frame", "action", "end_state"]) {
          const field = generation[key];
          if (typeof field !== "string" || !field.trim())
            throw new Error(`${shot}: generation.${key} is required`);
        }
        if (
          generation.firstFrame !== undefined ||
          generation.reference !== undefined
        )
          throw new Error(
            `${shot}: use first_frame and keep character/style references separate from the generation request`,
          );
      }
      value.generation = {
        prompt:
          structured && generation.prompt === undefined
            ? ""
            : text(generation.prompt),
        seconds: integer(generation.seconds, 4, 9),
      };
      if (structured) {
        value.generation.action = text(generation.action);
        value.generation.endState = text(generation.end_state);
        if (generation.last_frame !== undefined) {
          await projectFile(root, generation.last_frame);
          value.generation.lastFrame = text(generation.last_frame);
        }
      }
      for (const key of ["firstFrame", "reference"] as const) {
        const file =
          generation[structured && key === "firstFrame" ? "first_frame" : key];
        if (file === undefined) continue;
        await projectFile(root, file);
        value.generation[key] = text(file);
      }
      if (!value.generation.firstFrame && !value.generation.reference)
        throw new Error(
          `${shot}: provide a starting frame or a style/character reference`,
        );
    }
    shots.push(value);
  }
  for (const shot of shots) {
    if (
      shot.insert &&
      !shots.some((parent) => !parent.insert && parent.id === shot.insert?.over)
    )
      throw new Error(`${shot.id}: unknown primary shot ${shot.insert.over}`);
  }
  const width = integer(input.width, 2, 3840),
    height = integer(input.height, 2, 3840);
  if (width % 2 || height % 2) throw new Error("width and height must be even");
  const plan: ShotPlan = {
    version: 1,
    width,
    height,
    fps: integer(input.fps, 1, 120),
    shots,
  };
  if (input.fit !== undefined) {
    if (input.fit !== "cover" && input.fit !== "contain")
      throw new Error("fit must be cover or contain");
    plan.fit = input.fit;
  }
  if (input.soundtrack !== undefined) {
    const track = object(input.soundtrack);
    await projectFile(root, track.file);
    plan.soundtrack = { file: text(track.file) };
    if (track.subtitles !== undefined) {
      await projectFile(root, track.subtitles);
      plan.soundtrack.subtitles = text(track.subtitles);
    }
  }
  if (input.music !== undefined) {
    const music = object(input.music);
    await projectFile(root, music.file);
    plan.music = { file: text(music.file), gain: number(music.gain, 0, 1) };
  }
  return plan;
}

export function clipTake(value: unknown): ClipTake {
  const take = object(value);
  if (
    take.kind !== "generated" &&
    take.kind !== "provided" &&
    take.kind !== "still"
  )
    throw new Error("invalid take kind");
  if (
    take.status !== "candidate" &&
    take.status !== "approved" &&
    take.status !== "animatic" &&
    take.status !== "rejected"
  )
    throw new Error("invalid take status");
  const result: ClipTake = {
    shot: id(take.shot),
    id: id(take.id),
    file: text(take.file),
    sha256: text(take.sha256),
    kind: take.kind,
    status: take.status,
    range: sourceRange(take.range),
  };
  if (!/^[a-f0-9]{64}$/.test(result.sha256))
    throw new Error("invalid take SHA-256");
  if (take.keep !== undefined) {
    result.keep = sourceRange(take.keep);
    if (
      result.keep.start < result.range.start ||
      result.keep.end > result.range.end
    )
      throw new Error("protected action must be inside the usable range");
  }
  if (take.source !== undefined) result.source = text(take.source);
  if (take.generation !== undefined) result.generation = text(take.generation);
  return result;
}
export async function readTakeIndex(root: string): Promise<TakeIndex> {
  try {
    const input = object(await readJson(root, TAKE_PATH));
    if (input.version !== 1 || !Array.isArray(input.takes))
      throw new Error("invalid take index");
    return { version: 1, takes: input.takes.map(clipTake) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { version: 1, takes: [] };
    throw error;
  }
}
