import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod/v3";

/** Per-role provider routing (doc §6 lines 205-247).
 * The storyboard role defaults to minimax (primary) → glm (fallback) — the
 * exact example shown in §6. The defaults live in `config/llm.yaml`; override
 * via the `LL_CONFIG` env var pointing at another YAML file.
 */
export type Role =
  | "research"
  | "translate"
  | "script"
  | "storyboard"
  | "visual"
  | "motion"
  | "review";

export interface ProviderRef {
  primary: string;
  fallback?: string | undefined;
}

export type ProviderConfig = Record<Role, ProviderRef>;

// Keep the historical default for installations with older config files.
export const GENERATOR_POOL = ["openai", "gemini", "glm"] as const;
export type GeneratorName = (typeof GENERATOR_POOL)[number];

/** The chat providers with a dedicated class in this package. NOT the
 *  full set `isChatProvider` accepts: an `openai_compat` entry in
 *  llm.yaml (e.g. deepseek) extends the callable set without code. */
export const BUILTIN_CHAT_PROVIDERS = [
  "openai",
  "gemini",
  "glm",
  "minimax",
] as const;
export type ChatProvider = (typeof BUILTIN_CHAT_PROVIDERS)[number];

/** Providers with no subscription: pay-as-you-go or credit-based. Every
 *  other provider is covered by a plan (MiniMax's Token Plan, GLM's
 *  coding-plus). A chain walk that reaches one of these spends real
 *  money, so it needs `draft.allow_paid` (config/llm.yaml). DeepSeek is
 *  pay-as-you-go CNY credit (2026-12-20). */
export const PAID_CHAT_PROVIDERS = ["openai", "gemini", "deepseek"] as const;
export type PaidChatProvider = (typeof PAID_CHAT_PROVIDERS)[number];

export function isPaidProvider(name: string): boolean {
  return (
    (PAID_CHAT_PROVIDERS as readonly string[]).includes(name) ||
    (declaredCompat(name)?.paid ?? false)
  );
}

/** The llm.yaml `openai_compat` entry for a name, with defaults applied.
 *  Undefined when the name is a builtin-only provider or unknown. */
export function declaredCompat(name: string): CompatSpec | undefined {
  const entry = mergedConfig(undefined).openai_compat?.[name];
  if (entry === undefined) return undefined;
  return {
    name,
    baseUrl: entry.base_url,
    keyEnv: entry.key_env,
    model: entry.model,
    paid: entry.paid ?? false,
  };
}

/** True when chatProviderFor can construct the name: a builtin chat
 *  provider or an openai_compat entry. */
export function isChatProvider(name: string): boolean {
  return (
    (BUILTIN_CHAT_PROVIDERS as readonly string[]).includes(name) ||
    declaredCompat(name) !== undefined
  );
}

/** The default cost order: flat plan → weekly-limited plan →
 *  pay-as-you-go, cheapest credit currency first (DeepSeek CNY before
 *  the USD providers). */
const DEFAULT_CHAT_CHAIN: readonly ChatProvider[] = [
  "minimax",
  "glm",
  "openai",
  "gemini",
];

/** The historical panel pair, for installs with no config file. */
const DEFAULT_PANEL_SEATS: readonly ChatProvider[] = ["gemini", "openai"];

/** Where a model id lives in the config: `models.<kind>.<provider>`. */
export const MODEL_KINDS = ["chat", "image", "video", "tts", "sfx"] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

/** The routing, model IDs, and draft settings supplied by one config file. */
/** A provider declared purely in llm.yaml — an OpenAI-compatible
 *  endpoint with no dedicated class. Adding one is a config entry, not
 *  code; chatProviderFor constructs `OpenAICompatProvider` from it. */
export interface CompatSpec {
  readonly name: string;
  readonly baseUrl: string;
  readonly keyEnv: string;
  readonly model: string;
  /** Pay-as-you-go (gated by draft.allow_paid). Plan-backed builtins
   *  default to false. */
  readonly paid: boolean;
}

export interface LlmConfig {
  roles: Partial<ProviderConfig>;
  models: Partial<Record<ModelKind, Record<string, string>>>;
  openai_compat: Partial<
    Record<
      string,
      {
        base_url: string;
        key_env: string;
        model: string;
        paid?: boolean | undefined;
      }
    >
  >;
  draft?:
    | {
        generator_pool: string[];
        /** The cost-ordered chain the AUTHOR walks when its provider
         *  fails (flat plan → weekly-limited → pay-as-you-go). */
        author_chain?: string[] | undefined;
        /** The same for the JUDGE. The judge never shares a provider
         *  with the author — cross-model scoring is the point. */
        judge_chain?: string[] | undefined;
        /** Pay-as-you-go providers are opt-in. With this off, a run that
         *  cannot get a free tier stops with a message instead of
         *  spending. */
        allow_paid?: boolean | undefined;
        /** 2026-12-28 owner rule: the model id the JUDGE serves when
         *  MiniMax's Token Plan is drained and the seat moves to GLM.
         *  A model id, not a provider name. */
        judge_drained_model?: string | undefined;
      }
    | undefined;
  /** The seats of the backlog ranking panel. */
  judge_panel?: { seats?: string[] | undefined } | undefined;
  routing?: z.infer<typeof partialRoutingSchema> | undefined;
}

const ROLE_NAMES = [
  "research",
  "translate",
  "script",
  "storyboard",
  "visual",
  "motion",
  "review",
] as const satisfies readonly Role[];

const imageProvider = z.enum([
  "minimax",
  "minimax-h3",
  "cloudflare-minimax-h3",
  "cloudflare-muse",
  "mock",
  "none",
]);

/**
 * The providers a hybrid route may name. `openai` is absent from
 * `imageProvider` on purpose: it has no fallback entry in the routing
 * tables, so it is only ever a deliberate choice — the key half of a
 * hybrid route. */
const hybridImageProvider = z.enum([
  "minimax",
  "minimax-h3",
  "cloudflare-minimax-h3",
  "openai",
]);
// meta-muse: Muse Video 2 — direct Meta Model API (MODEL_API_KEY, $0.08/s)
// and the SAME model through Cloudflare's unified /ai/run
// (cloudflare-muse-video, billed with the CF credentials; route probed
// 2026-12-28). Both sit ahead of cloudflare-h3-lite per the operator.
const clipProvider = z.enum([
  "minimax-h3",
  "meta-muse",
  "cloudflare-muse-video",
  "cloudflare-h3-lite",
]);
const shortsProvider = z.enum([
  "mock",
  "minimax",
  "minimax-h3",
  "minimax-h3-lite",
  "meta-muse",
  "cloudflare-muse-video",
  "cloudflare-h3-lite",
]);
const ttsProvider = z.enum([
  "minimax",
  "gemini",
  "cloudflare-minimax",
  "cloudflare-melotts",
  "cloudflare-aura",
  "voicebox",
  "f5tts",
  "edge",
]);

function route<T extends string>(provider: z.ZodType<T>) {
  return z
    .object({
      default: provider,
      fallback: z.record(provider, z.array(provider)).optional(),
    })
    .strict();
}

function imageRoute<T extends string>(provider: z.ZodType<T>) {
  return route(provider).extend({
    reference_fallback: z.record(provider, z.array(provider)).optional(),
    /** 2026-12-20: the hybrid scene-image route — `base` draws the
     *  ordinary shots, `key` draws the hard ones (multi-character
     *  scenes, author-marked key shots, rejected shots). Enabled by
     *  `image_provider: hybrid` in article.md. */
    hybrid: z
      .object({
        base: hybridImageProvider,
        key: hybridImageProvider,
      })
      .strict()
      .optional(),
  });
}

const routingSchema = z
  .object({
    scene_image: imageRoute(imageProvider),
    thumbnail: imageRoute(imageProvider.exclude(["none"])),
    character_sheet: route(imageProvider.exclude(["none"])),
    clips: route(clipProvider),
    clip_beats: route(clipProvider),
    shorts: route(shortsProvider),
    narration: route(ttsProvider),
    audio: route(ttsProvider),
    draft_narration: ttsProvider,
  })
  .strict();
type MediaRouting = z.infer<typeof routingSchema>;
const partialRoutingSchema = routingSchema.partial();

/** `config/llm.yaml`, validated once at the boundary. An unknown kind, a
 *  role without a primary, or a blank model id is a parse failure — the
 *  file is hand-edited, and a half-trusted config is worse than a stop. */
const configFileSchema = z
  .object({
    routing: partialRoutingSchema.optional(),
    roles: z
      .record(
        z.enum(ROLE_NAMES),
        z.object({
          primary: z.string().trim().min(1),
          fallback: z.string().trim().min(1).optional(),
        }),
      )
      .optional(),
    models: z
      .record(z.enum(MODEL_KINDS), z.record(z.string().trim().min(1)))
      .optional(),
    /** Providers that need no code: an OpenAI-compatible endpoint fully
     *  described here (base URL, key env var, model id, paid-or-plan).
     *  `chatProviderFor` constructs `OpenAICompatProvider` from the entry. */
    openai_compat: z
      .record(
        z.string().trim().min(1),
        z
          .object({
            base_url: z.string().trim().url(),
            key_env: z.string().trim().min(1),
            model: z.string().trim().min(1),
            paid: z.boolean().optional(),
          })
          .strict(),
      )
      .optional(),
    draft: z
      .object({
        generator_pool: z
          .array(z.string().trim().min(1))
          .nonempty()
          .refine(
            (providers) => new Set(providers).size === providers.length,
            "Provider names must be unique",
          ),
        /** 2026-12-18 (Plan B): the cost-ordered chain each role walks when
         *  its provider fails. Order = plan tier: flat plan → weekly-limited
         *  → pay-as-you-go. */
        author_chain: z.array(z.string().trim().min(1)).nonempty().optional(),
        judge_chain: z.array(z.string().trim().min(1)).nonempty().optional(),
        /** Pay-as-you-go is opt-in: with this off a run that cannot get a
         *  free tier stops with a message instead of spending. */
        allow_paid: z.boolean().optional(),
        /** A model id (e.g. glm-5.3-flash), never a provider name — no
         *  provider-resolution check below applies to it. */
        judge_drained_model: z.string().trim().min(1).optional(),
      })
      .optional(),
    /** 2026-12-18 (Plan A): the seats of the backlog ranking panel. The
     *  default is the historical pair; config/llm.yaml names the cheap
     *  ones. */
    judge_panel: z
      .object({
        seats: z.array(z.string().trim().min(1)).nonempty().optional(),
      })
      .optional(),
  })
  .superRefine((cfg, ctx) => {
    /** Load-time provider resolution (ADR: registry + openai_compat):
     *  every name the file assigns to a role, pool, chain or seat must
     *  resolve to a builtin chat provider or an openai_compat entry.
     *  A typo is a config-load failure, not a runtime surprise. */
    const known = new Set<string>([
      ...BUILTIN_CHAT_PROVIDERS,
      ...Object.keys(cfg.openai_compat ?? {}),
    ]);
    const where: [string, string][] = [
      ...Object.entries(cfg.roles ?? {}).flatMap(([role, r]) => [
        [`roles.${role}.primary`, r.primary] as [string, string],
        ...(r.fallback !== undefined
          ? ([[`roles.${role}.fallback`, r.fallback]] as [string, string][])
          : []),
      ]),
      ...(cfg.draft?.generator_pool ?? []).map(
        (n) => [`draft.generator_pool`, n] as [string, string],
      ),
      ...(cfg.draft?.author_chain ?? []).map(
        (n) => [`draft.author_chain`, n] as [string, string],
      ),
      ...(cfg.draft?.judge_chain ?? []).map(
        (n) => [`draft.judge_chain`, n] as [string, string],
      ),
      ...(cfg.judge_panel?.seats ?? []).map(
        (n) => [`judge_panel.seats`, n] as [string, string],
      ),
    ];
    for (const [path, name] of where) {
      if (!known.has(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: path.split("."),
          message: `unknown provider "${name}" — declare it under openai_compat or use one of: ${[...known].sort().join(", ")}`,
        });
      }
    }
    /** Judge ≠ author (cross-model judging, 2026-10-26 design): minimax
     *  is THE judge, so it never joins the author pool. The old enum
     *  enforced this accidentally; the open pool keeps it explicitly. */
    if (cfg.draft?.generator_pool?.includes("minimax")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["draft", "generator_pool"],
        message:
          "minimax is the judge, not a pool member — it must never write what it scores",
      });
    }
  });

/** The original shape put the role names at the top level; such a file
 *  still parses, as roles only. An empty file is an empty config. */
const configSchema = z.preprocess((value) => {
  if (value === null) return {};
  if (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !("roles" in value) &&
    !("models" in value) &&
    !("draft" in value) &&
    !("judge_panel" in value) &&
    !("routing" in value) &&
    !("openai_compat" in value)
  ) {
    return { roles: value };
  }
  return value;
}, configFileSchema);

/** The last-resort routing, used only when no config file can be found
 *  at all. Model ids have no built-in copy — `config/llm.yaml` is their
 *  only source, so a model change can never leave a stale duplicate. */
const DEFAULT_CONFIG: ProviderConfig = {
  research: { primary: "glm", fallback: "minimax" },
  translate: { primary: "glm", fallback: "minimax" },
  script: { primary: "minimax", fallback: "glm" },
  storyboard: { primary: "minimax", fallback: "glm" },
  visual: { primary: "minimax", fallback: "glm" },
  motion: { primary: "minimax", fallback: "glm" },
  review: { primary: "glm", fallback: "minimax" },
};

/** The repository's `config/llm.yaml`, found from this module's own
 *  location. Two layouts: the workspace (`packages/llm/{src,dist}` →
 *  `../../../config`, three levels up to the repository root) and the
 *  published single-file bundle (the file ships under `assets/config/`).
 *  Null when neither exists. */
export function repoConfigPath(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "..", "config", "llm.yaml"),
    path.resolve(here, "assets", "config", "llm.yaml"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** The override file: a path handed to the loader, else `LL_CONFIG`.
 *  A path that does not exist is ignored (same rule as before). */
function overrideConfigPath(explicit: string | undefined): string | null {
  const file = explicit ?? process.env["LL_CONFIG"];
  return file !== undefined && file !== "" && existsSync(file) ? file : null;
}

/** Read and validate one config file. Missing → null, so the next source
 *  applies. Present but malformed → throws naming the offending key: a
 *  config nobody can trust must not be applied in part. */
function readConfig(file: string): LlmConfig | null {
  if (!existsSync(file)) return null;
  const parsed = configSchema.safeParse(parseYaml(readFileSync(file, "utf8")));
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map(
        (issue) => `${issue.path.join(".") || "(top level)"}: ${issue.message}`,
      )
      .join("; ");
    throw new Error(`LLM config file is invalid — ${file}: ${issues}`);
  }
  return {
    roles: parsed.data.roles ?? {},
    models: parsed.data.models ?? {},
    openai_compat: parsed.data.openai_compat ?? {},
    draft: parsed.data.draft,
    judge_panel: parsed.data.judge_panel,
    routing: parsed.data.routing,
  };
}

/** The repository file, then the override file on top of it — an override
 *  replaces only the keys it names. */
function mergedConfig(explicit: string | undefined): LlmConfig {
  const base = repoConfigPath();
  const baseParsed = base === null ? null : readConfig(base);
  const override = overrideConfigPath(explicit);
  const overrideParsed = override === null ? null : readConfig(override);
  const models: Partial<Record<ModelKind, Record<string, string>>> = {};
  for (const source of [baseParsed?.models, overrideParsed?.models]) {
    for (const kind of MODEL_KINDS) {
      if (source?.[kind] !== undefined) {
        models[kind] = { ...(models[kind] ?? {}), ...source[kind] };
      }
    }
  }
  return {
    roles: { ...(baseParsed?.roles ?? {}), ...(overrideParsed?.roles ?? {}) },
    models,
    // Per-provider key merge, like models: an override adds or replaces
    // individual compat providers without re-stating the rest.
    openai_compat: {
      ...(baseParsed?.openai_compat ?? {}),
      ...(overrideParsed?.openai_compat ?? {}),
    },
    draft: overrideParsed?.draft ?? baseParsed?.draft,
    judge_panel: overrideParsed?.judge_panel ?? baseParsed?.judge_panel,
    routing: { ...baseParsed?.routing, ...overrideParsed?.routing },
  };
}

export function mediaRouting<K extends keyof MediaRouting>(
  key: K,
): MediaRouting[K];
export function mediaRouting(
  key: keyof MediaRouting,
): MediaRouting[keyof MediaRouting] {
  const route = mergedConfig(undefined).routing?.[key];
  if (route === undefined)
    throw new Error(`Missing routing.${key} in llm.yaml`);
  return route;
}

export function providerChain<T extends string>(
  route: {
    default: T;
    fallback?: Partial<Record<T, T[]>> | undefined;
    reference_fallback?: Partial<Record<T, T[]>> | undefined;
  },
  preferred?: NoInfer<T>,
  withReferences = false,
): T[] {
  const first = preferred ?? route.default;
  const fallback = withReferences
    ? (route.reference_fallback?.[first] ?? route.fallback?.[first])
    : route.fallback?.[first];
  return [...new Set([first, ...(fallback ?? [])])];
}

export function loadProviderConfig(configPath?: string): ProviderConfig {
  return { ...DEFAULT_CONFIG, ...mergedConfig(configPath).roles };
}

export function loadDraftGeneratorPool(): readonly string[] {
  return mergedConfig(undefined).draft?.generator_pool ?? GENERATOR_POOL;
}

/** 2026-12-18 (Plan B): the cost-ordered chain the AUTHOR walks when its
 *  provider fails. The default order is the plan tiers, cheapest first:
 *  a flat plan (MiniMax), a weekly-limited plan (GLM), then the
 *  pay-as-you-go providers. */
export function loadDraftAuthorChain(): readonly string[] {
  return mergedConfig(undefined).draft?.author_chain ?? DEFAULT_CHAT_CHAIN;
}

/** The same chain for the JUDGE. The judge never shares a provider with
 *  the author — cross-model scoring is the whole point of a second
 *  seat. */
export function loadDraftJudgeChain(): readonly string[] {
  return mergedConfig(undefined).draft?.judge_chain ?? DEFAULT_CHAT_CHAIN;
}

/** 2026-12-18 (Plan A+B): pay-as-you-go is opt-in. With this off, a run
 *  that cannot get a free tier stops with a message instead of spending. */
export function loadDraftAllowPaid(): boolean {
  return mergedConfig(undefined).draft?.allow_paid ?? false;
}

/** 2026-12-28 owner rule: the model id the article judge serves when
 *  MiniMax's Token Plan is drained and the seat moves to GLM.
 *  Undefined = the provider default (models.chat.glm). */
export function loadDraftJudgeDrainedModel(): string | undefined {
  return mergedConfig(undefined).draft?.judge_drained_model;
}

/** The seats of the backlog ranking panel. */
export function loadJudgePanelSeats(): readonly string[] {
  return mergedConfig(undefined).judge_panel?.seats ?? DEFAULT_PANEL_SEATS;
}

/** Every model id in effect, by kind and provider. */
export function loadModelConfig(configPath?: string): LlmConfig["models"] {
  return mergedConfig(configPath).models;
}

/** The model id a provider serves by default. Throws when the config has
 *  no entry: there is no built-in copy to fall back to, and a run that
 *  silently used a stale hard-coded id would be worse than a loud stop. */
export function defaultModel(kind: ModelKind, provider: string): string {
  const id = loadModelConfig()[kind]?.[provider];
  if (id === undefined) {
    throw new Error(
      `no model id for ${kind}/${provider} — add it under models.${kind} in ${repoConfigPath() ?? "config/llm.yaml"}`,
    );
  }
  return id;
}

/** The model id to write in a RUN RECORD. Never throws: a record is
 *  metadata, and failing to name a model must not fail the step it
 *  describes. An unresolvable provider is recorded as `unknown` — the
 *  honest value — where `defaultModel` would stop. Use this only for
 *  records; an API call needs the strict one. */
export function modelLabel(
  kind: ModelKind,
  provider: string | undefined,
): string {
  if (provider === undefined) return "unknown";
  return (
    loadModelConfig()[kind]?.[provider] ??
    declaredCompat(provider)?.model ??
    "unknown"
  );
}

export function providerForRole(
  cfg: ProviderConfig,
  role: Role,
  preferred?: string | undefined,
): string {
  if (preferred === "minimax" || preferred === "glm") return preferred;
  return cfg[role].primary;
}

/** Result of the judge/generator pairing rule — see `pickJudgeProvider`. */
export interface JudgePick {
  /** Provider to call the judge with — guaranteed ≠ the generator unless
   *  the whole config collapsed to one provider. */
  name: string;
  /** Fallback for the judge call — the other review-role slot. May equal
   *  the generator: with two providers it always does, and judging on the
   *  generator after a judge OUTAGE beats shipping unreviewed. The pairing
   *  guarantee is about the primary choice, not the disaster path. */
  fallback: string | undefined;
  /** True when the review primary collided with the generator and the
   *  rule flipped to the fallback. Callers surface this as a warning. */
  flipped: boolean;
}

/** Cross-model judging pairing rule (2026-10-26 design,
 *  docs/plans/2026-10-26-cross-model-judging-design.md): a judge must
 *  grade with a DIFFERENT provider than the one that generated the
 *  artifact. Judge slots come from the `review` role; with only two
 *  providers no static default can avoid every collision, so when the
 *  review primary equals the generator the rule flips to the role's
 *  fallback. When both slots equal the generator (single-provider
 *  setup) the primary is kept — callers must warn loudly that scoring
 *  is self-judged. Deterministic code, never an LLM decision. */
export function pickJudgeProvider(
  cfg: ProviderConfig,
  generatorName: string,
): JudgePick {
  const role = cfg["review"];
  let name = role.primary;
  let flipped = false;
  if (
    name === generatorName &&
    role.fallback &&
    role.fallback !== generatorName
  ) {
    name = role.fallback;
    flipped = true;
  }
  const other = name === role.primary ? role.fallback : role.primary;
  const fallback = other && other !== name ? other : undefined;
  return { name, fallback, flipped };
}

/** Build a JudgePick from an explicit judge name (a `--judge-model` style
 *  CLI override). The fallback is the other review-role slot when distinct
 *  — same outage policy as `pickJudgeProvider`. */
export function judgePickForName(name: string, cfg: ProviderConfig): JudgePick {
  const role = cfg["review"];
  const other = name === role.primary ? role.fallback : role.primary;
  const fallback = other && other !== name ? other : undefined;
  return { name, fallback, flipped: false };
}
