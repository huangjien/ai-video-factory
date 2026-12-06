const videoKeys = {
  mock: [],
  minimax: ["MINIMAX_API_KEY"],
  "minimax-h3": ["MINIMAX_VIDEO_API_KEY"],
  "minimax-h3-lite": ["MINIMAX_VIDEO_API_KEY"],
  "cloudflare-h3-lite": ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
} as const;

export function videoProviderAvailable(name: keyof typeof videoKeys): boolean {
  return videoKeys[name].every((key) => Boolean(process.env[key]));
}

/** Failover is a preflight decision. A request already sent may have been billed. */
export function selectVideoProvider<T extends keyof typeof videoKeys>(
  providers: readonly T[],
): T {
  const preferred = providers[0];
  if (!preferred) throw new Error("Video route is empty");
  const selected = providers.find(videoProviderAvailable) ?? preferred;
  if (selected !== preferred) {
    console.warn(
      `Video provider ${preferred} has missing credentials — using ${selected}`,
    );
  }
  return selected;
}
