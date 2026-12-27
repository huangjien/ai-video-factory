import { useId, type CSSProperties, type FC } from "react";
import type { Theme } from "../theme.js";

/**
 * Brand signature — the film's opening and closing motion, used ONLY on
 * the head and tail of the film (never between scenes), so it reads as
 * the channel's mark rather than a transition.
 *
 * Three paired acts, same API: `phase: "head"` plays the opener while the
 * first picture arrives, `phase: "tail"` plays the closer over the frozen
 * last frame. `progress` runs 0→1 over `SIGNATURE_DURATION_SEC`.
 *
 * - `ink-seal`       墨开·印收 — an ink drop blooms the opening frame out
 *                    of ink black; the closer stamps a cinnabar seal and
 *                    lets paper absorb the picture edge-inward.
 * - `page-fold`      折页 — a book leaf swings open on the left spine to
 *                    reveal the first frame, and swings shut on the last.
 * - `cinnabar-sweep` 朱批 — a ragged dry-brush cinnabar stroke wipes the
 *                    paper off left-to-right; the closer wipes it back
 *                    and closes four cinnabar corner brackets.
 *
 * Pure functions of (phase, progress, size, theme): deterministic at any
 * fps and renderable outside Remotion (SSR preview sheets).
 */
export const SIGNATURE_KINDS = [
  "ink-seal",
  "page-fold",
  "cinnabar-sweep",
] as const;
export type SignatureKind = (typeof SIGNATURE_KINDS)[number];

/** Wall-clock length of the opener (and of the closer). */
export const SIGNATURE_DURATION_SEC = 1.4;

export const SIGNATURE_INK = "#141210";
export const SIGNATURE_CINNABAR = "#B3261E";
export const SIGNATURE_SEAL_GLYPH = "志";

export interface BrandSignatureProps {
  kind: SignatureKind;
  phase: "head" | "tail";
  /** 0 = overlay not started (head: full cover, tail: invisible);
   *  1 = done (head: invisible, tail: full cover). */
  progress: number;
  width: number;
  height: number;
  theme: Theme;
  /** Seal glyph for `ink-seal`; defaults to SIGNATURE_SEAL_GLYPH. */
  sealGlyph?: string | undefined;
  /** Brand icon (data URL) rendered as a 白文印 silhouette inside the
   *  cinnabar seal instead of a glyph. Wins over `sealGlyph`. */
  sealIconSrc?: string | undefined;
}

/** Seal glyph implied by a channel name: its first CJK character (e.g.
 *  "AI 视频工厂" → 视), else the first character, else "志". */
export function defaultSealGlyph(name?: string): string {
  const trimmed = (name ?? "").trim();
  const cjk = /[\u3400-\u9fff]/.exec(trimmed);
  if (cjk) return cjk[0]!;
  return trimmed.length > 0 ? trimmed.slice(0, 1).toUpperCase() : SIGNATURE_SEAL_GLYPH;
}

/** The red seal square shared by `ink-seal` and `page-fold`: a cream
 *  glyph on cinnabar, or — when an icon is given — its alpha silhouette
 *  as a 白文印. */
const SealMark: FC<{
  size: number;
  glyph: string;
  iconSrc?: string | undefined;
}> = ({ size, glyph, iconSrc }) => {
  const ink = "#F6E7D4";
  const border = `${Math.max(2, Math.round(size * 0.028))}px solid rgba(255,240,220,0.82)`;
  return (
    <div
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        background: SIGNATURE_CINNABAR,
        borderRadius: Math.round(size * 0.05),
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <div
        style={{
          position: "absolute",
          inset: Math.round(size * 0.075),
          border,
          borderRadius: Math.round(size * 0.02),
        }}
      />
      {iconSrc ? (
        <div
          data-seal="icon"
          style={{
            width: "70%",
            height: "70%",
            backgroundColor: ink,
            WebkitMaskImage: `url("${iconSrc}")`,
            maskImage: `url("${iconSrc}")`,
            WebkitMaskSize: "contain",
            maskSize: "contain",
            WebkitMaskRepeat: "no-repeat",
            maskRepeat: "no-repeat",
            WebkitMaskPosition: "center 58%",
            maskPosition: "center 58%",
          }}
        />
      ) : (
        <span
          data-seal="glyph"
          style={{
            color: ink,
            fontFamily: "'Songti SC', 'Noto Serif CJK SC', serif",
            fontWeight: 700,
            fontSize: Math.round(size * (glyph.length > 1 ? 0.36 : 0.5)),
            lineHeight: 1,
            letterSpacing: glyph.length > 1 ? "0.04em" : undefined,
          }}
        >
          {glyph}
        </span>
      )}
    </div>
  );
};

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/** SVG ids must be unique per mounted instance (two signature overlays in
 *  one document otherwise share a mask and freeze at the first one). */
function useSvgId(prefix: string): string {
  return `${prefix}-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

/** Symmetric ease-in-out shared by all three signatures. */
export function easeSignature(progress: number): number {
  const t = clamp01(progress);
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

// ── ink-seal ──────────────────────────────────────────────────────────

function inkOrigin(width: number, height: number): {
  cx: number;
  cy: number;
  far: number;
} {
  const cx = width * 0.38;
  const cy = height * 0.42;
  const far = Math.hypot(
    Math.max(cx, width - cx),
    Math.max(cy, height - cy),
  );
  return { cx, cy, far };
}

/** Blob radius that erodes the ink-black cover (head). Overshoots the
 *  farthest corner by 32% so the turbulent edge still clears it at 1. */
export function inkRevealRadius(
  progress: number,
  width: number,
  height: number,
): number {
  return inkOrigin(width, height).far * 1.32 * easeSignature(progress);
}

/** Remaining uncovered radius while paper absorbs the picture (tail). */
export function inkAbsorbHoleRadius(
  progress: number,
  width: number,
  height: number,
): number {
  const shrink = easeSignature(clamp01((progress - 0.08) / 0.92));
  return inkOrigin(width, height).far * 1.32 * (1 - shrink);
}

const InkOpen: FC<Omit<BrandSignatureProps, "kind" | "sealGlyph">> = ({
  progress,
  width,
  height,
}) => {
  const id = useSvgId("sig-ink-open");
  if (progress >= 1) return null;
  const { cx, cy, far } = inkOrigin(width, height);
  const r = inkRevealRadius(progress, width, height);
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      data-signature="ink-open"
      style={{ position: "absolute", inset: 0, zIndex: 60 }}
    >
      <defs>
        <filter id={`${id}-edge`} x="-25%" y="-25%" width="150%" height="150%">
          <feTurbulence
            type="fractalNoise"
            baseFrequency="0.004 0.007"
            numOctaves={3}
            seed={7}
            result="noise"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="noise"
            scale={Math.round(far * 0.11)}
            xChannelSelector="R"
            yChannelSelector="G"
          />
        </filter>
        <mask id={`${id}-mask`}>
          <rect width={width} height={height} fill="#ffffff" />
          <g filter={`url(#${id}-edge)`}>
            <circle cx={cx} cy={cy} r={r} fill="#000000" />
            <ellipse
              cx={cx + r * 0.16}
              cy={cy + r * 0.1}
              rx={r * 0.72}
              ry={r * 0.78}
              fill="#000000"
              opacity={0.85}
            />
          </g>
        </mask>
        <radialGradient id={`${id}-tone`} cx="38%" cy="42%" r="70%">
          <stop offset="0%" stopColor="#241f1a" />
          <stop offset="100%" stopColor={SIGNATURE_INK} />
        </radialGradient>
      </defs>
      <g mask={`url(#${id}-mask)`}>
        <rect width={width} height={height} fill={`url(#${id}-tone)`} />
      </g>
      <g filter={`url(#${id}-edge)`}>
        <circle
          cx={cx}
          cy={cy}
          r={Math.max(1, r + 6)}
          fill="none"
          stroke="rgba(214,196,168,0.22)"
          strokeWidth={Math.max(4, Math.round(height * 0.012))}
        />
      </g>
      {progress < 0.3 ? (
        <circle
          cx={cx}
          cy={cy}
          r={Math.max(2, r * 0.42)}
          fill="none"
          stroke="rgba(214,196,168,0.5)"
          strokeWidth={3}
        />
      ) : null}
    </svg>
  );
};

const InkSealClose: FC<Omit<BrandSignatureProps, "kind">> = ({
  progress,
  width,
  height,
  theme,
  sealGlyph,
  sealIconSrc,
}) => {
  const id = useSvgId("sig-ink-close");
  if (progress <= 0) return null;
  const { cx, cy, far } = inkOrigin(width, height);
  const holeR = inkAbsorbHoleRadius(progress, width, height);
  const stamp = clamp01(progress / 0.34);
  const stampScale = 1 + 0.5 * (1 - easeSignature(stamp));
  const stampOpacity = clamp01(progress / 0.12);
  const halo = clamp01(progress / 0.5);
  const sealSize = Math.round(Math.min(width, height) * 0.15);
  const sealX = Math.round(width * 0.78);
  const sealY = Math.round(height * 0.68);
  const glyph = sealGlyph ?? SIGNATURE_SEAL_GLYPH;
  return (
    <div
      data-signature="ink-seal-close"
      style={{ position: "absolute", inset: 0, zIndex: 60 }}
    >
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        style={{ position: "absolute", inset: 0 }}
      >
        <defs>
          <filter
            id={`${id}-edge`}
            x="-25%"
            y="-25%"
            width="150%"
            height="150%"
          >
          <feTurbulence
            type="fractalNoise"
            baseFrequency="0.004 0.007"
            numOctaves={3}
            seed={11}
            result="noise"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="noise"
            scale={Math.round(far * 0.1)}
            xChannelSelector="R"
            yChannelSelector="G"
          />
          </filter>
          <mask id={`${id}-mask`}>
            <rect width={width} height={height} fill="#ffffff" />
            <g filter={`url(#${id}-edge)`}>
              <circle cx={cx} cy={cy} r={holeR} fill="#000000" />
            </g>
          </mask>
        </defs>
        <g mask={`url(#${id}-mask)`}>
          <rect
            width={width}
            height={height}
            fill={theme.colors.background}
          />
        </g>
        {holeR > 0 ? (
          <circle
            cx={cx}
            cy={cy}
            r={Math.max(1, holeR)}
            fill="none"
            stroke="rgba(120,96,70,0.28)"
            strokeWidth={Math.max(4, Math.round(height * 0.014))}
          />
        ) : null}
      </svg>
      <div
        style={{
          position: "absolute",
          left: sealX,
          top: sealY,
          width: sealSize,
          height: sealSize,
          transform: `translate(-50%, -50%) rotate(-3deg) scale(${stampScale.toFixed(3)})`,
          opacity: stampOpacity,
        }}
      >
        <div
          style={{
            width: "100%",
            height: "100%",
            boxShadow: `0 ${Math.round(sealSize * 0.04)}px ${Math.round(sealSize * 0.16)}px rgba(0,0,0,0.35), 0 0 ${Math.round(sealSize * 0.3)}px rgba(179,38,30,${(0.5 * (1 - halo)).toFixed(3)})`,
            borderRadius: Math.round(sealSize * 0.05),
          }}
        >
          <SealMark
            size={sealSize}
            glyph={glyph}
            iconSrc={sealIconSrc}
          />
        </div>
      </div>
    </div>
  );
};

// ── page-fold ─────────────────────────────────────────────────────────

/** Leaf angle in degrees around the left spine: head opens (−118→0 is
 *  reversed: 0→−118), tail closes (−118→0). */
export function pageFoldAngle(
  phase: "head" | "tail",
  progress: number,
): number {
  const e = easeSignature(progress);
  return phase === "head" ? -118 * e : -118 * (1 - e);
}

/** Lighten (`amount > 0`) or darken (`amount < 0`) a #RRGGBB colour. */
export function shadeHex(hex: string, amount: number): string {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1]!, 16);
  const channel = (shift: number): number => {
    const c = (n >> shift) & 0xff;
    const out =
      amount >= 0 ? c + (255 - c) * amount : c * (1 + amount);
    return Math.max(0, Math.min(255, Math.round(out)));
  };
  return `#${[16, 8, 0]
    .map((s) => channel(s).toString(16).padStart(2, "0"))
    .join("")}`;
}

const PageFold: FC<Omit<BrandSignatureProps, "kind">> = ({
  phase,
  progress,
  width,
  height,
  theme,
  sealGlyph,
  sealIconSrc,
}) => {
  if (phase === "head" && progress >= 1) return null;
  if (phase === "tail" && progress <= 0) return null;
  const angle = pageFoldAngle(phase, progress);
  const lift = Math.sin(easeSignature(progress) * Math.PI);
  const paper = theme.colors.background;
  const short = Math.min(width, height);
  const inset = Math.round(short * 0.05);
  const sealSize = Math.round(short * 0.2);
  const pageStyle: CSSProperties = {
    position: "absolute",
    inset: 0,
    transformOrigin: "left center",
    transform: `rotateY(${angle.toFixed(2)}deg)`,
    backfaceVisibility: "hidden",
    background: `linear-gradient(90deg, ${shadeHex(paper, -0.18)} 0%, ${paper} 6%, ${paper} 70%, ${shadeHex(paper, 0.1)} 100%)`,
    boxShadow: `${Math.round(width * 0.03)}px 0 ${Math.round(width * 0.045)}px rgba(0,0,0,0.45)`,
    borderRight: "1px solid rgba(0,0,0,0.18)",
  };
  return (
    <div
      data-signature={`page-fold-${phase}`}
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 60,
        perspective: Math.round(width * 1.15),
        overflow: "hidden",
      }}
    >
      <div
        style={{
          position: "absolute",
          inset: 0,
          background: `linear-gradient(90deg, rgba(0,0,0,${(0.5 * lift).toFixed(3)}) 0%, rgba(0,0,0,0) 42%)`,
          pointerEvents: "none",
        }}
      />
      <div style={pageStyle}>
        <div
          style={{
            position: "absolute",
            inset,
            border: "2px solid rgba(60,40,20,0.16)",
          }}
        />
        <div
          style={{
            position: "absolute",
            left: "50%",
            top: "46%",
            width: sealSize,
            height: sealSize,
            transform: "translate(-50%, -50%) rotate(-3deg)",
          }}
        >
          <SealMark
            size={sealSize}
            glyph={sealGlyph ?? SIGNATURE_SEAL_GLYPH}
            iconSrc={sealIconSrc}
          />
        </div>
        <div
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            bottom: 0,
            width: Math.round(width * 0.02),
            background:
              "linear-gradient(90deg, rgba(0,0,0,0.28), rgba(0,0,0,0))",
          }}
        />
      </div>
    </div>
  );
};

// ── cinnabar-sweep ────────────────────────────────────────────────────

/** Ragged brush edge x at height `y`. Head sweeps left→right revealing
 *  the picture; tail sweeps right→left covering it again. */
export function sweepEdgeX(
  progress: number,
  y: number,
  width: number,
  height: number,
  phase: "head" | "tail",
): number {
  const e = easeSignature(progress);
  const u = height > 0 ? y / height : 0;
  const wobble =
    width *
    (0.034 * Math.sin(u * 11.3 + progress * 5.1) +
      0.014 * Math.sin(u * 29.7 - progress * 8.3) +
      0.006 * Math.sin(u * 53.1 + progress * 2.9));
  const front =
    phase === "head"
      ? width * (-0.14 + 1.26 * e)
      : width * (1.14 - 1.3 * e);
  return front + wobble;
}

const SWEEP_SAMPLES = 48;

/** Paper-cover hole: the region left of the brush edge (still scene). */
export function sweepHolePath(
  progress: number,
  width: number,
  height: number,
  phase: "head" | "tail",
): string {
  const parts: string[] = ["M 0 0"];
  for (let i = 0; i <= SWEEP_SAMPLES; i++) {
    const y = (height * i) / SWEEP_SAMPLES;
    parts.push(
      `L ${sweepEdgeX(progress, y, width, height, phase).toFixed(1)} ${y.toFixed(1)}`,
    );
  }
  parts.push(`L 0 ${height}`, "Z");
  return parts.join(" ");
}

/** The wet cinnabar brush band straddling the edge. */
export function sweepBandPath(
  progress: number,
  width: number,
  height: number,
  phase: "head" | "tail",
): string {
  const dir = phase === "head" ? 1 : -1;
  const bandWidth = width * 0.072;
  const samples = 36;
  const lead: string[] = [];
  const trail: string[] = [];
  for (let i = 0; i <= samples; i++) {
    const y = (height * i) / samples;
    const edge = sweepEdgeX(progress, y, width, height, phase);
    lead.push(`${edge.toFixed(1)} ${y.toFixed(1)}`);
    trail.push(`${(edge + dir * bandWidth).toFixed(1)} ${y.toFixed(1)}`);
  }
  return `M ${lead.join(" L ")} L ${trail.reverse().join(" L ")} Z`;
}

/** Four L-shaped cinnabar corner brackets for the closer's final frame. */
function cornerBracketPaths(width: number, height: number): string[] {
  const margin = Math.round(Math.min(width, height) * 0.06);
  const arm = Math.round(Math.min(width, height) * 0.1);
  const x2 = width - margin;
  const y2 = height - margin;
  return [
    `M ${margin} ${margin + arm} L ${margin} ${margin} L ${margin + arm} ${margin}`,
    `M ${x2 - arm} ${margin} L ${x2} ${margin} L ${x2} ${margin + arm}`,
    `M ${x2} ${y2 - arm} L ${x2} ${y2} L ${x2 - arm} ${y2}`,
    `M ${margin + arm} ${y2} L ${margin} ${y2} L ${margin} ${y2 - arm}`,
  ];
}

const CinnabarSweep: FC<Omit<BrandSignatureProps, "kind" | "sealGlyph">> = ({
  phase,
  progress,
  width,
  height,
  theme,
}) => {
  const id = useSvgId(`sig-cinnabar-${phase}`);
  if (phase === "head" && progress >= 1) return null;
  if (phase === "tail" && progress <= 0) return null;
  const bracketOpacity =
    phase === "tail" ? easeSignature(clamp01((progress - 0.58) / 0.3)) : 0;
  const short = Math.min(width, height);
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      data-signature={`cinnabar-${phase}`}
      style={{ position: "absolute", inset: 0, zIndex: 60 }}
    >
      <defs>
        <mask id={`${id}-mask`}>
          <rect width={width} height={height} fill="#ffffff" />
          <path
            d={sweepHolePath(progress, width, height, phase)}
            fill="#000000"
          />
        </mask>
        <filter id={`${id}-bristle`} x="-10%" y="-10%" width="120%" height="120%">
          <feTurbulence
            type="fractalNoise"
            baseFrequency="0.09 0.9"
            numOctaves={2}
            seed={5}
            result="n"
          />
          <feDisplacementMap
            in="SourceGraphic"
            in2="n"
            scale={24}
            xChannelSelector="R"
            yChannelSelector="G"
          />
        </filter>
      </defs>
      <g mask={`url(#${id}-mask)`}>
        <rect width={width} height={height} fill={theme.colors.background} />
        <rect width={width} height={height} fill="rgba(60,40,20,0.05)" />
      </g>
      <path
        d={sweepBandPath(progress, width, height, phase)}
        fill={SIGNATURE_CINNABAR}
        opacity={0.92}
        filter={`url(#${id}-bristle)`}
      />
      {bracketOpacity > 0
        ? cornerBracketPaths(width, height).map((d, i) => (
            <path
              key={i}
              d={d}
              fill="none"
              stroke={SIGNATURE_CINNABAR}
              strokeWidth={Math.max(4, Math.round(short * 0.009))}
              strokeLinecap="square"
              opacity={bracketOpacity}
            />
          ))
        : null}
    </svg>
  );
};

export const BrandSignature: FC<BrandSignatureProps> = (props) => {
  const { kind, phase } = props;
  if (kind === "ink-seal") {
    return phase === "head" ? (
      <InkOpen {...props} />
    ) : (
      <InkSealClose {...props} />
    );
  }
  if (kind === "page-fold") return <PageFold {...props} />;
  return <CinnabarSweep {...props} />;
};
