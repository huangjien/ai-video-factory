import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as fc from "fast-check";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import { probeAudioDuration } from "./probe.js";
import { syncSceneDurations } from "./sync.js";

vi.mock("./probe.js", () => ({ probeAudioDuration: vi.fn() }));

// 30f6712, f4c3de0, eb8d215: synchronize real narration, ignore placeholders,
// and keep animation edits and caption windows attached to the right scene.
it("synchronizes generated multi-scene timings without rewriting on a second pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "video-sync-property-"));
  const storyboard = join(root, "storyboard", "storyboard.yaml");
  const audio = join(root, "assets", "audio");
  mkdirSync(audio, { recursive: true });
  mkdirSync(join(root, "storyboard"));
  const measured = fc.oneof(fc.integer({ min: 2, max: 30 }), fc.constant(0.25));
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            measured,
            lead: fc.constantFrom(0, 0.25),
            hold: fc.constantFrom(0, 0.5),
          }),
          {
            minLength: 3,
            maxLength: 7,
          },
        ),
        fc.constantFrom("-", "_", ""),
        async (scenes, wavSeparator) => {
          const durations = new Map<string, number>();
          const content = scenes.map((scene, index) => {
            const id = String(index + 1);
            const file = `scene${wavSeparator}${id}.wav`;
            durations.set(file, scene.measured);
            writeFileSync(join(audio, file), "");
            return [
              `  - id: scene-${id.padStart(2, "0")}`,
              "    duration: 60",
              `    lead_in_sec: ${scene.lead}`,
              `    hold_after_sec: ${scene.hold}`,
              "    captions:",
              "      source: narration",
              "    animations:",
              "      - id: keep",
              "        start: 0",
              "        duration: 59",
              "      - id: drop",
              "        start: 50",
              "        duration: 3",
              "    # preserve the following YAML structure",
            ].join("\n");
          });
          vi.mocked(probeAudioDuration).mockImplementation(
            async (file) => durations.get(basename(file)) ?? 0,
          );
          writeFileSync(storyboard, `scenes:\n${content.join("\n")}\n`);
          await syncSceneDurations(root);
          const yaml = readFileSync(storyboard, "utf8");
          const result = parse(yaml);
          expect(result.scenes).toHaveLength(scenes.length);
          for (const [index, original] of scenes.entries()) {
            const scene = result.scenes[index];
            expect(scene.id).toBe(
              `scene-${String(index + 1).padStart(2, "0")}`,
            );
            if (original.measured < 1) {
              expect(scene.duration).toBe(60);
              expect(scene.animations).toHaveLength(2);
              expect(scene.captions.speech_sec).toBeUndefined();
            } else {
              expect(scene.duration).toBe(original.measured);
              expect(scene.animations).toEqual([
                { id: "keep", start: 0, duration: original.measured },
              ]);
              expect(scene.captions.speech_sec).toBe(
                original.lead + original.hold > 0
                  ? original.measured - original.lead - original.hold
                  : undefined,
              );
            }
          }
          const mtime = statSync(storyboard).mtimeMs;
          expect(await syncSceneDurations(root)).toEqual([]);
          expect(readFileSync(storyboard, "utf8")).toBe(yaml);
          expect(statSync(storyboard).mtimeMs).toBe(mtime);
          for (const file of durations.keys()) rmSync(join(audio, file));
        },
      ),
      { seed: 306004, numRuns: 70 },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
