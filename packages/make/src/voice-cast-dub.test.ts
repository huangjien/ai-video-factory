/**
 * The dub synthesizer — the piece that turns a segment into audio.
 *
 * The narrator's own lines never name a provider (the narrator has no
 * bible entry — it is the film's voice), and the routing used to read
 * that missing provider as "no branch" and threw. Every multi-voice dub
 * died on its first narration line with
 * `voice-cast: no dub branch for provider "undefined"`.
 *
 * These tests pin the routing: the film's own lines read through the
 * provider the film narrates with, and a character reads through the
 * provider its 角色圣经 entry declares.
 */

import { describe, expect, it } from "vitest";

import { dubProviderFor } from "./voice-cast.js";

describe("dubProviderFor", () => {
  it("reads the film's own lines through the provider it narrates with", () => {
    expect(
      dubProviderFor({
        speaker: "narrator",
        provider: undefined,
        voice: "Chinese (Mandarin)_Male_Announcer",
        narratorProvider: "minimax-tts",
      }),
    ).toBe("narrator");
  });

  it("reads a character that names Edge through Edge", () => {
    expect(
      dubProviderFor({
        speaker: "marian",
        provider: "edge",
        voice: "en-US-JennyNeural",
        narratorProvider: "minimax-tts",
      }),
    ).toBe("edge");
  });

  it("reads a character that names minimax through the narrator's endpoint", () => {
    expect(
      dubProviderFor({
        speaker: "marian",
        provider: "minimax",
        voice: "Chinese (Mandarin)_Crisp_Girl",
        narratorProvider: "cloudflare-minimax-tts",
      }),
    ).toBe("narrator");
  });

  it("reads a character with no declared provider through Edge", () => {
    expect(
      dubProviderFor({
        speaker: "marian",
        provider: undefined,
        voice: "en-US-AvaNeural",
        narratorProvider: "minimax-tts",
      }),
    ).toBe("edge");
  });

  it("refuses a minimax character under a non-minimax narration", () => {
    expect(() =>
      dubProviderFor({
        speaker: "marian",
        provider: "minimax",
        voice: "Chinese (Mandarin)_Crisp_Girl",
        narratorProvider: "edge",
      }),
    ).toThrow(/is cast for minimax but narration runs on edge/);
  });

  it("refuses a provider it has no dub branch for", () => {
    expect(() =>
      dubProviderFor({
        speaker: "marian",
        provider: "voicebox",
        voice: "some-voicebox-profile",
        narratorProvider: "edge",
      }),
    ).toThrow(/no dub branch for provider "voicebox"/);
  });
});
