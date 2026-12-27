import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  AudioAssetError,
  type AssetResult,
  type AudioAssetProvider,
  type BgmOptions,
  type SfxOptions,
} from "./schemas.js";

const execFileAsync = promisify(execFile);

/** Default install location: a uv venv beside ~/.venvs/f5tts. */
function localEarshotBinary(): string {
  return path.join(
    process.env.HOME ?? homedir(),
    ".venvs",
    "earshot",
    "bin",
    "earshot",
  );
}

/** The earshot CLI to run: `$EARSHOT_BIN`, then the project's local venv,
 *  then `earshot` on PATH. Null when none of them exists. */
export function earshotBinary(): string | null {
  // Set-but-empty disables earshot (tests and offline boxes pin it).
  const explicit = process.env["EARSHOT_BIN"];
  if (explicit !== undefined) {
    return explicit !== "" && existsSync(explicit) ? explicit : null;
  }
  const local = localEarshotBinary();
  if (existsSync(local)) return local;
  for (const dir of (process.env["PATH"] ?? "").split(path.delimiter)) {
    const candidate = dir ? path.join(dir, "earshot") : "";
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Sound effects rendered locally by earshot (github.com/Leonxlnx/earshot):
 * CPU-only, no network, no model. The prompt is earshot's request language
 * ("a whoosh for a transition, fast, wide"); the same prompt and seed
 * always produce the same samples. Rendered takes are unrestricted; the
 * learned recordings behind the designs are CC0/public domain.
 */
export class EarshotSfxProvider implements AudioAssetProvider {
  readonly name = "earshot";

  constructor(
    private readonly opts: {
      binary: string;
      seed?: number;
      timeoutMs?: number;
    },
  ) {}

  async pickBackgroundMusic(_opts?: BgmOptions): Promise<AssetResult> {
    throw new AudioAssetError(
      "earshot makes sound effects only — BGM resolves from the curated library (assets/bgm/)",
      this.name,
    );
  }

  async pickSoundEffect(opts: SfxOptions): Promise<AssetResult> {
    const dir = await mkdtemp(path.join(tmpdir(), "earshot-sfx-"));
    const out = path.join(dir, "sfx.wav");
    const words = opts.prompt ?? opts.tag;
    const args = ["make", words, "-o", out, "--json"];
    if (this.opts.seed !== undefined) args.push("--seed", String(this.opts.seed));
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(this.opts.binary, args, {
        timeout: this.opts.timeoutMs ?? 120_000,
      }));
    } catch (error) {
      throw new AudioAssetError(
        `earshot failed: ${error instanceof Error ? error.message : String(error)}`,
        this.name,
      );
    }
    try {
      const bytes = await readFile(out);
      if (bytes.length === 0) {
        throw new AudioAssetError("earshot wrote an empty WAV", this.name);
      }
      const parsed = parseEarshotResult(stdout);
      return {
        bytes: new Uint8Array(bytes),
        contentType: "audio/wav",
        durationSec: parsed.durationSec,
        license:
          "earshot (rendered by code; learned recordings are CC0/public domain; delivered take is unrestricted)",
        source: `earshot:${parsed.sound}`,
      };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export function parseEarshotResult(stdout: string): {
  sound: string;
  durationSec: number | null;
} {
  try {
    const raw = JSON.parse(stdout) as {
      sound?: unknown;
      takes?: Array<{ dur_s?: unknown }>;
    };
    const sound = typeof raw.sound === "string" ? raw.sound : "unknown";
    const dur = raw.takes?.[0]?.dur_s;
    return {
      sound,
      durationSec:
        typeof dur === "number" && Number.isFinite(dur) && dur > 0 ? dur : null,
    };
  } catch {
    return { sound: "unknown", durationSec: null };
  }
}
