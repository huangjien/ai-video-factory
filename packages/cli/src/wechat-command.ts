import { execFile, type ExecFileException } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { buildFallbackPackage, clampChars } from "@video/bilibili";
import { parseArticleLenient } from "@video/draft";
import { probeVideoMetaOrNull } from "@video/media";
import type { Command } from "commander";
import { parse, stringify } from "yaml";
import { findRepoRoot } from "./repo-root.js";
import { resolveProjectDir, slugForProjectRoot } from "./project-path.js";
import {
  wechatCookieFile,
  wechatPython,
  wechatRefreshPython,
} from "./wechat-local.js";

const execFileAsync = promisify(execFile);
const assistantUrl = "https://channels.weixin.qq.com/";

/** The short title the Channels uploader accepts: punctuation stripped, and
 *  when the result is under six characters the publish payload appends
 *  " 微信视频号" — an auto-suffix that reads like a fallback, not a hook. */
export function wechatUploadTitle(title: string): string {
  const shortTitle = title.replace(/[^\p{L}\p{N}\s]/gu, "").trim();
  return clampChars(
    [...shortTitle].length >= 6
      ? shortTitle
      : `${shortTitle} 微信视频号`.trim(),
    16,
  );
}

/** Pre-publish warnings from the 12 月 聊斋 batch on WeChat Channels:
 *  the low-view uploads (大鼠 10, 口技 7) carried zero topics and a
 *  suffix-padded title; the high-view ones (毛大福 1298, 耳中人 623,
 *  画马 515) carried 5 topics, and the top one was 9:16 full-screen. */
export function wechatPreflight(input: {
  title: string;
  topics: string[];
  width: number;
  height: number;
}): string[] {
  const issues: string[] = [];
  if (input.topics.length < 3) {
    issues.push(
      `话题只有 ${input.topics.length} 个（建议 3–5 个）：在 bilibili/package.yaml 的 tags 或 article.md 补关键词`,
    );
  }
  if ([...input.title.replace(/[^\p{L}\p{N}\s]/gu, "").trim()].length < 6) {
    issues.push(
      `短标题「${input.title}」不足 6 字，发布后会被补成「${wechatUploadTitle(input.title)}」；改成 6–16 字钩子标题`,
    );
  }
  if (input.width > input.height) {
    issues.push(
      `成片是横屏 ${input.width}×${input.height}；竖屏 9:16 在信息流里满屏更占优（有 vertical/ 时加 --vertical）`,
    );
  }
  return issues;
}

async function optionalText(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function readTags(yaml: string): string[] {
  try {
    const tags: unknown = parse(yaml)?.tags;
    return Array.isArray(tags)
      ? tags.filter((tag): tag is string => typeof tag === "string")
      : [];
  } catch {
    return [];
  }
}

interface WechatOptions {
  cwd?: string;
  vertical?: boolean;
  video?: string;
  cover?: string;
  upload?: boolean;
  force?: boolean;
}

/** Auth-side failures a cookie refresh fixes: 300333 (auth_data incomplete)
 *  and 300334 (dead session). 300002 is a content-filter reject — refreshing
 *  cannot clear it and retrying is proven useless there. */
export function wechatAuthExpired(output: string | undefined): boolean {
  return /errCode=30033[34]/.test(output ?? "");
}

async function packageWechat(
  project: string,
  opts: WechatOptions,
): Promise<string> {
  const resolved = resolveProjectDir(project, opts.cwd);
  if (!resolved.ok) throw new Error(resolved.message);

  const root = resolved.root;
  const source = opts.vertical ? path.join(root, "vertical") : root;
  const video = opts.video
    ? path.resolve(opts.video)
    : path.join(source, "output", "final-mixed.mp4");
  if (!(await isFile(video))) {
    throw new Error(
      `找不到成片 ${video}。请先渲染成片，或用 --video 指定 MP4。`,
    );
  }
  if (path.extname(video).toLowerCase() !== ".mp4") {
    throw new Error(`请选择 MP4 成片：${video}`);
  }
  const media = await probeVideoMetaOrNull(video);
  if (!media || media.durationSec <= 0) {
    throw new Error(`无法读取视频 ${video}，请检查文件和 ffprobe。`);
  }
  if (opts.vertical && media.height <= media.width) {
    throw new Error(
      `--vertical 需要竖屏成片，当前为 ${media.width}×${media.height}。`,
    );
  }

  const [sourceArticle, biliYaml] = await Promise.all([
    optionalText(path.join(source, "article.md")),
    optionalText(path.join(root, "bilibili", "package.yaml")),
  ]);
  const article =
    sourceArticle ||
    (source !== root ? await optionalText(path.join(root, "article.md")) : "");
  const fallback = buildFallbackPackage({ article });
  const title = clampChars(
    article ? fallback.title : slugForProjectRoot(root),
    50,
  );
  const hook = article
    .match(/^>\s*\*\*Hook\*\*[^\r\n:]*[:：][ \t]*(.*)(?:\r?\n>[ \t]*(.*))?/m)
    ?.slice(1)
    .filter(Boolean)
    .join(" ")
    .trim();
  const description = clampChars(
    hook ||
      ((fallback.description === "untitled"
        ? title
        : fallback.description
      ).split(/\n\s*\n/)[0] ??
        title),
    200,
  );
  const tags = readTags(biliYaml);
  const topics = [
    ...new Set(
      (tags.length > 0 ? tags : fallback.tags)
        .map((tag) => tag.trim().replace(/^#+/, "").replace(/\s+/g, ""))
        .filter(Boolean),
    ),
  ].slice(0, 5);
  const caption = [description, topics.map((topic) => `#${topic}`).join(" ")]
    .filter(Boolean)
    .join("\n\n");

  const out = path.join(root, opts.vertical ? "wechat-vertical" : "wechat");
  let cover = opts.cover ? path.resolve(opts.cover) : undefined;
  if (cover && !(await isFile(cover))) {
    throw new Error(`找不到封面：${cover}`);
  }
  if (!cover && !opts.video) {
    const brandedCover = path.join(
      source,
      "youtube",
      media.height > media.width ? "thumbnail-vertical.jpg" : "thumbnail.jpg",
    );
    if (await isFile(brandedCover)) cover = brandedCover;
  }

  await mkdir(out, { recursive: true });
  if (!cover) {
    const frame = await execFileAsync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-ss",
        String(Math.min(media.durationSec * 0.1, 15)),
        "-i",
        video,
        "-map",
        "0:v:0",
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-c:v",
        "mjpeg",
        "-q:v",
        "2",
        "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
    );
    if (frame.stdout.length === 0)
      throw new Error("成片未能提取封面，请用 --cover 指定图片。");
    cover = path.join(out, "cover.jpg");
    await writeFile(cover, frame.stdout);
  }

  const videoPath = path.relative(out, video);
  const coverPath = path.relative(out, cover);
  const preflight = wechatPreflight({
    title,
    topics,
    width: media.width,
    height: media.height,
  });
  await Promise.all([
    writeFile(
      path.join(out, "package.yaml"),
      stringify({
        title,
        description,
        topics,
        video: videoPath,
        cover: coverPath,
        width: media.width,
        height: media.height,
        duration_sec: media.durationSec,
      }),
    ),
    writeFile(path.join(out, "post.txt"), `${caption}\n`),
    writeFile(
      path.join(out, "CHECKLIST.md"),
      [
        "# 微信视频号发布清单",
        "",
        "发布前检查：",
        "- [ ] 话题 3–5 个：post.txt 末尾已带 #，发表页确认识别",
        `- [ ] 短标题 6–16 字：发布标题为「${wechatUploadTitle(title)}」`,
        "- [ ] 封面用一句 8–12 字大字标题或钩子，缩到信息流缩略图仍读得清",
        "- [ ] 竖屏 9:16 满屏更占优；横屏需确认主体和字幕在信息流可读",
        "- [ ] 动态描述前两行有钩子",
        "",
        ...(preflight.length > 0
          ? ["⚠ 本次检查：", ...preflight.map((w) => `- ${w}`), ""]
          : []),
        `1. 打开 [视频号助手](${assistantUrl})，用创建视频号的微信号扫码，选择对应账号。`,
        `2. 上传成片 \`${videoPath}\`（${media.width}×${media.height}），设置封面 \`${coverPath}\`。`,
        `3. 短标题使用「${title}」，动态描述贴入 \`post.txt\` 的内容，并确认话题识别。`,
        "4. 在手机预览检查画面、声音、字幕和封面裁切，确认后发表。",
        "",
        "文件路径相对于本目录，实际上传限制以发表页提示为准。",
        "",
      ].join("\n"),
    ),
  ]);
  console.log(
    `已生成微信视频号发布包 ${out}（${media.width}×${media.height}）`,
  );
  if (preflight.length > 0) {
    console.log("⚠ 微信发布前检查：");
    for (const issue of preflight) console.log(`  - ${issue}`);
  }
  return out;
}

export async function publishWechat(
  project: string,
  opts: WechatOptions,
): Promise<void> {
  const resolved = resolveProjectDir(project, opts.cwd);
  if (!resolved.ok) throw new Error(resolved.message);
  const root = resolved.root;
  const source = opts.vertical ? path.join(root, "vertical") : root;
  const { frontmatter, proseBody } = parseArticleLenient(
    await readFile(path.join(source, "article.md"), "utf8"),
  );
  if (frontmatter.language !== "zh-CN" && !opts.force) {
    console.log("微信视频号仅发布中文成片，已跳过（--force 可越过此守卫）。");
    return;
  }
  const out = await packageWechat(project, opts);
  const metadata = parse(
    await readFile(path.join(out, "package.yaml"), "utf8"),
  );
  const video = path.resolve(out, metadata.video);
  const { loadOrCompileStoryboard } = await import("@video/video-renderer");
  const { writeQaArtifacts } = await import("@video/qa");
  const { renderPlan } = await loadOrCompileStoryboard(source);
  const qa = await writeQaArtifacts(source, renderPlan, video);
  if (qa.findings.some((finding) => finding.level === "error")) {
    throw new Error(
      "微信视频号发布已暂停：成片未通过 QA，见 qa/render-report.json。",
    );
  }
  const script = path.join(
    findRepoRoot(opts.cwd ?? process.cwd()),
    "scripts",
    "wechat-upload.py",
  );
  const cookie = wechatCookieFile();
  if (!(await isFile(cookie)))
    throw new Error(`微信视频号登录凭据缺失：${cookie}`);
  const request = {
    ...metadata,
    title: wechatUploadTitle(metadata.title),
    video,
    cover: path.resolve(out, metadata.cover),
    collection: /欧[·・\s]?亨利|O[.\s]+Henry/i.test(
      `${metadata.title}\n${proseBody.split(/^##\s+Scenes/m)[0]}`,
    )
      ? "欧亨利短篇"
      : undefined,
  };
  // 300333/300334 mean the stored web session died. Refresh the cookie via
  // the persistent-profile relogin (usually silent) and retry, at most 3
  // times. 300002 is a content-filter reject — a refresh cannot clear it.
  const maxAuthRetries = 3;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const { stdout } = await execFileAsync(
        wechatPython(),
        [script, out, cookie, JSON.stringify(request)],
        { timeout: 15 * 60 * 1000 },
      );
      if (stdout.trim()) console.log(stdout.trim());
      return;
    } catch (error) {
      // promisify(execFile) rejects with ExecFileException, which carries
      // the child's stderr alongside the message.
      const execError = error as ExecFileException;
      const stderr =
        typeof execError.stderr === "string"
          ? execError.stderr.trim()
          : execError.stderr?.toString().trim();
      if (attempt >= maxAuthRetries || !wechatAuthExpired(stderr)) {
        throw new Error(
          stderr || "微信视频号发布进程未完成，请先核对内容列表。",
        );
      }
      console.log(
        `微信登录态失效，自动刷新后重试（${attempt + 1}/${maxAuthRetries}）…`,
      );
      const refresh = path.join(
        findRepoRoot(opts.cwd ?? process.cwd()),
        "scripts",
        "wechat-cookie-refresh.py",
      );
      try {
        await execFileAsync(
          wechatRefreshPython(),
          [refresh, "--timeout", "300"],
          { timeout: 6 * 60 * 1000 },
        );
      } catch (refreshError) {
        // Same ExecFileException shape as the upload call above.
        const refreshExecError = refreshError as ExecFileException;
        const detail =
          (typeof refreshExecError.stderr === "string"
            ? refreshExecError.stderr
            : refreshExecError.stderr?.toString()
          )?.trim() || "扫码超时或会话未恢复";
        throw new Error(`微信登录态自动刷新失败：${detail}`);
      }
    }
  }
}

export function registerWechat(program: Command): void {
  program
    .command("wechat")
    .argument("<project>", "project to package: topic, folder name, or path")
    .description("微信视频号发布包，默认使用原画幅成片")
    .option("--cwd <dir>", "base directory for the project")
    .option("--vertical", "use the rendered vertical version")
    .option("--video <path>", "use a specific MP4")
    .option("--cover <path>", "use a specific cover")
    .option(
      "--upload",
      "publish the approved Chinese master through WeChat Channels",
    )
    .option(
      "--force",
      "allow publishing a non-zh-CN master through the language guard",
    )
    .action(async (project: string, opts: WechatOptions) => {
      try {
        if (opts.upload) await publishWechat(project, opts);
        else await packageWechat(project, opts);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });
}
