import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { probeVideoMetaOrNull } from "@video/media";
import { ffmpeg } from "./edit-render.js";
import { object, projectFile } from "./edit-plan.js";
import {
  clipTake,
  hashFile,
  id,
  readJson,
  sourceRange,
  TAKE_PATH,
  text,
  writeJson,
  type ClipTake,
  type Shot,
  type ShotPlan,
  type TakeIndex,
} from "./shot-plan.js";

export async function lockCatalog(root: string) {
  const file = path.join(root, "assets/footage/.write-lock");
  await mkdir(path.dirname(file), { recursive: true });
  const lock = await open(file, "wx").catch(
    async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      const owner = Number(await readFile(file, "utf8"));
      if (!Number.isSafeInteger(owner) || owner < 1)
        throw new Error("another command is updating the take catalog");
      try {
        process.kill(owner, 0);
      } catch (signalError) {
        if ((signalError as NodeJS.ErrnoException).code === "ESRCH") {
          const recovery = file + ".recovery";
          const guard = await open(recovery, "wx");
          try {
            if (Number(await readFile(file, "utf8")) !== owner)
              throw new Error("another command recovered the catalog lock");
            await unlink(file);
            return await open(file, "wx");
          } finally {
            await guard.close();
            await unlink(recovery);
          }
        }
        throw signalError;
      }
      throw new Error(
        `another command is updating the take catalog (PID ${owner})`,
      );
    },
  );
  await lock.writeFile(String(process.pid));
  await lock.close();
  return () => unlink(file);
}

function frames(seconds: number, fps: number) {
  return Math.round(seconds * fps);
}
export async function registerTake(
  root: string,
  plan: ShotPlan,
  index: TakeIndex,
  value: unknown,
) {
  const row = object(value);
  const shot = plan.shots.find((item) => item.id === id(row.shot));
  if (!shot) throw new Error(`take refers to unknown shot ${row.shot}`);
  const takeId = id(row.id);
  const input = text(row.file);
  const file = await projectFile(root, input);
  const sha256 = await hashFile(file);
  const isImage = /\.(?:png|jpe?g|webp)$/i.test(file);
  const suffix = isImage ? ".mp4" : path.extname(file).toLowerCase();
  if (![".mp4", ".mov", ".mkv", ".webm"].includes(suffix))
    throw new Error(`unsupported take: ${file}`);
  const destination = `assets/footage/${shot.id}/${takeId}-${sha256.slice(0, 12)}${suffix}`;
  if (isImage && row.kind !== "still")
    throw new Error("image input must be registered as a still");
  const seconds = frames(shot.duration, plan.fps) / plan.fps;
  let playable = file;
  if (isImage) {
    const derived = path.join(
      root,
      destination.replace(
        suffix,
        `-${frames(shot.duration, plan.fps)}f-${plan.width}x${plan.height}-${plan.fps}fps.mp4`,
      ),
    );
    await mkdir(path.dirname(derived), { recursive: true });
    const cached = await probeVideoMetaOrNull(derived);
    if (!cached || Math.abs(cached.durationSec - seconds) > 1 / plan.fps) {
      const temporary = derived + "." + randomUUID() + ".mp4";
      try {
        await ffmpeg([
          "-v",
          "error",
          "-loop",
          "1",
          "-framerate",
          String(plan.fps),
          "-i",
          file,
          "-vf",
          `scale=${plan.width}:${plan.height}:force_original_aspect_ratio=increase,crop=${plan.width}:${plan.height},setsar=1`,
          "-frames:v",
          String(frames(shot.duration, plan.fps)),
          "-an",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          temporary,
        ]);
        await rename(temporary, derived);
      } finally {
        await unlink(temporary).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
    }
    playable = derived;
  }
  const meta =
    (await probeVideoMetaOrNull(playable, { videoStreamDuration: true })) ??
    (await probeVideoMetaOrNull(playable));
  if (!meta || meta.durationSec <= 0)
    throw new Error(`unreadable take: ${input}`);
  const range = sourceRange(
    row.range ?? { start: 0, end: isImage ? seconds : meta.durationSec },
    meta.durationSec + 0.00001,
  );
  const target = isImage ? path.relative(root, playable) : destination;
  const digest = isImage ? await hashFile(playable) : sha256;
  const take = clipTake({
    ...row,
    shot: shot.id,
    id: takeId,
    file: target,
    sha256: digest,
    range,
    source: row.source ?? input,
  });
  if (shot.motion && take.kind === "still" && take.status === "approved")
    throw new Error(
      `${shot.id}: a still may cover this required motion only as an animatic`,
    );
  const previous = index.takes.find(
    (item) => item.shot === shot.id && item.id === takeId,
  );
  if (previous && previous.sha256 !== take.sha256)
    throw new Error(
      `take ${shot.id}/${takeId} already exists with different media; use a new take ID`,
    );
  if (!isImage && path.join(root, target) !== playable) {
    const output = path.join(root, target);
    await mkdir(path.dirname(output), { recursive: true });
    await copyFile(playable, output, constants.COPYFILE_EXCL).catch(
      async (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST" || (await hashFile(output)) !== digest)
          throw error;
      },
    );
  }
  index.takes = [...index.takes.filter((item) => item !== previous), take];
  await writeJson(root, TAKE_PATH, index);
  return take;
}
export async function importTakes(
  root: string,
  plan: ShotPlan,
  index: TakeIndex,
  manifest: string,
) {
  const input = object(await readJson(root, manifest));
  if (input.version !== 1 || !Array.isArray(input.takes))
    throw new Error("import needs version 1 and a takes array");
  for (const raw of input.takes) {
    const take = await registerTake(root, plan, index, raw);
    console.log(`${take.shot}/${take.id}: ${take.status} (${take.file})`);
  }
}

function windowFor(take: ClipTake, shot: Shot, fps: number) {
  const length = frames(shot.duration, fps) / fps;
  if (length <= 0 || take.range.end - take.range.start + 0.00001 < length)
    return;
  const start = take.keep
    ? Math.max(take.range.start, take.keep.end - length)
    : take.range.start;
  const end = start + length;
  if (
    (take.keep && start > take.keep.start + 0.00001) ||
    end > take.range.end + 0.00001
  )
    return;
  return { start, end };
}

export async function compileShots(
  root: string,
  plan: ShotPlan,
  index: TakeIndex,
  only: string[],
  animatic: boolean,
) {
  const missing: string[] = [];
  const previewOnly: string[] = [];
  const chosen = new Map<
    string,
    { take: ClipTake; start: number; end: number; alternatives: ClipTake[] }
  >();
  const scenes = new Set(
    plan.shots
      .filter((shot) => !only.length || only.includes(shot.scene))
      .map((shot) => shot.scene),
  );
  for (const key of only)
    if (!scenes.has(key)) throw new Error(`unknown scene: ${key}`);
  if (
    only.length &&
    plan.soundtrack &&
    scenes.size !== new Set(plan.shots.map((shot) => shot.scene)).size
  )
    throw new Error(
      "use a shot plan with a soundtrack specific to the selected scenes",
    );
  const requested = plan.shots.filter((shot) => scenes.has(shot.scene));
  for (const shot of requested) {
    const candidates = index.takes
      .filter((take) => take.shot === shot.id)
      .reverse();
    const fits = candidates.flatMap((take) => {
      const window = windowFor(take, shot, plan.fps);
      return window ? [{ take, ...window }] : [];
    });
    const approved = fits.filter(
      ({ take }) =>
        take.status === "approved" && !(shot.motion && take.kind === "still"),
    );
    let selected = approved[0];
    if (!selected && animatic)
      selected = fits.find(({ take }) => take.status === "animatic");
    if (!selected) {
      if (shot.required || !shot.insert) missing.push(shot.id);
      continue;
    }
    const alternatives = approved.slice(1, 8).map((option) => option.take);
    for (const take of [selected.take, ...alternatives]) {
      const source = await projectFile(root, take.file);
      if ((await hashFile(source)) !== take.sha256)
        throw new Error(`take changed: ${shot.id}/${take.id}`);
    }
    if (selected.take.status === "animatic") previewOnly.push(shot.id);
    console.log(
      `Select ${shot.id}/${selected.take.id} (${selected.take.status})`,
    );
    chosen.set(shot.id, { ...selected, alternatives });
  }
  if (missing.length)
    throw new Error(
      `missing approved footage covering the edit: ${missing.join(", ")}`,
    );
  const cuts = requested
    .filter((shot) => !shot.insert)
    .map((shot) => {
      const selected = chosen.get(shot.id)!;
      const inserts = requested.filter(
        (insert) => insert.insert?.over === shot.id && chosen.has(insert.id),
      );
      if (inserts.length > 1)
        throw new Error(
          `${shot.id}: split the primary cut for multiple inserts`,
        );
      const insert = inserts[0];
      const broll = insert ? chosen.get(insert.id) : undefined;
      if (
        insert?.insert &&
        broll &&
        insert.insert.at + broll.end - broll.start >
          selected.end - selected.start + 0.00001
      )
        throw new Error(`${insert.id} extends beyond ${shot.id}`);
      return {
        id: shot.id,
        brief: shot.brief,
        takes: [selected.take, ...selected.alternatives].map((take) => ({
          file: take.file,
          available: take.range,
          ...(take.keep ? { keep: take.keep } : {}),
        })),
        start: selected.start,
        end: selected.end,
        locked: !!plan.soundtrack,
        ...(broll && insert?.insert
          ? {
              broll: {
                file: broll.take.file,
                start: broll.start,
                duration: broll.end - broll.start,
                at: insert.insert.at,
              },
            }
          : {}),
      };
    });
  if (!cuts.length) throw new Error("no primary shots");
  return {
    version: 1,
    width: plan.width,
    height: plan.height,
    fps: plan.fps,
    ...(plan.fit ? { fit: plan.fit } : {}),
    cuts,
    ...(plan.soundtrack ? { soundtrack: plan.soundtrack } : {}),
    ...(plan.music ? { music: plan.music } : {}),
    ...(previewOnly.length ? { previewOnly } : {}),
  };
}
