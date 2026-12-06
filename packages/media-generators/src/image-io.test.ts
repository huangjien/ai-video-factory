import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  detectImageExtension,
  jpegDimensions,
  normalizeToJpeg,
} from "./image-io.js";

/** The magic numbers the detector reads. */
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const png = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00,
]);
const webp = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00]);
const bmp = new Uint8Array([0x42, 0x4d, 0x00, 0x00]);
const tiffLittle = new Uint8Array([0x49, 0x49, 0x2a, 0x00]);
const tiffBig = new Uint8Array([0x4d, 0x4d, 0x00, 0x2a]);

/** A minimal JPEG with a SOF0 segment declaring the given pixel size —
 *  enough structure for the dimension probe, no real scan data. */
function jpegWithSof(width: number, height: number): Uint8Array {
  const bytes: number[] = [0xff, 0xd8]; // SOI
  bytes.push(0xff, 0xe0, 0x00, 0x10); // APP0, length 16
  for (const b of [0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0]) {
    bytes.push(b);
  }
  bytes.push(0xff, 0xc0, 0x00, 0x0b, 0x08); // SOF0, length 11, precision 8
  bytes.push((height >> 8) & 0xff, height & 0xff);
  bytes.push((width >> 8) & 0xff, width & 0xff);
  bytes.push(0x01, 0x00, 0x11, 0x00); // 1 component
  bytes.push(0xff, 0xda, 0x00, 0x08, 0x01, 0x00, 0x00, 0x3f, 0x00); // SOS
  bytes.push(0xff, 0xd9); // EOI
  return new Uint8Array(bytes);
}

describe("detectImageExtension", () => {
  it("recognises the formats the archives hand out", () => {
    expect(detectImageExtension(jpeg)).toBe(".jpg");
    expect(detectImageExtension(png)).toBe(".png");
    expect(detectImageExtension(webp)).toBe(".webp");
    expect(detectImageExtension(gif)).toBe(".gif");
    expect(detectImageExtension(bmp)).toBe(".bmp");
    expect(detectImageExtension(tiffLittle)).toBe(".tiff");
    expect(detectImageExtension(tiffBig)).toBe(".tiff");
  });

  it("returns nothing for bytes that are not a picture", () => {
    expect(detectImageExtension(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBe(
      "",
    );
    expect(detectImageExtension(new Uint8Array([1, 2]))).toBe("");
    expect(detectImageExtension(new Uint8Array(0))).toBe("");
  });

  it("does not read a truncated header as a picture", () => {
    // A two-byte prefix is not enough to claim a format.
    expect(detectImageExtension(new Uint8Array([0xff, 0xd8]))).toBe("");
    expect(detectImageExtension(new Uint8Array([0x89, 0x50, 0x4e]))).toBe("");
  });
});

describe("jpegDimensions", () => {
  it("reads the dimensions from the SOF marker", () => {
    expect(jpegDimensions(jpegWithSof(2982, 4676))).toEqual({
      width: 2982,
      height: 4676,
    });
    expect(jpegDimensions(jpegWithSof(1280, 720))).toEqual({
      width: 1280,
      height: 720,
    });
  });

  it("returns null without an SOF before the scan data", () => {
    // The bare magic-number stub has no SOF segment at all.
    expect(jpegDimensions(jpeg)).toBeNull();
    expect(jpegDimensions(new Uint8Array(0))).toBeNull();
  });
});

describe("normalizeToJpeg", () => {
  it("returns JPEG bytes untouched — re-encoding costs a python start for nothing", async () => {
    const out = await normalizeToJpeg(jpeg);
    expect(out?.contentType).toBe("image/jpeg");
    expect(out?.bytes).toBe(jpeg);
  });

  it("passes through an in-cap JPEG and converts an oversized one", async () => {
    const bin = path.join(await mkdtemp(path.join(tmpdir(), "vf-io-")), "uv");
    await writeFile(
      bin,
      `#!/bin/sh
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--out" ]; then out="$2"; fi
  shift
done
printf 'JPEG' > "$out"
exit 0
`,
      "utf8",
    );
    await chmod(bin, 0o755);
    // Within the cap: untouched — the fast path survives the size check.
    const small = jpegWithSof(1280, 720);
    const out = await normalizeToJpeg(small, { pythonBin: bin });
    expect(out?.bytes).toBe(small);
    // Oversized: the converter runs — an oversized frame broke the render
    // (2026-12-06, a 2982×4676 borrowed portrait failed its scene twice).
    const big = jpegWithSof(2982, 4676);
    expect((await normalizeToJpeg(big, { pythonBin: bin }))?.bytes).not.toBe(
      big,
    );
    // Without the helper an oversized JPEG is unusable — null, like the
    // other formats.
    expect(
      await normalizeToJpeg(big, {
        pythonBin: "/nonexistent/python-binary",
      }),
    ).toBeNull();
  });

  it("returns nothing for bytes that are not a picture", async () => {
    expect(await normalizeToJpeg(new Uint8Array([1, 2, 3, 4]))).toBeNull();
  });

  it("returns nothing when the converter is unavailable", async () => {
    // A pythonBin that does not exist stands in for a missing helper.
    const out = await normalizeToJpeg(png, {
      pythonBin: "/nonexistent/python-binary",
    });
    expect(out).toBeNull();
  });

  it("returns the converted bytes when the helper succeeds", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "vf-image-io-"));
    // A fake `uv`: the runner shells out to `uv run python
    // normalize_image.py --in … --out …`, so the fake only has to write
    // the output file and exit 0.
    const bin = path.join(dir, "fake-uv");
    await writeFile(
      bin,
      `#!/bin/sh
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--out" ]; then out="$2"; fi
  shift
done
printf 'JPEG' > "$out"
exit 0
`,
      "utf8",
    );
    await chmod(bin, 0o755);
    const out = await normalizeToJpeg(png, { pythonBin: bin });
    expect(out?.contentType).toBe("image/jpeg");
    expect(new TextDecoder().decode(out?.bytes)).toBe("JPEG");
  });

  it("returns nothing when the helper exits non-zero", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "vf-image-io-"));
    const bin = path.join(dir, "fake-uv");
    await writeFile(bin, "#!/bin/sh\necho 'cannot read' >&2\nexit 3\n", "utf8");
    await chmod(bin, 0o755);
    expect(await normalizeToJpeg(png, { pythonBin: bin })).toBeNull();
  });
});
