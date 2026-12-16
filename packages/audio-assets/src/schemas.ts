import { z } from "zod/v3";

/** Background-music / sound-effect asset provider abstraction (doc §60
 *  "Advanced Audio"). Provider implementations:
 *   - MockAudioAssetProvider (default, deterministic local lookup)
 *   - FileBasedAudioAssetProvider (real local files in a user directory)
 *   - CloudflareElevenLabsSfxProvider (generated SFX via Workers AI,
 *     `elevenlabs/eleven-text-to-sound-v3` — real providers plug into the
 *     same interface; the abstraction is the contract that holds.) */

export const BgmOptionsSchema = z
  .object({
    tag: z.string().min(1).optional(),
    maxDurationSec: z.number().positive().optional(),
    mood: z.string().optional(),
  })
  .strict();

export const SfxOptionsSchema = z
  .object({
    tag: z.string().min(1),
    durationSec: z.number().positive().optional(),
    /** Free-text description for generation providers. Lookup providers
     *  (mock, file-based) ignore it; generation providers use it verbatim
     *  instead of templating the tag. */
    prompt: z.string().min(1).optional(),
  })
  .strict();

export const AssetResultSchema = z
  .object({
    // Accept any Uint8Array variant — Node 26 distinguishes
    // Uint8Array<ArrayBuffer> from Uint8Array<ArrayBufferLike>; both
    // are byte-compatible. Custom validator is more portable than
    // `z.instanceof(Uint8Array)` which forces the default variant.
    bytes: z.custom<Uint8Array>((v) => v instanceof Uint8Array),
    contentType: z.enum([
      "audio/wav",
      "audio/mpeg",
      "audio/mp4",
      "audio/ogg",
      "audio/x-m4a",
    ]),
    // Nullable 2026-10-18: an unprobeable file used to report its BYTE
    // SIZE as seconds (6 MB → "6291456s"); null is the honest advisory
    // value — mix plans re-probe via bgm-timeline anyway.
    durationSec: z.number().positive().nullable(),
    license: z.string().min(1),
    source: z.string().min(1),
  })
  .strict();

export type BgmOptions = z.infer<typeof BgmOptionsSchema>;
export type SfxOptions = z.infer<typeof SfxOptionsSchema>;
export type AssetResult = z.infer<typeof AssetResultSchema>;

export interface AudioAssetProvider {
  readonly name: string;
  pickBackgroundMusic(opts?: BgmOptions): Promise<AssetResult>;
  pickSoundEffect(opts: SfxOptions): Promise<AssetResult>;
}

export class AudioAssetError extends Error {
  readonly provider: string;
  constructor(message: string, provider: string) {
    super(message);
    this.name = "AudioAssetError";
    this.provider = provider;
  }
}
