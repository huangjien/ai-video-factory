const avoid = {
  general: "blur, clipped highlights, watermarks, lettering, logos",
  motion: "flicker, jitter, popping objects, texture drift, abrupt zooms, cuts",
  people: "extra fingers, distorted limbs or faces, identity changes",
  buildings: "warped architecture, melting walls, shifting perspective",
  ink: "photorealism, changing brushwork, palette drift",
};
export interface MotionPlan {
  dynamic: boolean;
  camera: { shot: string; lens: string; movement: string };
  negative: string[];
  /** Seconds per generated clip — the clips stitch back to the scene. */
  durationSec: number;
  prompts: string[];
}

export function planMotion(
  visual: string,
  style: string,
  seconds: number,
): MotionPlan {
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw Error("Invalid scene duration");
  const people =
    /人物|男人|女人|孩子|居民|行人|工人|人类|\b(person|man|woman|child|people)\b/i.test(
      visual,
    );
  const buildings = /住宅|城市|建筑|楼|街道|building|city|architecture/i.test(
    visual,
  );
  const motion =
    /奔跑|行走|走向|伸手|转身|抬头|漂|飘|涌|流动|翻滚|旋转|自转|公转|闪烁|飞行|海浪|薄雾|雾气|弥漫|波浪|walk|running|drift|flow|waves|mist|rotat|flying/i;
  const dynamic =
    !/图表|示意图|地图|流程图|数据表|公式|时间线|chart|diagram|infographic|\bmap\b/i.test(
      visual,
    ) && motion.test(visual);
  const action =
    visual.split(/[，。；,;.]/).find((part) => motion.test(part)) ?? visual;
  const camera = people
    ? { shot: "medium", lens: "50mm", movement: "locked tripod" }
    : { shot: "wide", lens: "35mm", movement: "slow dolly forward" };
  const negative = [
    avoid.general,
    avoid.motion,
    ...(people ? [avoid.people] : []),
    ...(buildings ? [avoid.buildings] : []),
    ...(/水墨|ink/i.test(style + visual) ? [avoid.ink] : []),
  ];
  const count = Math.ceil(seconds / 9);
  const durationSec = Math.max(4, Math.ceil(seconds / count));
  const t = (n: number) => Number(((durationSec * n) / 3).toFixed(2));
  const prompts = Array.from({ length: count }, (_, i) =>
    [
      visual,
      style,
      "Preserve first-frame composition, lighting, palette, identities and geometry. One focal action only.",
      Object.values(camera).join(", "),
      `Beat ${i + 1}/${count}. 0-${t(1)}s: ${i ? "continue the ongoing motion" : "ease into the depicted action"}; ${t(1)}-${t(2)}s: advance this action smoothly (${action}), background restrained; ${t(2)}-${durationSec}s: ${i === count - 1 ? "ease to a stable pose" : "maintain velocity for the next shot"}.`,
      "Avoid: " + negative.join(", "),
    ].join("\n"),
  );
  return { dynamic, camera, negative, durationSec, prompts };
}
