import { describe, expect, it } from "vitest";
import {
  CHANNEL_PROFILES,
  channelDraftBlock,
  channelReviewBlock,
  resolveChannelProfile,
  withChannelBlock,
} from "./channel-profile.js";
import { SYSTEM_PROMPT, buildMessages } from "./prompt.js";
import {
  ARTICLE_REVIEW_SYSTEM_PROMPT,
  buildArticleReviewMessages,
} from "./article-review.js";

const base = {
  topic: "玄武门",
  audience: "general",
  language: "zh-CN" as const,
  duration: 300,
};

describe("resolveChannelProfile", () => {
  it("resolves the registered profile", () => {
    expect(resolveChannelProfile("chinese-storybook")).toBe(
      "chinese-storybook",
    );
  });

  it("returns undefined for a typo, an unknown name, or nothing", () => {
    expect(resolveChannelProfile("chinese_storybook")).toBeUndefined();
    expect(resolveChannelProfile("chinese storybook")).toBeUndefined();
    expect(resolveChannelProfile(undefined)).toBeUndefined();
    expect(resolveChannelProfile(null)).toBeUndefined();
  });

  it("lists every profile it can resolve", () => {
    for (const p of CHANNEL_PROFILES) {
      expect(resolveChannelProfile(p)).toBe(p);
    }
  });
});

describe("profile blocks", () => {
  it("are undefined when the profile is off or unrecognised", () => {
    for (const value of [undefined, null, "", "nope"]) {
      expect(channelDraftBlock(value)).toBeUndefined();
      expect(channelReviewBlock(value)).toBeUndefined();
    }
  });

  it("carry the pacing targets CS-03 requires", () => {
    const draft = channelDraftBlock("chinese-storybook");
    expect(draft).toBeTruthy();
    expect(draft).toContain("220");
    expect(draft).toContain("240");
    expect(draft).toContain("55");
    expect(draft).toContain("70");
  });

  it("tell the drafter to relay dialogue instead of staging it", () => {
    const draft = channelDraftBlock("chinese-storybook") ?? "";
    expect(draft).toMatch(/relay/i);
    expect(draft).toMatch(/never write a character's words as quoted speech/i);
  });

  it("keep the single-film narrative arc", () => {
    const draft = channelDraftBlock("chinese-storybook") ?? "";
    for (const beat of ["悬念", "背景", "局势", "选择", "回扣开场"]) {
      expect(draft).toContain(beat);
    }
  });

  it("carry the seven plot engines and the commitment rule", () => {
    const draft = channelDraftBlock("chinese-storybook") ?? "";
    for (const engine of [
      "斩妖除魔",
      "从穷困到富有",
      "探寻",
      "远行与回归",
      "喜剧",
      "悲剧",
      "重生",
    ]) {
      expect(draft).toContain(engine);
    }
    expect(draft).toMatch(/pick ONE primary engine/i);
    expect(draft).toContain("Where is the dip");
  });

  it("forbid the machine-prose markers in the drafter block", () => {
    const draft = channelDraftBlock("chinese-storybook") ?? "";
    expect(draft).toContain("不写 AI 腔");
    for (const phrase of [
      "综上所述",
      "值得注意的是",
      "让我们一起",
      "赋能",
      "闭环",
      "痛点",
      "众所周知",
    ]) {
      expect(draft).toContain(phrase);
    }
    expect(draft).toMatch(/长短交错/);
    expect(draft).toMatch(/never invent a first-hand experience/i);
    expect(draft).toMatch(/End on the last concrete thing/i);
  });

  it("give the judge the machine-prose counts", () => {
    const review = channelReviewBlock("chinese-storybook") ?? "";
    expect(review).toContain("AI 腔");
    expect(review).toMatch(/banned phrases/i);
    expect(review).toMatch(/canned transitions/i);
    expect(review).toMatch(/even rhythm/i);
    expect(review).toMatch(/fabricated experience/i);
  });

  it("give the judge the pacing and dialogue checks", () => {
    const review = channelReviewBlock("chinese-storybook") ?? "";
    expect(review).toMatch(/delivery rate/i);
    expect(review).toMatch(/narration share/i);
    expect(review).toMatch(/stagey dialogue/i);
  });

  it("give the judge the uncommitted-engine check", () => {
    const review = channelReviewBlock("chinese-storybook") ?? "";
    expect(review).toMatch(/uncommitted engine/i);
    for (const engine of ["斩妖除魔", "重生", "悲剧"]) {
      expect(review).toContain(engine);
    }
  });
});

describe("software-architecture-series profile", () => {
  it("resolves the registered profile", () => {
    expect(resolveChannelProfile("software-architecture-series")).toBe(
      "software-architecture-series",
    );
  });

  it("pins the three standalone-opening laws in the drafter block", () => {
    const draft = channelDraftBlock("software-architecture-series") ?? "";
    expect(draft).toContain("standalone opening");
    expect(draft).toMatch(/concrete scene, not an abstract dichotomy/i);
    expect(draft).toMatch(/borrowed concept is defined in plain language/i);
    expect(draft).toMatch(/title's promise is discharged/i);
  });

  it("forbids cross-episode references in the drafter block", () => {
    const draft = channelDraftBlock("software-architecture-series") ?? "";
    expect(draft).toMatch(/上一集|another episode/i);
  });

  it("carries the pacing targets the series shares", () => {
    const draft = channelDraftBlock("software-architecture-series") ?? "";
    expect(draft).toContain("220");
    expect(draft).toContain("240");
    expect(draft).toContain("55");
    expect(draft).toContain("70");
    expect(draft).toContain("96");
  });

  it("gives the judge the standalone-ness checks", () => {
    const review = channelReviewBlock("software-architecture-series") ?? "";
    expect(review).toMatch(/abstract opening/i);
    expect(review).toMatch(/undefined borrowed concept/i);
    expect(review).toMatch(/cross-episode dependency/i);
    expect(review).toMatch(/premise discharge/i);
    expect(review).toContain("96");
  });

  it("gives the judge the machine-prose counts", () => {
    const review = channelReviewBlock("software-architecture-series") ?? "";
    expect(review).toContain("AI 腔");
    expect(review).toMatch(/banned phrases/i);
    expect(review).toMatch(/canned transitions/i);
    expect(review).toMatch(/even rhythm/i);
  });
});

describe("retention profile", () => {
  it("resolves the registered profile", () => {
    expect(resolveChannelProfile("retention")).toBe("retention");
  });

  it("pins the pay-first hook rule in the drafter block", () => {
    const draft = channelDraftBlock("retention") ?? "";
    expect(draft).toMatch(/前 5 秒即奖励/);
    expect(draft).toMatch(/first five seconds/i);
    expect(draft).toContain("今天我们来聊聊休息这个话题。");
    expect(draft).toMatch(/deliver\w*\s+it/i);
  });

  it("pins the open-loop rule in the drafter block", () => {
    const draft = channelDraftBlock("retention") ?? "";
    expect(draft).toMatch(/open loop/i);
    expect(draft).toContain("更多内容，敬请期待。");
    expect(draft).toMatch(/下支拆开讲|下一支回答它/);
    expect(draft).toMatch(/never cite an earlier episode/i);
  });

  it("keeps the film finite in the drafter block", () => {
    const draft = channelDraftBlock("retention") ?? "";
    expect(draft).toContain("有限性");
    expect(draft).toMatch(/closes its own arc/i);
  });

  it("gives the judge the hook and loop checks", () => {
    const review = channelReviewBlock("retention") ?? "";
    expect(review).toMatch(/abstract opening/i);
    expect(review).toMatch(/bridge scene/i);
    expect(review).toContain("vague loop");
    expect(review).toContain("missing loop");
    expect(review).toContain("unresolved arc");
    expect(review).toMatch(/forced elevation/i);
    expect(review).toMatch(/cross-episode dependency/i);
  });
});

describe("withChannelBlock", () => {
  it("returns the base byte-identical when the profile is off", () => {
    for (const kind of ["draft", "review"] as const) {
      expect(withChannelBlock("BASE", undefined, kind)).toBe("BASE");
      expect(withChannelBlock("BASE", "typo-profile", kind)).toBe("BASE");
    }
  });

  it("appends the block when the profile is on", () => {
    const out = withChannelBlock("BASE", "chinese-storybook", "draft");
    expect(out.startsWith("BASE\n\n")).toBe(true);
    expect(out).toContain("Channel profile");
  });
});

describe("buildMessages (CS-03)", () => {
  it("is byte-identical to SYSTEM_PROMPT without a profile", () => {
    expect(buildMessages(base)[0]?.content).toBe(SYSTEM_PROMPT);
    expect(buildMessages({ ...base, channelProfile: "typo" })[0]?.content).toBe(
      SYSTEM_PROMPT,
    );
  });

  it("adds the channel rules only when the profile is set", () => {
    const on = buildMessages({ ...base, channelProfile: "chinese-storybook" });
    expect(on[0]?.content.startsWith(SYSTEM_PROMPT)).toBe(true);
    expect(on[0]?.content).toContain("Channel profile: `chinese-storybook`");
  });

  it("leaves the user message untouched", () => {
    const off = buildMessages(base)[1]?.content;
    const on = buildMessages({
      ...base,
      channelProfile: "chinese-storybook",
    })[1]?.content;
    expect(on).toBe(off);
  });
});

describe("buildArticleReviewMessages (CS-03)", () => {
  it("is byte-identical to the bare judge prompt without a profile", () => {
    expect(buildArticleReviewMessages("# a")[0]?.content).toBe(
      ARTICLE_REVIEW_SYSTEM_PROMPT,
    );
  });

  it("adds the review criteria only when the profile is set", () => {
    const on = buildArticleReviewMessages("# a", "chinese-storybook")[0]
      ?.content;
    expect(on?.startsWith(ARTICLE_REVIEW_SYSTEM_PROMPT)).toBe(true);
    expect(on).toContain("channel profile");
  });

  it("still carries the article being judged in the user message", () => {
    const msgs = buildArticleReviewMessages("# 玄武门", "chinese-storybook");
    expect(msgs[1]?.content).toContain("# 玄武门");
  });
});
