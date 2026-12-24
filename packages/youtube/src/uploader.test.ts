import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  YouTubeUploadError,
  buildAuthUrl,
  chaptersBlock,
  deleteVideo,
  exchangeCodeForTokens,
  parseClientSecret,
  readPreparedProject,
  refreshAccessToken,
  setThumbnail,
  setVideoPrivacy,
  uploadPreparedProject,
  uploadVideo,
  YOUTUBE_MANAGE_SCOPE,
  YOUTUBE_UPLOAD_SCOPE,
  type FetchImpl,
} from "./uploader.js";

const CREDS = {
  clientId: "cid.apps.googleusercontent.com",
  clientSecret: "csec",
  refreshToken: "rtok",
};

/** Sequence-backed fetch mock: each call pops the next handler. Requests
 *  are cloned so bodies stay readable in assertions afterwards. */
function fetchScript(
  handlers: ((req: Request) => Response | Promise<Response>)[],
): { fetch: FetchImpl; calls: Request[] } {
  const calls: Request[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input as URL, init);
    calls.push(req.clone());
    const handler = handlers.shift();
    if (!handler) throw new Error("unexpected extra fetch call");
    return handler(req);
  }) as FetchImpl;
  return { fetch, calls };
}

const json = (
  status: number,
  body: unknown,
  headers?: Record<string, string>,
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

describe("parseClientSecret", () => {
  it("reads the installed (Desktop app) shape", () => {
    const { clientId, clientSecret } = parseClientSecret(
      JSON.stringify({
        installed: { client_id: "a", client_secret: "b", foo: 1 },
      }),
    );
    expect(clientId).toBe("a");
    expect(clientSecret).toBe("b");
  });

  it("reads the web shape as a fallback", () => {
    const { clientId } = parseClientSecret(
      JSON.stringify({ web: { client_id: "w", client_secret: "s" } }),
    );
    expect(clientId).toBe("w");
  });

  it("rejects JSON without client credentials", () => {
    expect(() => parseClientSecret('{"nope":1}')).toThrow(/Desktop app/);
    expect(() => parseClientSecret("not json")).toThrow(YouTubeUploadError);
  });
});

describe("chaptersBlock", () => {
  it("formats MM:SS title lines", () => {
    expect(
      chaptersBlock([
        { scene: 1, timestamp: "00:00", title: "开场" },
        { scene: 4, timestamp: "01:23", title: "Part 2" },
      ]),
    ).toBe("00:00 开场\n01:23 Part 2");
  });
});

describe("refreshAccessToken", () => {
  it("posts the refresh grant and returns the access token", async () => {
    const { fetch, calls } = fetchScript([
      () => json(200, { access_token: "at1", expires_in: 3600 }),
    ]);
    const token = await refreshAccessToken(CREDS, fetch);
    expect(token).toBe("at1");
    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
    expect(await calls[0]?.text()).toContain("grant_type=refresh_token");
  });

  it("surfaces invalid_grant with the re-auth hint", async () => {
    const { fetch } = fetchScript([
      () =>
        json(400, {
          error: "invalid_grant",
          error_description: "Token has been expired or revoked.",
        }),
    ]);
    await expect(refreshAccessToken(CREDS, fetch)).rejects.toThrow(
      /invalid_grant/,
    );
  });
});

describe("uploadVideo", () => {
  const videoBytes = new Uint8Array([1, 2, 3, 4]);

  it("opens a resumable session, PUTs the bytes, returns the id", async () => {
    const { fetch, calls } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => json(200, {}, { location: "https://upload/session/1" }),
      () => json(200, { id: "vid123" }),
    ]);
    const result = await uploadVideo({
      creds: CREDS,
      videoBytes,
      title: "鸿门宴",
      description: "desc",
      privacyStatus: "private",
      fetchImpl: fetch,
      retrySleeps: [1],
    });
    expect(result.videoId).toBe("vid123");
    expect(result.watchUrl).toBe("https://youtu.be/vid123");
    expect(calls[0]?.url).toBe("https://oauth2.googleapis.com/token");
    expect(calls[1]?.url).toContain("uploadType=resumable");
    expect(calls[1]?.headers.get("authorization")).toBe("Bearer at1");
    const initText = await calls[1]?.text();
    const initBody = JSON.parse(initText ?? "{}") as {
      snippet: { title: string };
      status: { privacyStatus: string };
    };
    expect(initBody.snippet.title).toBe("鸿门宴");
    expect(initBody.status.privacyStatus).toBe("private");
    expect(calls[2]?.url).toBe("https://upload/session/1");
    expect(calls[2]?.method).toBe("PUT");
  });

  it("does NOT retry a 403 quota error and names the quota window", async () => {
    let inits = 0;
    const { fetch } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => {
        inits += 1;
        return json(403, {
          error: {
            errors: [{ reason: "quotaExceeded" }],
            message: "quota",
          },
        });
      },
    ]);
    await expect(
      uploadVideo({
        creds: CREDS,
        videoBytes,
        title: "t",
        description: "d",
        privacyStatus: "private",
        fetchImpl: fetch,
        retrySleeps: [1, 1],
      }),
    ).rejects.toThrow(/quotaExceeded.*quota window/s);
    expect(inits).toBe(1);
  });

  it("retries a 5xx on the session init once, then succeeds", async () => {
    const { fetch } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => new Response("boom", { status: 502 }),
      () => json(200, {}, { location: "https://upload/session/2" }),
      () => json(200, { id: "vidRetry" }),
    ]);
    const result = await uploadVideo({
      creds: CREDS,
      videoBytes,
      title: "t",
      description: "d",
      privacyStatus: "unlisted",
      fetchImpl: fetch,
      retrySleeps: [1],
    });
    expect(result.videoId).toBe("vidRetry");
  });
});

describe("setThumbnail", () => {
  it("posts image bytes with the right content type", async () => {
    const { fetch, calls } = fetchScript([() => json(200, {})]);
    await setThumbnail({
      accessToken: "at1",
      videoId: "vid123",
      imageBytes: new Uint8Array([9, 9]),
      contentType: "image/png",
      fetchImpl: fetch,
    });
    expect(calls[0]?.url).toContain("thumbnails/set");
    expect(calls[0]?.url).toContain("videoId=vid123");
    expect(calls[0]?.headers.get("content-type")).toBe("image/png");
  });
});

describe("exchangeCodeForTokens", () => {
  it("posts the authorization_code grant and returns both tokens", async () => {
    const { fetch, calls } = fetchScript([
      () => json(200, { access_token: "atX", refresh_token: "rtX" }),
    ]);
    const tokens = await exchangeCodeForTokens({
      clientId: "cid",
      clientSecret: "csec",
      redirectUri: "http://localhost:PORT",
      code: "abc",
      fetchImpl: fetch,
    });
    expect(tokens).toEqual({ refreshToken: "rtX", accessToken: "atX" });
    const body = await calls[0]?.text();
    expect(body).toContain("grant_type=authorization_code");
    expect(body).toContain("code=abc");
  });

  it("rejects when the consent response lacks a refresh_token", async () => {
    const { fetch } = fetchScript([() => json(200, { access_token: "atX" })]);
    await expect(
      exchangeCodeForTokens({
        clientId: "cid",
        clientSecret: "csec",
        redirectUri: "http://localhost:PORT",
        code: "abc",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/no refresh_token.*--auth/s);
  });
});

describe("buildAuthUrl", () => {
  it("defaults to the upload-only scope with offline consent", () => {
    const url = buildAuthUrl({ clientId: "cid", redirectUri: "http://lo" });
    expect(url).toContain("https://accounts.google.com/o/oauth2/v2/auth?");
    expect(url).toContain("scope=" + encodeURIComponent(YOUTUBE_UPLOAD_SCOPE));
    expect(url).toContain("access_type=offline");
    expect(url).toContain("prompt=consent");
  });

  it("carries the manage scope when one is passed", () => {
    const url = buildAuthUrl({
      clientId: "cid",
      redirectUri: "http://lo",
      scope: YOUTUBE_MANAGE_SCOPE,
    });
    expect(url).toContain(encodeURIComponent(YOUTUBE_MANAGE_SCOPE));
  });
});

describe("setVideoPrivacy / deleteVideo", () => {
  it("updates privacy with a PUT to videos?part=status", async () => {
    const { fetch, calls } = fetchScript([() => json(200, {})]);
    await setVideoPrivacy({
      accessToken: "at1",
      videoId: "vid123",
      privacyStatus: "unlisted",
      fetchImpl: fetch,
    });
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.url).toContain("id=vid123&part=status");
    const body = JSON.parse((await calls[0]?.text()) ?? "{}") as {
      id: string;
      status: { privacyStatus: string };
    };
    expect(body).toEqual({
      id: "vid123",
      status: { privacyStatus: "unlisted" },
    });
  });

  it("setVideoPrivacy surfaces a 403 with the forbidden hint", async () => {
    const { fetch } = fetchScript([
      () =>
        json(403, {
          error: { errors: [{ reason: "forbidden" }], message: "no channel" },
        }),
    ]);
    await expect(
      setVideoPrivacy({
        accessToken: "at1",
        videoId: "v",
        privacyStatus: "public",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(
      /setVideoPrivacy failed: 403 \(forbidden\).*no YouTube channel/s,
    );
  });

  it("DELETEs the video resource", async () => {
    const { fetch, calls } = fetchScript([
      () => new Response(null, { status: 204 }),
    ]);
    await deleteVideo({
      accessToken: "at1",
      videoId: "vid/del",
      fetchImpl: fetch,
    });
    expect(calls[0]?.method).toBe("DELETE");
    expect(calls[0]?.url).toBe(
      "https://www.googleapis.com/youtube/v3/videos?id=vid%2Fdel",
    );
  });

  it("deleteVideo surfaces a non-ok response", async () => {
    const { fetch } = fetchScript([() => json(404, "gone")]);
    await expect(
      deleteVideo({ accessToken: "a", videoId: "v", fetchImpl: fetch }),
    ).rejects.toThrow(/deleteVideo failed: 404/);
  });
});

describe("uploadVideo (gaps)", () => {
  const videoBytes = new Uint8Array([1]);

  // KNOWN BUG: doFetch network failures surface as raw TypeErrors, and
  // isRetriable only accepts YouTubeUploadError(reason="network"), which
  // only tokenRequest produces — so a network failure on the PUT/init is
  // NOT retried despite the doc comment. Pinned here until fixed.
  it("a raw network failure on the PUT propagates without retry", async () => {
    const { fetch, calls } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => json(200, {}, { location: "https://s/net" }),
      () => {
        throw new TypeError("fetch failed");
      },
    ]);
    await expect(
      uploadVideo({
        creds: CREDS,
        videoBytes,
        title: "t",
        description: "d",
        privacyStatus: "private",
        fetchImpl: fetch,
        retrySleeps: [1, 1],
      }),
    ).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(3);
  });

  it("does NOT retry a 4xx on the video PUT", async () => {
    let puts = 0;
    const { fetch } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => json(200, {}, { location: "https://s/4xx" }),
      () => {
        puts += 1;
        return json(400, {
          error: { errors: [{ reason: "invalidVideo" }], message: "bad" },
        });
      },
    ]);
    await expect(
      uploadVideo({
        creds: CREDS,
        videoBytes,
        title: "t",
        description: "d",
        privacyStatus: "private",
        fetchImpl: fetch,
        retrySleeps: [1, 1],
      }),
    ).rejects.toThrow(/video upload failed: 400 \(invalidVideo\)/);
    expect(puts).toBe(1);
  });

  it("gives up after exhausting retry sleeps on 5xx", async () => {
    const { fetch } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => new Response("down", { status: 503 }),
      () => new Response("down", { status: 503 }),
      () => new Response("down", { status: 503 }),
    ]);
    await expect(
      uploadVideo({
        creds: CREDS,
        videoBytes,
        title: "t",
        description: "d",
        privacyStatus: "private",
        fetchImpl: fetch,
        retrySleeps: [1, 1],
      }),
    ).rejects.toThrow(/resumable session init failed: 503/);
  });

  it("rejects when the session init returns no Location header", async () => {
    const { fetch } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => new Response("", { status: 200 }),
    ]);
    await expect(
      uploadVideo({
        creds: CREDS,
        videoBytes,
        title: "t",
        description: "d",
        privacyStatus: "private",
        fetchImpl: fetch,
        retrySleeps: [1],
      }),
    ).rejects.toThrow(/no Location header/);
  });

  it("rejects when the upload response has no video id", async () => {
    const { fetch } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => json(200, {}, { location: "https://s/noid" }),
      () => json(200, { kind: "youtube#video" }),
    ]);
    await expect(
      uploadVideo({
        creds: CREDS,
        videoBytes,
        title: "t",
        description: "d",
        privacyStatus: "private",
        fetchImpl: fetch,
        retrySleeps: [1],
      }),
    ).rejects.toThrow(/no video id/);
  });

  it("truncates titles longer than 100 characters", async () => {
    const { fetch, calls } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => json(200, {}, { location: "https://s/long" }),
      () => json(200, { id: "vidLong" }),
    ]);
    await uploadVideo({
      creds: CREDS,
      videoBytes,
      title: "x".repeat(140),
      description: "d",
      privacyStatus: "private",
      fetchImpl: fetch,
      retrySleeps: [1],
    });
    const initBody = JSON.parse((await calls[1]?.text()) ?? "{}") as {
      snippet: { title: string };
      status: { selfDeclaredMadeForKids: boolean };
    };
    expect(initBody.snippet.title).toHaveLength(100);
    expect(initBody.status.selfDeclaredMadeForKids).toBe(false);
  });

  it("wraps a token endpoint network failure", async () => {
    const { fetch } = fetchScript([
      () => {
        throw new TypeError("ECONNREFUSED");
      },
    ]);
    await expect(refreshAccessToken(CREDS, fetch)).rejects.toThrow(
      YouTubeUploadError,
    );
    await expect(
      refreshAccessToken(
        CREDS,
        fetchScript([
          () => {
            throw new TypeError("ECONNREFUSED");
          },
        ]).fetch,
      ),
    ).rejects.toThrow(/token endpoint unreachable: ECONNREFUSED/);
  });
});

describe("readPreparedProject / uploadPreparedProject (gaps)", () => {
  it("malformed YAML and missing title get actionable errors", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "yt-bad-"));
    mkdirSync(path.join(dir, "youtube"));
    mkdirSync(path.join(dir, "output"));
    writeFileSync(path.join(dir, "output", "final-mixed.mp4"), "x");
    writeFileSync(
      path.join(dir, "youtube", "package.yaml"),
      "title: [unclosed\n",
    );
    await expect(readPreparedProject(dir)).rejects.toThrow(/not valid YAML/);
    writeFileSync(path.join(dir, "youtube", "package.yaml"), "chapters: []\n");
    await expect(readPreparedProject(dir)).rejects.toThrow(
      /no title\/description/,
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("filters malformed chapter entries and drops a non-array chapters", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "yt-chap-"));
    mkdirSync(path.join(dir, "youtube"));
    mkdirSync(path.join(dir, "output"));
    writeFileSync(
      path.join(dir, "youtube", "package.yaml"),
      [
        "title: t",
        "description: d",
        "chapters:",
        "  - timestamp: '00:00'",
        "    title: good",
        "  - timestamp: 7",
        "    title: bad-ts",
        "  - not: an object",
        "",
      ].join("\n"),
    );
    writeFileSync(path.join(dir, "output", "final-mixed.mp4"), "x");
    const prepared = await readPreparedProject(dir);
    expect(prepared.chapters).toEqual([{ timestamp: "00:00", title: "good" }]);
    rmSync(dir, { recursive: true, force: true });
  });

  it("picks the first existing thumbnail extension (png before jpg)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "yt-jpg-"));
    mkdirSync(path.join(dir, "youtube"));
    mkdirSync(path.join(dir, "output"));
    writeFileSync(
      path.join(dir, "youtube", "package.yaml"),
      "title: t\ndescription: d\n",
    );
    writeFileSync(path.join(dir, "output", "final-mixed.mp4"), "x");
    writeFileSync(path.join(dir, "youtube", "thumbnail.png"), "png");
    writeFileSync(path.join(dir, "youtube", "thumbnail.jpg"), "jpg");
    const { fetch, calls } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => json(200, {}, { location: "https://s/j" }),
      () => json(200, { id: "vidJpg" }),
      () => json(200, { access_token: "at2" }),
      () => json(200, {}),
    ]);
    const result = await uploadPreparedProject({
      creds: CREDS,
      projectRoot: dir,
      privacyStatus: "private",
      fetchImpl: fetch,
      retrySleeps: [1],
    });
    expect(result.thumbnailSet).toBe(true);
    expect(calls[4]?.headers.get("content-type")).toBe("image/png");
    rmSync(dir, { recursive: true, force: true });
  });

  it("sends image/jpeg when only thumbnail.jpg exists", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "yt-jpgonly-"));
    mkdirSync(path.join(dir, "youtube"));
    mkdirSync(path.join(dir, "output"));
    writeFileSync(
      path.join(dir, "youtube", "package.yaml"),
      "title: t\ndescription: d\n",
    );
    writeFileSync(path.join(dir, "output", "final-mixed.mp4"), "x");
    writeFileSync(path.join(dir, "youtube", "thumbnail.jpg"), "jpg");
    const { fetch, calls } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => json(200, {}, { location: "https://s/j2" }),
      () => json(200, { id: "vidJpg2" }),
      () => json(200, { access_token: "at2" }),
      () => json(200, {}),
    ]);
    const result = await uploadPreparedProject({
      creds: CREDS,
      projectRoot: dir,
      privacyStatus: "private",
      fetchImpl: fetch,
      retrySleeps: [1],
    });
    expect(result.thumbnailSet).toBe(true);
    expect(calls[4]?.headers.get("content-type")).toBe("image/jpeg");
    rmSync(dir, { recursive: true, force: true });
  });

  it("surfaces a thumbnail-set failure as YouTubeUploadError", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "yt-thumbfail-"));
    mkdirSync(path.join(dir, "youtube"));
    mkdirSync(path.join(dir, "output"));
    writeFileSync(
      path.join(dir, "youtube", "package.yaml"),
      "title: t\ndescription: d\n",
    );
    writeFileSync(path.join(dir, "output", "final-mixed.mp4"), "x");
    writeFileSync(path.join(dir, "youtube", "thumbnail.png"), "png");
    const { fetch } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => json(200, {}, { location: "https://s/tf" }),
      () => json(200, { id: "vidTF" }),
      () => json(200, { access_token: "at2" }),
      () => json(403, { error: { errors: [{ reason: "forbidden" }] } }),
    ]);
    await expect(
      uploadPreparedProject({
        creds: CREDS,
        projectRoot: dir,
        privacyStatus: "private",
        fetchImpl: fetch,
        retrySleeps: [1],
      }),
    ).rejects.toThrow(/thumbnail set failed: 403/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("readPreparedProject / uploadPreparedProject", () => {
  let dir: string;
  it("packages a prepared project and uploads with chapters leading the description", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "yt-upload-"));
    mkdirSync(path.join(dir, "youtube"));
    mkdirSync(path.join(dir, "output"));
    writeFileSync(
      path.join(dir, "youtube", "package.yaml"),
      [
        "title: 测试标题",
        'description: "正文说明 #tag"',
        "chapters:",
        "  - scene: 1",
        "    timestamp: '00:00'",
        "    title: 开场",
        "  - scene: 3",
        "    timestamp: '00:42'",
        "    title: 第二幕",
        "thumbnail_prompt: n/a",
        "shorts_hook: n/a",
        "",
      ].join("\n"),
    );
    writeFileSync(path.join(dir, "output", "final-mixed.mp4"), "mp4bytes");
    writeFileSync(path.join(dir, "youtube", "thumbnail.png"), "png");

    const { fetch, calls } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => json(200, {}, { location: "https://upload/session/x" }),
      () => json(200, { id: "vidE2E" }),
      () => json(200, { access_token: "at2" }),
      () => json(200, {}),
    ]);
    const result = await uploadPreparedProject({
      creds: CREDS,
      projectRoot: dir,
      privacyStatus: "public",
      fetchImpl: fetch,
      retrySleeps: [1],
    });
    expect(result.videoId).toBe("vidE2E");
    expect(result.thumbnailSet).toBe(true);
    // The snippet sent at session init leads with the chapters block.
    const initText = await calls[1]?.text();
    expect(initText).toBeDefined();
    const initBody = JSON.parse(initText ?? "{}") as {
      snippet: { description: string };
    };
    expect(initBody.snippet.description).toBe(
      "00:00 开场\n00:42 第二幕\n\n正文说明 #tag",
    );
  });

  it("missing package and missing video get actionable pointers", async () => {
    const empty = mkdtempSync(path.join(tmpdir(), "yt-empty-"));
    await expect(readPreparedProject(empty)).rejects.toThrow(
      /video youtube <project>/,
    );
    mkdirSync(path.join(empty, "youtube"));
    writeFileSync(
      path.join(empty, "youtube", "package.yaml"),
      "title: t\ndescription: d\n",
    );
    await expect(readPreparedProject(empty)).rejects.toThrow(
      /video make <project>/,
    );
    rmSync(empty, { recursive: true, force: true });
  });

  it("no thumbnail → thumbnailSet false, upload still succeeds", async () => {
    const bare = mkdtempSync(path.join(tmpdir(), "yt-bare-"));
    mkdirSync(path.join(bare, "youtube"));
    mkdirSync(path.join(bare, "output"));
    writeFileSync(
      path.join(bare, "youtube", "package.yaml"),
      "title: t\ndescription: d\n",
    );
    writeFileSync(path.join(bare, "output", "final-mixed.mp4"), "x");
    const { fetch } = fetchScript([
      () => json(200, { access_token: "at1" }),
      () => json(200, {}, { location: "https://s/1" }),
      () => json(200, { id: "vidNoThumb" }),
    ]);
    const result = await uploadPreparedProject({
      creds: CREDS,
      projectRoot: bare,
      privacyStatus: "private",
      fetchImpl: fetch,
      retrySleeps: [1],
    });
    expect(result.thumbnailSet).toBe(false);
    rmSync(bare, { recursive: true, force: true });
  });

  it("cleans the e2e temp dir", () => {
    rmSync(dir, { recursive: true, force: true });
    expect(true).toBe(true);
  });
});
