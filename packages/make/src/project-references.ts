import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export function projectReferences(root: string) {
  const hash = createHash("sha256");
  const images = [];
  for (const role of [
    "style-master",
    "character-master",
    "environment",
    "architecture",
  ]) {
    const file = path.join(root, "assets", "references", role + ".png");
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    if (bytes.toString("hex", 0, 8) !== "89504e470d0a1a0a")
      throw Error("Invalid PNG " + file);
    hash.update(role).update(bytes);
    images.push({ base64: bytes.toString("base64"), contentType: "image/png" });
  }
  const suffix = images.length ? ":refs:" + hash.digest("hex") : "";
  return { images, key: (cast?: string) => (cast ?? "") + suffix };
}
