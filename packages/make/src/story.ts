import {
  resolveImageStyle,
  stylePromptSuffix,
  type ParsedArticle,
} from "@video/draft";
import { quoteCount, segmentsFor } from "./voice-cast.js";

export interface StoryLine {
  speaker: string;
  voice: string;
  text: string;
  pauseAfter?: number;
}
export interface StoryShot {
  id: string;
  prompt: string;
  lines: StoryLine[];
}

/** One offline plan for the review sheet, dry-run, image cache and live TTS.
 * Changes attach to stable scene IDs, never to an array offset. */
export function planStory(article: ParsedArticle): StoryShot[] | undefined {
  const f = article.frontmatter,
    story = f.story;
  if (!story) return;
  const ids = new Set(article.scenes.map((s) => s.id));
  if (ids.size !== article.scenes.length)
    throw new Error("story: duplicate scene id");
  const looks = new Map<string, string>();
  for (const [role, r] of Object.entries(story.roles)) {
    if (role === "narrator") throw new Error("story: narrator is reserved");
    if (r.look) looks.set(role, r.look);
    for (const id of Object.keys(r.changes ?? {}))
      if (!ids.has(id))
        throw new Error(`story: unknown change point ${role}/${id}`);
  }
  const suffix = stylePromptSuffix(resolveImageStyle(f.image_style));
  return article.scenes.map((s) => {
    for (const [role, r] of Object.entries(story.roles)) {
      const look = r.changes?.[s.id];
      if (typeof look === "string") looks.set(role, look);
    }
    const anchors = (s.on_screen ?? []).map((id) => {
      const look = looks.get(id);
      if (!look) throw new Error(`${s.id}: missing look for ${id}`);
      return id + " — " + look;
    });
    const prompt = [f.setting, story.art, s.visual, ...anchors, suffix]
      .filter(Boolean)
      .join("\n");
    if (prompt.length > 1450)
      throw new Error(s.id + ": story prompt exceeds 1450 characters");
    const speakers = s.speakers ?? [];
    if (quoteCount(s.narration) !== speakers.length)
      throw new Error(
        s.id +
          ": speakers must match each quote in order (use narrator for quoted prose)",
      );
    const roles: Record<number, string> = {};
    speakers.forEach((role, i) => {
      if (role !== "narrator" && !story.roles[role]?.voice)
        throw new Error(`${s.id}: missing voice for ${role}`);
      roles[i] = role;
    });
    const lines: StoryLine[] = segmentsFor(s.narration, roles).map((line) => ({
      ...line,
      voice:
        line.speaker === "narrator"
          ? f.voice
          : story.roles[line.speaker]!.voice!,
    }));
    for (const { after, seconds } of s.pauses ?? []) {
      const matches = lines.filter((l) => l.text.includes(after));
      const hit = matches[0];
      if (
        !hit ||
        matches.length !== 1 ||
        hit.text.indexOf(after) !== hit.text.lastIndexOf(after)
      )
        throw new Error(s.id + ": pause must match a unique phrase: " + after);
      const pos = hit.text.indexOf(after) + after.length;
      const next = hit.text.slice(pos).trim();
      if (next) lines.splice(lines.indexOf(hit) + 1, 0, { ...hit, text: next });
      else if (hit === lines.at(-1) || hit.pauseAfter)
        throw new Error(
          s.id + ": invalid pause boundary; use hold_after_sec at the end",
        );
      hit.text = hit.text.slice(0, pos);
      hit.pauseAfter = seconds;
    }
    if (!lines.length) throw new Error(s.id + ": empty story speech");
    return { id: s.id, prompt, lines };
  });
}
