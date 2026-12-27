import { describe, expect, it } from "vitest";
import {
  buildCaptionCues,
  CAPTION_BLOCK_MAX_LINES,
  captionBlockLineCount,
  MAX_CAPTION_LINES,
  wrapText,
} from "./captions.js";

describe("wrapText (CJK-aware, unit = 1 zh char)", () => {
  it("short zh text stays one line", () => {
    expect(wrapText("AI 思维链有什么用？", 24)).toEqual([
      "AI 思维链有什么用？",
    ]);
  });

  it("wraps 60 zh chars into 3 lines of <= 24", () => {
    const text = "一".repeat(60);
    const lines = wrapText(text, 24);
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(24);
  });

  it("breaks at spaces for latin and counts ascii as half-width", () => {
    const lines = wrapText("AI Agent 为什么需要 Memory 机制来保持上下文", 8);
    for (const line of lines) {
      const units = [...line]
        .map((c) => (/[\u4e00-\u9fff\uff00-\uffef]/.test(c) ? 1 : 0.5))
        .reduce((a, b) => a + b, 0);
      expect(units).toBeLessThanOrEqual(8);
    }
    expect(lines.join(" ")).toContain("Memory");
  });

  it("hard-breaks unbreakable CJK runs at the limit", () => {
    const lines = wrapText("字".repeat(30), 24);
    expect(lines).toEqual(["字".repeat(24), "字".repeat(6)]);
  });
});

describe("buildCaptionCues (CS-07)", () => {
  const narration =
    "公元六二六年七月二日清晨，长安城刚刚苏醒，宫城北门玄武门外响起急促的马蹄声。" +
    "三十多名骑兵如鬼魅般冲出，直扑太子与齐王的队伍。" +
    "几十分钟后，大唐帝国的两位皇子当场殒命。";

  it("splits a long narration into several cues", () => {
    expect(buildCaptionCues(narration, 20).length).toBeGreaterThan(1);
  });

  it("never stacks more than two lines in any cue", () => {
    for (const cue of buildCaptionCues(narration, 20)) {
      expect(cue.lines.length).toBeLessThanOrEqual(MAX_CAPTION_LINES);
    }
  });

  it("covers the whole scene: first cue at 0, last ends at the duration", () => {
    const cues = buildCaptionCues(narration, 20);
    expect(cues[0]?.startSec).toBe(0);
    expect(cues[cues.length - 1]?.endSec).toBeCloseTo(20, 6);
  });

  it("never splits an English word across cues (Latin cut at token boundaries)", () => {
    // The oversize fallback used to cut at raw characters: "…structure,
    // technolo" / "gy, and identity…" — seen in the 军种与兵种 en-US
    // SRT, 2026-11-04. English must cut at word boundaries; Chinese
    // (character tokens) keeps the old cut points.
    const en =
      "See this clearly, and what you see is no longer just style, but how mission, " +
      "structure, technology, and identity shaped the organization, step by step, " +
      "into what it is today.";
    const joined = buildCaptionCues(en, 10.7)
      .map((c) => c.lines.join(" "))
      .join(" ");
    expect(joined).not.toMatch(/technolo\s*$/m);
    expect(joined).toContain("technology, and identity");
    // every cue stays within the two-line budget
    for (const cue of buildCaptionCues(en, 10.7)) {
      expect(cue.lines.length).toBeLessThanOrEqual(MAX_CAPTION_LINES);
    }
  });

  it("is continuous and monotonic — no gaps, no overlaps, no reordering", () => {
    const cues = buildCaptionCues(narration, 20);
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i]!;
      expect(cue.endSec).toBeGreaterThan(cue.startSec);
      const next = cues[i + 1];
      if (next) expect(cue.endSec).toBeCloseTo(next.startSec, 9);
    }
  });

  it("loses no text — every character survives into some cue", () => {
    const rejoined = buildCaptionCues(narration, 20)
      .flatMap((c) => c.lines)
      .join("")
      .replace(/\s/g, "");
    expect(rejoined).toBe(narration.replace(/\s/g, ""));
  });

  it("splits a punctuation-free run instead of truncating it", () => {
    const long = "一".repeat(200);
    const cues = buildCaptionCues(long, 30);
    expect(cues.length).toBeGreaterThan(1);
    expect(cues.flatMap((c) => c.lines).join("")).toHaveLength(200);
  });

  it("gives longer cues proportionally more time", () => {
    const cues = buildCaptionCues(
      "短。".repeat(2) + "长".repeat(60) + "。",
      30,
    );
    const spans = cues.map((c) => c.endSec - c.startSec);
    expect(spans[spans.length - 1]!).toBeGreaterThan(spans[0]!);
  });

  it("returns nothing for empty text or a non-positive duration", () => {
    expect(buildCaptionCues("", 10)).toEqual([]);
    expect(buildCaptionCues("   ", 10)).toEqual([]);
    expect(buildCaptionCues("有文字。", 0)).toEqual([]);
  });

  describe("markers option (yellow highlighter)", () => {
    it("attaches markers to every cue when supplied", () => {
      const cues = buildCaptionCues(
        "总体叙述。重要短语出现在这里。另一句带有重要短语的尾句。".repeat(3),
        60,
        { markers: ["重要短语"] },
      );
      expect(cues.length).toBeGreaterThan(1);
      for (const cue of cues) expect(cue.markers).toEqual(["重要短语"]);
    });

    it("omits the markers field when no markers are supplied", () => {
      const cues = buildCaptionCues("普通叙述，没有高亮。", 10);
      for (const cue of cues) expect(cue.markers).toBeUndefined();
    });

    it("treats empty-marker as no markers (renderer skips the highlight pass)", () => {
      const cues = buildCaptionCues("叙述带空 marker。", 10, { markers: [] });
      for (const cue of cues) expect(cue.markers).toBeUndefined();
    });

    it("does not mutate the caller's markers array", () => {
      const input = ["词A", "词B"];
      buildCaptionCues("词A与词B的对比。".repeat(3), 30, { markers: input });
      expect(input).toEqual(["词A", "词B"]);
    });
  });

  it("keeps an English narration whole when it wraps past two lines", () => {
    // Regression (2026-11-15): the wrap is greedy at word boundaries,
    // so a group that exactly fills the unit budget can still need a
    // third line. Slicing the wrap to two lines DROPPED that tail —
    // 19 of the 40 scenes of an en-US film lost subtitle text. The
    // extra lines become their own cue now.
    const narration =
      "December 1907, the U.S. Army posted a request for aircraft proposals. " +
      "Acceptance had just three requirements: carry two people, stay aloft for one hour.";
    const cues = buildCaptionCues(narration, 12);
    const rejoined = cues
      .flatMap((c) => c.lines)
      .join("")
      .replace(/\s/g, "");
    expect(rejoined).toBe(narration.replace(/\s/g, ""));
  });

  it("keeps every cue within the two-line limit while keeping the text", () => {
    const narration =
      "December 1907, the U.S. Army posted a request for aircraft proposals. " +
      "Acceptance had just three requirements: carry two people, stay aloft for one hour.";
    const cues = buildCaptionCues(narration, 12);
    for (const cue of cues) {
      expect(cue.lines.length).toBeLessThanOrEqual(2);
    }
  });

  it("splits the overflow into its own cue instead of clipping it", () => {
    const narration = "a".repeat(300);
    const cues = buildCaptionCues(narration, 20);
    expect(cues.length).toBeGreaterThan(1);
    expect(cues.flatMap((c) => c.lines).join("")).toHaveLength(300);
  });
});

describe("captionBlockLineCount (scene caption safe area)", () => {
  it("counts the lines a scene narration wraps to", () => {
    // 4 lines x 24 units = 96 zh units is the scene budget; a Latin
    // scene fits it at ~192 characters.
    expect(captionBlockLineCount("字".repeat(96))).toBe(4);
    expect(captionBlockLineCount("字".repeat(97))).toBe(5);
    expect(captionBlockLineCount("a".repeat(192))).toBe(4);
    expect(captionBlockLineCount("a".repeat(193))).toBe(5);
  });
});

describe("a long narration is a caption matter, not a length limit", () => {
  // The film whose English edition lost two thirds of its narration to
  // the whole-scene block rule (2026-12-26): ~100 English words, or 188
  // Chinese characters, for a 42-second scene. Both run past
  // CAPTION_BLOCK_MAX_LINES, and both render: the renderer shows one
  // timed cue at a time and splits instead of clipping.
  const longEn =
    "Sounds bad, but it is good news. To film the blast in Oppenheimer, Nolan used no computer effects: he lit real fire on the set, real gasoline, real explosives. In a 2023 interview on NPR he said what a computer makes is a bit safe, a bit anodyne. On this scale he was adding weight to a scene. The valuation study had a second half: people who first saw an AI-labelled painting, then a human one, rated the human painting higher for creativity. At least side by side, AI did not push the human down; being made by a person shone brighter.";
  const longZh =
    "听起来是坏消息，其实是好消息。诺兰拍《奥本海默》里的核爆，不用电脑特效，在片场点真火：真汽油，真炸药。他 2023 年接受美国国家公共电台采访时说，电脑做出来的东西「有点安全，有点温吞」。按这杆秤看，他是在给一场戏加码。刚才那项估价实验还有后半段：先看一幅「AI 画的」，再看一幅「人画的」，人们会给后者打出更高的创造力分。至少并排比较的时候，AI 没有压低人：「是人做的」反而更亮。";

  it.each([
    ["English", longEn],
    ["Chinese", longZh],
  ])("%s past the block rule still builds bounded, lossless cues", (_lang, text) => {
    expect(captionBlockLineCount(text)).toBeGreaterThan(CAPTION_BLOCK_MAX_LINES);
    const cues = buildCaptionCues(text, 42);
    expect(cues.length).toBeGreaterThan(1);
    for (const cue of cues) {
      expect(cue.lines.length).toBeLessThanOrEqual(MAX_CAPTION_LINES);
    }
    expect(cues.flatMap((c) => c.lines).join("").replace(/\s/gu, "")).toBe(
      text.replace(/\s/gu, ""),
    );
  });
});
