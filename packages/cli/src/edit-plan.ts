import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { probeVideoMetaOrNull, type VideoProbeMeta } from "@video/media";
import { inspectFootage } from "@video/video-renderer";
import { parse } from "yaml";

export interface Take extends VideoProbeMeta {
  file: string;
  subtitles?: string;
  available?: { start: number; end: number };
  keep?: { start: number; end: number };
}
export interface Cut {
  id: string;
  brief: string;
  takes: Take[];
  take: number;
  start: number;
  end: number;
  locked: boolean;
  broll?: { file: string; at: number; start: number; duration: number };
  color?: { brightness: number; saturation: number };
}
export interface EditPlan {
  version: 1;
  width: number;
  height: number;
  fps: number;
  fit?: "cover" | "contain";
  cuts: Cut[];
  music?: { file: string; gain: number };
  soundtrack?: { file: string; subtitles?: string };
  previewOnly?: string[];
}
type ObjectMap = Record<string, unknown>;
export function object(value: unknown): ObjectMap {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("expected an object");
  return value as ObjectMap;
}
export function number(value: unknown, min: number, max: number): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  )
    throw new Error(`expected a number from ${min} to ${max}`);
  return value;
}
function string(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error("expected text");
  return value;
}
export async function projectFile(
  root: string,
  value: unknown,
): Promise<string> {
  const relative = string(value);
  if (path.isAbsolute(relative))
    throw new Error("media paths must be relative to the project");
  const file = await realpath(path.resolve(root, relative));
  if (
    path.relative(root, file).split(path.sep)[0] === ".." ||
    !(await stat(file)).isFile()
  )
    throw new Error(`outside the project or not a file: ${relative}`);
  return file;
}
async function inspectVideo(
  root: string,
  value: unknown,
): Promise<VideoProbeMeta> {
  const file = await projectFile(root, value);
  const meta =
    (await probeVideoMetaOrNull(file, { videoStreamDuration: true })) ??
    (await probeVideoMetaOrNull(file));
  if (!meta || meta.durationSec <= 0)
    throw new Error(`unreadable video: ${value}`);
  return meta;
}
async function seedFromStoryboard(root: string) {
  const file = await projectFile(root, "storyboard/storyboard.yaml");
  const storyboard = object(parse(await readFile(file, "utf8")));
  const project = object(storyboard.project);
  if (!Array.isArray(storyboard.scenes) || !storyboard.scenes.length)
    throw new Error("the storyboard must have scenes or supply --plan");
  const scenes = storyboard.scenes.map((value: unknown) => {
    const scene = object(value);
    return {
      ...scene,
      id: string(scene.id),
      duration: number(scene.duration, 0.001, 86400),
    };
  });
  const footage = await inspectFootage(root, scenes);
  if (footage.errors.length)
    throw new Error(
      `supply matching storyboard clips or --plan: ${footage.errors.join("; ")}`,
    );
  return {
    version: 1,
    width: project.width,
    height: project.height,
    fps: project.fps,
    cuts: scenes.map((scene, index) => ({
      id: scene.id,
      end: scene.duration,
      takes: [path.relative(root, footage.clips[index]!)],
      brief: JSON.stringify({ duration: scene.duration, storyboard: scene }),
    })),
  };
}

export async function loadEditPlan(
  root: string,
  manifest: string,
): Promise<EditPlan> {
  const file = await projectFile(root, manifest).catch((error) => {
    if (
      manifest === "edit/plan.json" &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return null;
    throw error;
  });
  const input = object(
    file === null
      ? await seedFromStoryboard(root)
      : JSON.parse(await readFile(file, "utf8")),
  );
  if (
    input.version !== 1 ||
    !Array.isArray(input.cuts) ||
    !input.cuts.length ||
    input.cuts.length > 200
  )
    throw new Error("expected a version 1 edit plan with 1–200 cuts");
  const width = number(input.width ?? 1920, 2, 3840);
  const height = number(input.height ?? 1080, 2, 3840);
  if (width % 2 || height % 2)
    throw new Error("width and height must be even integers");
  const fps = number(input.fps ?? 30, 1, 120);
  if (!Number.isInteger(fps)) throw new Error("fps must be an integer");
  const cuts: Cut[] = [];
  for (const raw of input.cuts) {
    const row = object(raw);
    const id = string(row.id);
    if (!/^[\w-]+$/.test(id) || cuts.some((cut) => cut.id === id))
      throw new Error(`invalid or duplicate cut id: ${id}`);
    if (
      !Array.isArray(row.takes) ||
      row.takes.length < 1 ||
      row.takes.length > 8
    )
      throw new Error(`${id} requires 1–8 takes`);
    const takes: Take[] = [];
    for (const entry of row.takes) {
      const fields =
        typeof entry === "string" ? { file: entry } : object(entry);
      const file = string(fields.file);
      const take: Take = { file, ...(await inspectVideo(root, file)) };
      if (fields.available !== undefined) {
        const available = object(fields.available);
        const start = number(available.start, 0, take.durationSec);
        take.available = {
          start,
          end: number(available.end, start + 1 / fps, take.durationSec + 1e-5),
        };
      }
      if (fields.subtitles !== undefined) {
        await projectFile(root, fields.subtitles);
        take.subtitles = string(fields.subtitles);
      }
      if (fields.keep !== undefined) {
        const keep = object(fields.keep);
        const start = number(
          keep.start,
          take.available?.start ?? 0,
          take.available?.end ?? take.durationSec,
        );
        take.keep = {
          start,
          end: number(
            keep.end,
            start + 1 / fps,
            take.available?.end ?? take.durationSec + 1e-5,
          ),
        };
      }
      takes.push(take);
    }
    const take = number(row.take ?? 0, 0, takes.length - 1);
    const selected = takes[take];
    if (!selected) throw new Error(`invalid take index on ${id}`);
    const min = selected.available?.start ?? 0;
    const max = selected.available?.end ?? selected.durationSec;
    const start = number(row.start ?? min, min, max);
    const end = number(row.end ?? max, start + 1 / fps, max + 1e-5);
    if (
      selected.keep &&
      (start > selected.keep.start || end < selected.keep.end)
    )
      throw new Error(`${id} trims a required source range`);
    const cut: Cut = {
      id,
      brief: string(row.brief),
      takes,
      take,
      start,
      end,
      locked: row.locked === true,
    };
    if (row.broll !== undefined) {
      const broll = object(row.broll);
      const { durationSec } = await inspectVideo(root, broll.file);
      const at = number(broll.at, 0, end - start);
      const from = number(broll.start ?? 0, 0, durationSec);
      cut.broll = {
        file: string(broll.file),
        at,
        start: from,
        duration: number(
          broll.duration,
          1 / fps,
          Math.min(end - start - at, durationSec - from),
        ),
      };
    }
    if (row.color !== undefined) {
      const color = object(row.color);
      cut.color = {
        brightness: number(color.brightness ?? 0, -0.5, 0.5),
        saturation: number(color.saturation ?? 1, 0, 2),
      };
    }
    cuts.push(cut);
  }
  const plan: EditPlan = { version: 1, width, height, fps, cuts };
  if (input.fit !== undefined) {
    if (input.fit !== "cover" && input.fit !== "contain")
      throw new Error("fit must be cover or contain");
    plan.fit = input.fit;
  }
  if (input.previewOnly !== undefined) {
    if (!Array.isArray(input.previewOnly))
      throw new Error("previewOnly must list missing action shots");
    plan.previewOnly = input.previewOnly.map(string);
  }
  if (input.soundtrack !== undefined) {
    const track = object(input.soundtrack);
    const file = string(track.file);
    await projectFile(root, file);
    plan.soundtrack = { file };
    if (track.subtitles !== undefined) {
      await projectFile(root, track.subtitles);
      if (cuts.some((cut) => cut.takes.some((take) => take.subtitles)))
        throw new Error("choose source captions or timeline captions");
      plan.soundtrack.subtitles = string(track.subtitles);
    }
  }
  if (input.music !== undefined) {
    const music = object(input.music);
    await projectFile(root, music.file);
    plan.music = {
      file: string(music.file),
      gain: number(music.gain ?? 0.15, 0, 1),
    };
  }
  return plan;
}

export type Finding = {
  status: "pass" | "revise" | "needs_source";
  at: number;
  observation: string;
  change?: { take: number; start: number; end: number };
};

export function readFinding(value: unknown, cut: Cut, fps: number): Finding {
  const input = object(value);
  const status = input.status;
  if (status !== "pass" && status !== "revise" && status !== "needs_source")
    throw new Error(`invalid review status on ${cut.id}`);
  const result: Finding = {
    status,
    at: number(input.at, 0, cut.end - cut.start + 1 / fps),
    observation: string(input.observation),
  };
  if (status === "revise") {
    const change = object(input.change);
    const take = number(change.take, 0, cut.takes.length - 1);
    const source = cut.takes[take];
    if (!source) throw new Error(`invalid review take on ${cut.id}`);
    const max = source.available?.end ?? source.durationSec;
    const start = number(change.start, source.available?.start ?? 0, max);
    const end = number(change.end, start + 1 / fps, max + 1e-5);
    result.change = { take, start, end };
  }
  return result;
}

export function reviseCut(cut: Cut, finding: Finding): Cut {
  const change = finding.change;
  if (!change || cut.locked || cut.broll) return cut;
  const keep = cut.takes[change.take]?.keep;
  const start = keep ? Math.min(change.start, keep.start) : change.start;
  const end = keep ? Math.max(change.end, keep.end) : change.end;
  if (cut.take === change.take && cut.start === start && cut.end === end)
    return cut;
  return { ...cut, take: change.take, start, end };
}
