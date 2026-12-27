import { seedBacklogFromYaml } from "./test-backlog-seed.js";
import { initBacklogStore } from "./backlog-store.js";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BACKLOG_HTML_FILENAME,
  readBacklogJudge,
  renderBacklogHtml,
  writeBacklogHtml,
} from "./backlog-html.js";
import type { PanelCard } from "./backlog-judge-cache.js";
import type { BacklogEntry, BacklogStore } from "./backlog-store.js";

function store(ideas: BacklogStore["ideas"]): BacklogStore {
  return { schema: "backlog/1", ideas };
}

function idea(
  id: string,
  topic: string,
  status: BacklogEntry["status"] = "idea",
): BacklogEntry {
  return { id, topic, status, source: "manual", created: "2026-11-27" };
}

/** A panel card for one idea: each editor's place, and whether both put
 *  it in their top five. */
function card(
  status: PanelCard["status"],
  gemini: number,
  openai: number,
  extra: Partial<PanelCard> = {},
): PanelCard {
  return {
    panel: { gemini, openai },
    stable: gemini <= 5 && openai <= 5,
    status,
    ...extra,
  };
}

/** The `<tr>` that carries a topic. */
function rowOf(html: string, topic: string): string {
  const start = html.lastIndexOf("<tr", html.indexOf(topic));
  return html.slice(start, html.indexOf("</tr>", start));
}

describe("backlog html", () => {
  it("lists the open ideas in the panel's order and leaves finished and dropped ones out", () => {
    const html = renderBacklogHtml(
      store([
        idea("later", "Later idea"),
        idea("top", "Top idea"),
        idea("verify", "Verify idea"),
        idea("dup", "Duplicate idea"),
        idea("done", "Finished idea", "drafted"),
        idea("gone", "Dropped idea", "dropped"),
        idea("never", "Never judged", "proposed"),
      ]),
      {
        source: "panel",
        created: "2026-12-02T20:00:00.000Z",
        provider: "gemini+openai",
        degraded: [],
        rows: new Map([
          [
            "later",
            {
              rank: 2,
              reason: "second reason",
              panel: card("open", 7, 2, {
                absolute: {
                  mean: 61.4,
                  by: { gemini: 72, openai: 51 },
                  spread: 21,
                },
              }),
            },
          ],
          ["top", { rank: 1, reason: "top reason", panel: card("open", 1, 2) }],
          [
            "verify",
            {
              rank: 3,
              reason: "",
              panel: card("verify", 70, 5, {
                retells: [
                  {
                    slug: "x",
                    title: "An old film",
                    by: ["gemini"],
                    why: "same question",
                  },
                ],
              }),
            },
          ],
          [
            "dup",
            {
              rank: 4,
              reason: "",
              panel: card("duplicate", 80, 81, {
                retells: [
                  {
                    slug: "y",
                    title: "Finished film",
                    by: ["gemini", "openai"],
                    why: "a re-tell",
                  },
                ],
              }),
            },
          ],
        ]),
      },
      "2026-12-02T21:00:00.000Z",
    );
    const order = [
      "Top idea",
      "Later idea",
      "Verify idea",
      "Duplicate idea",
      "Never judged",
    ];
    const positions = order.map((topic) => html.indexOf(topic));
    expect(
      positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]!)),
    ).toBe(true);
    expect(html).not.toContain("Finished idea");
    expect(html).not.toContain("Dropped idea");

    const top = rowOf(html, "Top idea");
    expect(top).toContain('data-flag="open" data-stable="yes"');
    expect(top).toContain("稳定前五");
    // Mean place, then the objective score, then each editor's. The
    // objective cell warns when the editors disagreed by more than 20.
    expect(top).toMatch(
      /<td class="num">1\.5<\/td>\s*<td class="muted">—<\/td>\s*<td class="num">1<\/td>\s*<td class="num">2<\/td>/,
    );
    expect(rowOf(html, "Later idea")).toContain(
      '<td class="num">61<span class="muted small" title="两评委分差 21">⚠</span></td>',
    );
    expect(top).toContain("top reason");
    expect(top).toContain("Gemini · 第 1 名");
    expect(rowOf(html, "Later idea")).toContain('data-stable="no"');
    const verify = rowOf(html, "Verify idea");
    expect(verify).toContain('data-flag="verify"');
    expect(verify).toContain("核对重复 → 《An old film》");
    expect(verify).toContain("Gemini · 重讲《An old film》 — same question");
    expect(verify).toContain("OpenAI · 第 5 名");
    const dup = rowOf(html, "Duplicate idea");
    expect(dup).toContain('data-flag="duplicate"');
    expect(dup).toContain("重复 → 《Finished film》");
    expect(rowOf(html, "Never judged")).toContain('data-flag="unjudged"');

    expect(html).toContain(
      "5 条待选 · 已评审 4（稳定前五 1）· 未评审 1 · 重复 1 · 核对重复 1",
    );
    expect(html).toContain("已成片 1、已放弃 1，不列出");
    expect(html).toContain("评审 Gemini + OpenAI · 2026-12-02T20:00:00.000Z");
    // The page opens on the ideas still worth picking; the re-tells are one
    // select away.
    expect(html).toContain('<option value="open" selected>待选</option>');
  });

  it("shows the note without the harvester's overlap advisory", () => {
    const html = renderBacklogHtml(
      store([
        {
          ...idea("a", "Harvested idea", "proposed"),
          note: "45 views a day. — 把三套地下世界当成三套官僚机构来查。 — ⚠ possible overlap: foo (a、b); bar (c) [按需采集·神话比较] 日播跑赢中位。",
        },
        {
          ...idea("b", "Advisory only", "proposed"),
          note: "⚠ possible overlap: foo (a、b)",
        },
        { ...idea("c", "Plain idea"), note: " 写好的备注 " },
      ]),
      { source: "none", rows: new Map() },
    );
    expect(html).toContain(
      '<p class="note">45 views a day. — 把三套地下世界当成三套官僚机构来查。</p>',
    );
    expect(html).toContain('<p class="note">写好的备注</p>');
    expect(html).not.toContain("possible overlap");
    expect(html).not.toContain("按需采集");
    // A note that was nothing but the advisory leaves no note line at all.
    expect(rowOf(html, "Advisory only")).not.toContain('class="note"');
  });

  it("escapes markup coming from the store and from the judge", () => {
    const html = renderBacklogHtml(
      store([
        {
          ...idea("x", "<script>alert(1)</script>"),
          note: "note & <b>bold</b>",
          anchors: ["<i>anchor</i>"],
        },
      ]),
      {
        source: "panel",
        provider: "gemini",
        rows: new Map([
          [
            "x",
            {
              rank: 1,
              reason: "<em>why</em>",
              panel: card("verify", 1, 0, {
                retells: [
                  {
                    slug: "s",
                    title: "<b>film</b>",
                    by: ["gemini"],
                    why: "<u>same</u>",
                  },
                ],
              }),
            },
          ],
        ]),
      },
    );
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("note &amp; &lt;b&gt;bold&lt;/b&gt;");
    expect(html).toContain("&lt;i&gt;anchor&lt;/i&gt;");
    expect(html).toContain("&lt;em&gt;why&lt;/em&gt;");
    expect(html).toContain("核对重复 → 《&lt;b&gt;film&lt;/b&gt;》");
    expect(html).toContain(
      "重讲《&lt;b&gt;film&lt;/b&gt;》 — &lt;u&gt;same&lt;/u&gt;",
    );
  });

  it("names an editor that did not answer", () => {
    const html = renderBacklogHtml(store([idea("a", "A")]), {
      source: "panel",
      provider: "gemini",
      degraded: [{ judge: "openai", reason: "OPENAI_API_KEY not set" }],
      rows: new Map(),
    });
    expect(html).toContain(
      "OpenAI 未参与评审：OPENAI_API_KEY not set。本次名次只取应答编辑一家的。",
    );
  });

  it("says so when no judge result is on disk", () => {
    const html = renderBacklogHtml(store([idea("a", "A")]), {
      source: "none",
      rows: new Map(),
    });
    expect(html).toContain("尚无评审结果");
    expect(html).toContain(
      "1 条待选 · 已评审 0（稳定前五 0）· 未评审 1 · 重复 0 · 核对重复 0",
    );
  });
});

describe("backlog html — judge snapshots", () => {
  function fixture(): string {
    const root = mkdtempSync(path.join(tmpdir(), "backlog-html-"));
    mkdirSync(path.join(root, "runs"), { recursive: true });
    seedBacklogFromYaml(root, "schema: backlog/1\n");
    return root;
  }

  const panelSnapshot = [
    "schema: backlog-judge/2",
    "created: 2026-12-02T20:00:00.000Z",
    "provider: gemini+openai",
    "ranking:",
    "  - id: a",
    "    rank: 1",
    "    reason: why it is first",
    "    eligible: true",
    "    panel:",
    "      panel: { gemini: 1, openai: 2 }",
    "      stable: true",
    "      status: open",
    "",
  ].join("\n");

  it("prefers the panel snapshot and falls back to the legacy one", () => {
    const root = fixture();
    try {
      writeFileSync(
        path.join(root, "runs", "backlog-judge.yaml"),
        "schema: backlog-judge/2\nranking:\n  - id: legacy\n    rank: 1\n    reason: legacy rank\n",
      );
      const legacy = readBacklogJudge(root);
      expect(legacy.source).toBe("legacy");
      expect(legacy.rows.get("legacy")?.panel).toBeUndefined();

      writeFileSync(
        path.join(root, "runs", "backlog-judge-panel.yaml"),
        panelSnapshot,
      );
      const judge = readBacklogJudge(root);
      expect(judge.source).toBe("panel");
      expect(judge.rows.get("a")?.panel).toEqual({
        panel: { gemini: 1, openai: 2 },
        stable: true,
        status: "open",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops a card that does not hold every number, and keeps the rank", () => {
    const root = fixture();
    try {
      writeFileSync(
        path.join(root, "runs", "backlog-judge-panel.yaml"),
        panelSnapshot.replace(
          "panel: { gemini: 1, openai: 2 }",
          "panel: { gemini: first, openai: 2 }",
        ),
      );
      const row = readBacklogJudge(root).rows.get("a");
      expect(row?.panel).toBeUndefined();
      expect(row?.rank).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes the page from backlog.yaml plus the snapshot, open ideas only", () => {
    const root = fixture();
    try {
      seedBacklogFromYaml(
        root,
        [
          "schema: backlog/1",
          "ideas:",
          "  - id: a",
          "    topic: A judged idea",
          "    status: idea",
          "    source: manual",
          "    created: 2026-11-27",
          "  - id: b",
          "    topic: B plain idea",
          "    status: proposed",
          "    source: manual",
          "    created: 2026-11-28",
          "  - id: c",
          "    topic: C finished idea",
          "    status: drafted",
          "    source: manual",
          "    created: 2026-11-28",
          // Still `proposed` in the store, but its film is finished.
          "  - id: d",
          "    topic: D filmed idea",
          "    status: proposed",
          "    source: manual",
          "    created: 2026-11-28",
          "",
        ].join("\n"),
      );
      const output = path.join(root, "projects", "d-filmed", "output");
      mkdirSync(output, { recursive: true });
      writeFileSync(
        path.join(root, "projects", "d-filmed", "article.md"),
        "# D filmed idea\n",
      );
      writeFileSync(path.join(output, "final-mixed.mp4"), "rendered");
      writeFileSync(
        path.join(root, "runs", "backlog-judge-panel.yaml"),
        panelSnapshot,
      );

      const written = writeBacklogHtml(root);
      expect(written).toEqual({
        path: path.join(root, BACKLOG_HTML_FILENAME),
        ideas: 2,
        scored: 1,
      });
      const html = readFileSync(written.path, "utf8");
      expect(html).toContain("A judged idea");
      expect(html).toContain("B plain idea");
      expect(html).not.toContain("C finished idea");
      expect(html).not.toContain("D filmed idea");
      expect(html).toContain("已成片 2、已放弃 0，不列出");
      expect(html.indexOf("A judged idea")).toBeLessThan(
        html.indexOf("B plain idea"),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
