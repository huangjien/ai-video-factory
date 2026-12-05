/** The duration of an audio file in ms, measured with ffprobe. Returns null
 *  when ffprobe is unavailable or the file is unreadable. */
export async function probeAudioDuration(file: string): Promise<number | null> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  try {
    const execFileAsync = promisify(execFile);
    const out = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      file,
    ]);
    const sec = Number.parseFloat(out.stdout.trim());
    return Number.isFinite(sec) ? Math.round(sec * 1000) : null;
  } catch {
    return null;
  }
}
