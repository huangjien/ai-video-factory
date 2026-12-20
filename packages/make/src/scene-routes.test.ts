import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  readSceneRoutes,
  sceneRoutesPath,
  writeSceneRoute,
} from "./scene-routes.js";

/**
 * The project's per-scene model pins. They must survive an approval
 * (the checkpoint's "rejected" status does not) and must never name a
 * model the pipeline cannot run.
 */

async function mkProject(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "scene-routes-"));
  await mkdir(path.join(dir, "assets", "images"), { recursive: true });
  return dir;
}

describe("scene-routes — the project's per-scene model pins", () => {
  it("round-trips a pin", async () => {
    const dir = await mkProject();
    writeSceneRoute(dir, 12, "openai");
    expect(readSceneRoutes(dir).get(12)).toBe("openai");
    expect(await readFile(sceneRoutesPath(dir), "utf8")).toContain(
      "scene_12: openai",
    );
  });

  it("keeps the other pins", async () => {
    const dir = await mkProject();
    writeSceneRoute(dir, 12, "openai");
    writeSceneRoute(dir, 3, "minimax-h3");
    const pins = readSceneRoutes(dir);
    expect(pins.get(12)).toBe("openai");
    expect(pins.get(3)).toBe("minimax-h3");
  });

  it("refuses a routing mode — 'hybrid' and 'none' are not models", async () => {
    const dir = await mkProject();
    expect(() => writeSceneRoute(dir, 1, "hybrid")).toThrow(/not a model/);
    expect(() => writeSceneRoute(dir, 1, "none")).toThrow(/not a model/);
  });

  it("ignores an unreadable or unknown pin file", async () => {
    const dir = await mkProject();
    await writeFile(sceneRoutesPath(dir), "not: yaml: at: all\n", "utf8");
    expect(readSceneRoutes(dir).size).toBe(0);
    await writeFile(
      sceneRoutesPath(dir),
      "schema: scene-routes/1\nscenes:\n  scene_2: minmax\n",
      "utf8",
    );
    expect(readSceneRoutes(dir).size).toBe(0);
  });
});
