import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseArticle } from "@video/draft";

import {
  analyzeVoiceCast,
  applyVoiceCastRewrite,
  decideVoiceCast,
  quoteCount,
  rewriteReportedSpeech,
  segmentsFor,
  type VoiceCastAnalysis,
} from "./voice-cast.js";

const narrator = {
  provider: "minimax" as const,
  voice: "Chinese (Mandarin)_Male_Announcer",
};

const twoRoles: VoiceCastAnalysis = {
  roles: [
    { id: "twenty", name: "二十元券", gender: "male", tone: "steady" },
    { id: "mike", name: "迈克", gender: "male", tone: "gruff" },
  ],
  quotes: [
    { scene: "scene_4", index: 0, role: "twenty" },
    { scene: "scene_9", index: 0, role: "mike" },
  ],
  reported: [],
};

const scenes = [
  { id: "scene_4", narration: "头顶那张说：“老杰克要大闹一场。”" },
  { id: "scene_9", narration: "迈克说：“收。”" },
];

describe("decideVoiceCast", () => {
  it("goes multi-voice when two roles each own a quoted line", () => {
    const d = decideVoiceCast({
      scenes,
      analysis: twoRoles,
      language: "zh-CN",
      narrator,
    });

    expect(d.mode).toBe("multi");
    expect(d.dialogue).toEqual({
      scene_4: { 0: "twenty" },
      scene_9: { 0: "mike" },
    });
    expect(d.narrator).toEqual(narrator);
    expect(d.cast.twenty?.voice).toBe("zh-CN-YunjianNeural");
    expect(d.cast.twenty?.rate).toBe("-4%");
    expect(d.cast.mike?.voice).toBe("zh-CN-YunyangNeural");
    expect(d.cast.mike?.rate).toBe("+4%");
  });
});

describe("decideVoiceCast — the two-role threshold", () => {
  it("stays single-voiced when only one role speaks", () => {
    const oneRole: VoiceCastAnalysis = {
      ...twoRoles,
      quotes: [
        { scene: "scene_4", index: 0, role: "twenty" },
        { scene: "scene_9", index: 0, role: "twenty" },
      ],
    };
    const d = decideVoiceCast({
      scenes,
      analysis: oneRole,
      language: "zh-CN",
      narrator,
    });

    expect(d.mode).toBe("single");
    expect(d.cast).toEqual({});
    expect(d.reason).toMatch(/1 speaking role/);
  });

  it("drops attributions the article cannot back: unknown scene, out-of-range index, undeclared role", () => {
    const sloppy: VoiceCastAnalysis = {
      ...twoRoles,
      quotes: [
        { scene: "scene_99", index: 0, role: "twenty" },
        { scene: "scene_4", index: 3, role: "twenty" },
        { scene: "scene_9", index: 0, role: "narrator" },
      ],
    };
    const d = decideVoiceCast({
      scenes,
      analysis: sloppy,
      language: "zh-CN",
      narrator,
    });

    expect(d.mode).toBe("single");
    expect(d.dialogue).toEqual({});
  });
});

describe("assignVoices", () => {
  it("casts English women and men from separate lists, never the narrator's voice", () => {
    const d = decideVoiceCast({
      scenes,
      analysis: {
        roles: [
          { id: "woman", name: "the woman", gender: "female", tone: "weary" },
          {
            id: "one",
            name: "the one-dollar bill",
            gender: "male",
            tone: "bright",
          },
        ],
        quotes: [
          { scene: "scene_4", index: 0, role: "woman" },
          { scene: "scene_9", index: 0, role: "one" },
        ],
        reported: [],
      },
      language: "en-US",
      narrator: { provider: "edge", voice: "en-US-ChristopherNeural" },
    });

    expect(d.mode).toBe("multi");
    expect(d.cast).toEqual({
      woman: { voice: "en-US-AvaNeural", rate: "-8%" },
      one: { voice: "en-US-AndrewNeural", rate: "+2%" },
    });
  });
});

describe("decideVoiceCast — the bible's casting wins", () => {
  it("an exact id match wins over an earlier entry's loose name match", () => {
    // tidball is declared first under the loose name 鲍勃; the role whose
    // name is 鲍勃·蒂德尔 CONTAINS it. The exact id pass must win, or
    // 多德森's role reads with tidball's voice.
    const declared = [
      {
        id: "tidball",
        name: "鲍勃",
        voice: {
          voice: "Chinese (Mandarin)_Unrestrained_Young_Man",
          rate: "+2%",
          provider: "minimax",
        },
      },
      {
        id: "dodson",
        name: "鲍勃·蒂德尔",
        voice: {
          voice: "Chinese (Mandarin)_Stubborn_Friend",
          rate: "+0%",
          provider: "minimax",
        },
      },
    ];
    const analysis: VoiceCastAnalysis = {
      roles: [
        { id: "dodson", name: "鲍勃·蒂德尔", gender: "male", tone: "steady" },
        { id: "tidball", name: "鲍勃", gender: "male", tone: "bright" },
      ],
      quotes: [
        { scene: "scene_4", index: 0, role: "dodson" },
        { scene: "scene_9", index: 0, role: "tidball" },
      ],
      reported: [],
    };
    const d = decideVoiceCast({
      scenes,
      analysis,
      language: "zh-CN",
      narrator,
      declared,
    });
    expect(d.mode).toBe("multi");
    expect(d.cast.dodson?.voice).toBe("Chinese (Mandarin)_Stubborn_Friend");
    expect(d.cast.tidball?.voice).toBe(
      "Chinese (Mandarin)_Unrestrained_Young_Man",
    );
  });

  // Roads-we-take shape: the article's cast binds Dodson to a bible
  // profile whose voice block pins a MiniMax zh voice.
  const declared = [
    {
      id: "dodson",
      name: "多德森",
      voice: {
        voice: "Chinese (Mandarin)_Stubborn_Friend",
        rate: "+0%",
        provider: "minimax",
      },
    },
    {
      id: "tidball",
      name: "鲍勃·蒂德尔",
      voice: {
        voice: "Chinese (Mandarin)_Unrestrained_Young_Man",
        rate: "+2%",
        provider: "minimax",
      },
    },
  ];

  it("replaces a matched role's auto voice with the bible's casting", () => {
    const analysis: VoiceCastAnalysis = {
      roles: [
        { id: "dodson", name: "多德森", gender: "male", tone: "steady" },
        { id: "mike", name: "迈克", gender: "male", tone: "gruff" },
      ],
      quotes: [
        { scene: "scene_4", index: 0, role: "dodson" },
        { scene: "scene_9", index: 0, role: "mike" },
      ],
      reported: [],
    };
    const d = decideVoiceCast({
      scenes,
      analysis,
      language: "zh-CN",
      narrator,
      declared,
    });

    expect(d.cast.dodson).toEqual({
      voice: "Chinese (Mandarin)_Stubborn_Friend",
      rate: "+0%",
      provider: "minimax",
    });
    // A role the bible left uncast still draws from the auto list.
    expect(d.cast.mike?.voice).toBe("zh-CN-YunyangNeural");
  });

  it("matches by name when the analyzer invents its own role id", () => {
    const analysis: VoiceCastAnalysis = {
      roles: [
        { id: "shark", name: "多德森", gender: "male", tone: "steady" },
        { id: "partner", name: "鲍勃", gender: "male", tone: "bright" },
      ],
      quotes: [
        { scene: "scene_4", index: 0, role: "shark" },
        { scene: "scene_9", index: 0, role: "partner" },
      ],
      reported: [],
    };
    const d = decideVoiceCast({
      scenes,
      analysis,
      language: "zh-CN",
      narrator,
      declared,
    });

    // "shark" matches the declared id; "partner" only matches 鲍勃·蒂德尔
    // loosely — the middle dot and the surname must not break the join.
    expect(d.cast.shark?.voice).toBe("Chinese (Mandarin)_Stubborn_Friend");
    expect(d.cast.partner?.voice).toBe(
      "Chinese (Mandarin)_Unrestrained_Young_Man",
    );
  });

  it("keeps the auto list untouched when nothing matches", () => {
    const d = decideVoiceCast({
      scenes,
      analysis: twoRoles,
      language: "zh-CN",
      narrator,
      declared,
    });

    expect(d.cast.twenty?.voice).toBe("zh-CN-YunjianNeural");
    expect(d.cast.mike?.voice).toBe("zh-CN-YunyangNeural");
  });
});

describe("segmentsFor", () => {
  it("splits a narration into narrator and role segments, quote marks stripped", () => {
    const segs = segmentsFor(
      "头顶那张说：“老杰克要大闹一场。”脏钱，是流行词。",
      { 0: "twenty" },
    );

    expect(segs).toEqual([
      { speaker: "narrator", text: "头顶那张说：" },
      { speaker: "twenty", text: "老杰克要大闹一场。" },
      { speaker: "narrator", text: "脏钱，是流行词。" },
    ]);
  });

  it("never hands a dangling quote mark to the synthesizer (Edge returns no audio for it)", () => {
    const segs = segmentsFor('He said, "Take it."', { 0: "old_jack" });

    expect(segs.map((s) => s.text)).toEqual(["He said,", "Take it."]);
    expect(segs.every((s) => !/["“”]/.test(s.text))).toBe(true);
  });

  // 2026-12-12: Edge TTS returns NO audio for a curly apostrophe (’)
  // — it accepts a straight one. Dialogue kept close to the original
  // O. Henry prose is full of them (God’s, can’t, ’em), and one such
  // segment failed the whole dub pass.
  it("normalizes curly apostrophes to straight ones for Edge", () => {
    const segs = segmentsFor(
      "It’s the work of a master — bold and fine and true.",
      {},
    );
    expect(segs).toHaveLength(1);
    expect(segs[0]!.text).toContain("It's the work");
    expect(segs.every((s) => !/’/.test(s.text))).toBe(true);
  });
});

describe("analyzeVoiceCast", () => {
  const reply = JSON.stringify({
    roles: [{ id: "twenty", name: "二十元券", gender: "male", tone: "steady" }],
    quotes: [{ scene: "scene_4", index: 0, role: "twenty" }],
    reported: [{ scene: "scene_9", role: "mike", quote: "收。" }],
  });

  it("numbers every quoted line for the model and returns its JSON", async () => {
    const asked: string[] = [];
    const chat = async (messages: { content: string }[]) => {
      asked.push(messages.map((m) => m.content).join("\n"));
      return "```json\n" + reply + "\n```";
    };

    const a = await analyzeVoiceCast({ scenes, language: "zh-CN", chat });

    expect(a).toEqual(JSON.parse(reply));
    expect(asked[0]).toContain("scene_4");
    expect(asked[0]).toContain("quote[0]");
    expect(asked[0]).toContain("zh-CN");
    expect(asked[0]).toContain("invent short ascii ids");
  });

  it("hands the film's declared cast to the model so quotes attribute to those ids", async () => {
    const asked: string[] = [];
    const chat = async (messages: { content: string }[]) => {
      asked.push(messages.map((m) => m.content).join("\n"));
      return "```json\n" + reply + "\n```";
    };

    await analyzeVoiceCast({
      scenes,
      language: "zh-CN",
      chat,
      declared: [
        { id: "dodson", name: "多德森", voice: undefined },
        { id: "tidball", name: "鲍勃·蒂德尔", voice: undefined },
      ],
    });

    expect(asked[0]).toContain("dodson — 多德森");
    expect(asked[0]).toContain("tidball — 鲍勃·蒂德尔");
    expect(asked[0]).not.toContain("invent short ascii ids");
  });

  it("returns null when the reply is not the expected JSON, so the film stays single-voiced", async () => {
    const a = await analyzeVoiceCast({
      scenes,
      language: "zh-CN",
      chat: async () => "Two voices would be nice here.",
    });

    expect(a).toBeNull();
  });
});

describe("rewriteReportedSpeech", () => {
  const reportedScenes = [
    { id: "scene_9", narration: "老杰克把它揭下来，递给她，说这是一张脏钞。" },
  ];
  const reported = [
    { scene: "scene_9", role: "old_jack", quote: "这是一张脏钞。" },
  ];

  it("turns a reported line into a quoted one and attributes it to the speaker", async () => {
    const chat = async () => "老杰克把它揭下来，递给她：“这是一张脏钞。”";

    const r = await rewriteReportedSpeech({
      scenes: reportedScenes,
      reported,
      language: "zh-CN",
      chat,
    });

    expect(r).toEqual({
      scene_9: {
        narration: "老杰克把它揭下来，递给她：“这是一张脏钞。”",
        role: "old_jack",
        index: 0,
      },
    });
  });

  it("rejects a rewrite that adds no quote or balloons the narration", async () => {
    const noQuote = await rewriteReportedSpeech({
      scenes: reportedScenes,
      reported,
      language: "zh-CN",
      chat: async () => "老杰克把它揭下来，递给她，说这是一张脏钞。",
    });
    const balloon = await rewriteReportedSpeech({
      scenes: reportedScenes,
      reported,
      language: "zh-CN",
      chat: async () => `他说：“这是一张脏钞。”${"很久很久以后，".repeat(60)}`,
    });

    expect(noQuote).toEqual({});
    expect(balloon).toEqual({});
  });
});

describe("applyVoiceCastRewrite", () => {
  it("rewrites the narration lines in article.md and keeps a backup of the original", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "voice-cast-"));
    const articlePath = path.join(dir, "article.md");
    const original = [
      "---",
      "project: t",
      "language: zh-CN",
      "duration_target_sec: 60",
      "voice: v",
      "---",
      "## Scenes",
      "",
      "```yaml",
      "scenes:",
      "  - id: scene_9",
      "    duration: 8",
      "    caption: c9",
      "    visual: v9",
      "    narration: |",
      "      老杰克把它揭下来，递给她，说这是一张脏钞。",
      "  - id: scene_10",
      "    duration: 5",
      "    caption: c10",
      "    visual: v10",
      "    narration: |",
      "      别的，一个字也不肯再讲。",
      "```",
      "",
    ].join("\n");
    await writeFile(articlePath, original, "utf8");

    const scenes = await applyVoiceCastRewrite(dir, parseArticle(original), {
      scene_9: "老杰克把它揭下来，递给她：“这是一张脏钞。”",
    });

    expect(await readFile(path.join(dir, "article.md.bak"), "utf8")).toBe(
      original,
    );
    expect(scenes.map(({ id, narration }) => ({ id, narration }))).toEqual([
      {
        id: "scene_9",
        narration: "老杰克把它揭下来，递给她：“这是一张脏钞。”\n",
      },
      { id: "scene_10", narration: "别的，一个字也不肯再讲。\n" },
    ]);
  });
});

describe("analyzeVoiceCast — reasoning models", () => {
  it("reads the JSON that follows a <think> block (MiniMax-M3 thinks before it answers)", async () => {
    const a = await analyzeVoiceCast({
      scenes,
      language: "zh-CN",
      chat: async () =>
        "<think>scene 4's {quote} belongs to the twenty… I will answer now.</think>\n" +
        JSON.stringify({
          roles: [{ id: "twenty", name: "二十元券", gender: "male" }],
          quotes: [{ scene: "scene_4", index: 0, role: "twenty" }],
          reported: [],
        }),
    });

    expect(a?.quotes).toEqual([{ scene: "scene_4", index: 0, role: "twenty" }]);
  });
});

// PR 07 (production acceptance): 《雨钱》 marks its spoken lines with
// the CJK corner brackets. The parser only knew “ ” and " ", so both
// lines counted as zero quoted lines and the sample degraded to a
// single narrator.
describe("quoted lines in Chinese corner brackets", () => {
  it("counts 「」 and 『』 as quoted lines", () => {
    expect(quoteCount("他说：「你来了。」")).toBe(1);
    expect(quoteCount("她答：『我不去。』")).toBe(1);
    expect(quoteCount("「甲」和「乙」")).toBe(2);
    expect(quoteCount("没有引号的旁白。")).toBe(0);
  });

  it("splits the narration into the speaker's line without the marks", () => {
    const segments = segmentsFor("他说：「你来了。」然后走开了。", {
      0: "老生",
    });
    expect(segments).toEqual([
      { speaker: "narrator", text: "他说：" },
      { speaker: "老生", text: "你来了。" },
      { speaker: "narrator", text: "然后走开了。" },
    ]);
  });
});
