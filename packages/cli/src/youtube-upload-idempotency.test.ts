import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { publishedReceipt } from "./youtube-command.js";

/**
 * PR 09 (production acceptance): publishing the same file twice was two
 * uploads — the plan asks for one. The receipt records the digest of the
 * file that was published, so a repeat run finds the receipt and skips
 * the upload (0 provider calls).
 */

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function digestOf(bytes: string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function seed(bytes: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "yt-idempotent-"));
  dirs.push(dir);
  mkdirSync(path.join(dir, "output"), { recursive: true });
  mkdirSync(path.join(dir, "youtube"), { recursive: true });
  writeFileSync(path.join(dir, "output", "final-mixed.mp4"), bytes);
  return dir;
}

function writeReceipt(
  dir: string,
  receipt: { videoId: string; watchUrl: string; fileSha256?: string },
): void {
  writeFileSync(
    path.join(dir, "youtube", "upload.json"),
    JSON.stringify(receipt, null, 2),
    "utf8",
  );
}

describe("publishedReceipt — the film is published once", () => {
  it("the receipt of the file on disk means the film is already published", () => {
    const dir = seed("final-cut-v1");
    writeReceipt(dir, {
      videoId: "vid-1",
      watchUrl: "https://youtu.be/vid-1",
      fileSha256: digestOf("final-cut-v1"),
    });
    const receipt = publishedReceipt(dir);
    expect(receipt?.watchUrl).toBe("https://youtu.be/vid-1");
  });

  it("a changed cut is a new film — it must be published again", () => {
    const dir = seed("final-cut-v2");
    writeReceipt(dir, {
      videoId: "vid-1",
      watchUrl: "https://youtu.be/vid-1",
      fileSha256: digestOf("final-cut-v1"),
    });
    expect(publishedReceipt(dir)).toBeNull();
  });

  it("no receipt means nothing was published", () => {
    const dir = seed("final-cut-v1");
    expect(publishedReceipt(dir)).toBeNull();
  });

  it("an old receipt without the digest cannot prove the file was published", () => {
    const dir = seed("final-cut-v1");
    writeReceipt(dir, { videoId: "vid-1", watchUrl: "https://youtu.be/vid-1" });
    expect(publishedReceipt(dir)).toBeNull();
  });
});
