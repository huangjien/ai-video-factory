import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DOUYIN_TOKEN_PATH,
  DOUYIN_VIDEO_CREATE_PATH,
  DOUYIN_VIDEO_UPLOAD_PATH,
  DouyinUploadError,
  exchangeCodeForToken,
  readClientSecret,
  uploadDouyin,
} from "./uploader.js";
import type { DouyinPackage } from "./schemas.js";

/** Same shape as the injected fetch seam; a local alias (not `typeof fetch`)
 *  so the mock's initializer does not reference itself. */
type FetchImpl = typeof fetch;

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

const PKG: DouyinPackage = {
  title: "鸿门宴",
  description: "一段说明文字",
  topics: ["历史", "楚汉"],
  cover_prompt: "a banquet scene",
};

let tmpDirs: string[] = [];
const makeTmp = (prefix: string): string => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe("readClientSecret", () => {
  it("reads client_key and client_secret", async () => {
    const dir = makeTmp("dy-secret-");
    const file = path.join(dir, "douyin-client-secret.json");
    writeFileSync(
      file,
      JSON.stringify({ client_key: "k1", client_secret: "s1", extra: 2 }),
    );
    expect(await readClientSecret(file)).toEqual({
      client_key: "k1",
      client_secret: "s1",
    });
  });

  it("rejects JSON missing either field", async () => {
    const dir = makeTmp("dy-secret-bad-");
    const file = path.join(dir, "bad.json");
    writeFileSync(file, JSON.stringify({ client_key: "only-key" }));
    await expect(readClientSecret(file)).rejects.toThrow(
      /must contain client_key and client_secret/,
    );
    await expect(readClientSecret(file)).rejects.toThrow(DouyinUploadError);
  });
});

describe("exchangeCodeForToken", () => {
  it("posts the authorization_code grant and returns token + open id", async () => {
    const { fetch, calls } = fetchScript([
      () => json(200, { data: { access_token: "at1", open_id: "oid1" } }),
    ]);
    const result = await exchangeCodeForToken({
      clientKey: "k1",
      clientSecret: "s1",
      code: "authcode",
      fetchImpl: fetch,
    });
    expect(result).toEqual({ accessToken: "at1", openId: "oid1" });
    expect(calls[0]?.url).toBe(`https://open.douyin.com${DOUYIN_TOKEN_PATH}`);
    expect(calls[0]?.headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    const body = new URLSearchParams(await calls[0]?.text());
    expect(body.get("client_key")).toBe("k1");
    expect(body.get("client_secret")).toBe("s1");
    expect(body.get("code")).toBe("authcode");
    expect(body.get("grant_type")).toBe("authorization_code");
  });

  it("omits openId when the response has none", async () => {
    const { fetch } = fetchScript([
      () => json(200, { data: { access_token: "at2" } }),
    ]);
    const result = await exchangeCodeForToken({
      clientKey: "k",
      clientSecret: "s",
      code: "c",
      fetchImpl: fetch,
    });
    expect(result).toEqual({ accessToken: "at2" });
  });

  it("surfaces the API's description and error code on failure", async () => {
    const { fetch } = fetchScript([
      () => json(400, { error_code: 10007, description: "code 已过期" }),
    ]);
    await expect(
      exchangeCodeForToken({
        clientKey: "k",
        clientSecret: "s",
        code: "expired",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/token exchange failed: code 已过期/);
    await expect(
      exchangeCodeForToken({
        clientKey: "k",
        clientSecret: "s",
        code: "expired",
        fetchImpl: fetchScript([
          () => json(400, { error_code: 10007, description: "code 已过期" }),
        ]).fetch,
      }),
    ).rejects.toSatisfy(
      (e: DouyinUploadError) =>
        e.apiCode === "10007" && e instanceof DouyinUploadError,
    );
  });
});

describe("uploadDouyin", () => {
  const videoPath = (dir: string): string => {
    const file = path.join(dir, "final-vertical.mp4");
    writeFileSync(file, "fake-mp4-bytes");
    return file;
  };

  it("runs create → upload → commit and returns the ids", async () => {
    const dir = makeTmp("dy-upload-");
    const { fetch, calls } = fetchScript([
      () =>
        json(200, {
          data: {
            video: {
              video_id: "vid9",
              upload_url: "https://upload.douyin.com/one-time",
            },
          },
        }),
      () => json(200, {}),
      () => json(200, { data: { item_id: "item77" } }),
    ]);
    const result = await uploadDouyin({
      videoPath: videoPath(dir),
      pkg: PKG,
      accessToken: "tok 1&2",
      fetchImpl: fetch,
    });
    expect(result).toEqual({ item_id: "item77", video_id: "vid9" });

    // 1. create: access_token in the query (URL-encoded), fields in the form body.
    expect(calls[0]?.url).toBe(
      `https://open.douyin.com${DOUYIN_VIDEO_CREATE_PATH}?access_token=${encodeURIComponent("tok 1&2")}`,
    );
    const createBody = new URLSearchParams(await calls[0]?.text());
    expect(createBody.get("title")).toBe("鸿门宴");
    expect(createBody.get("text")).toBe("一段说明文字");
    expect(createBody.get("topics")).toBe("历史,楚汉");

    // 2. upload: the file goes to the one-time URL from create, as multipart.
    expect(calls[1]?.url).toBe("https://upload.douyin.com/one-time");
    expect(calls[1]?.method).toBe("POST");
    const form = await calls[1]?.formData();
    const data = form?.get("data");
    expect(data).toBeInstanceOf(File);
    expect((data as File).name).toBe("final-vertical.mp4");
    expect(Buffer.from(await (data as File).arrayBuffer()).toString()).toBe(
      "fake-mp4-bytes",
    );
    expect(form?.get("cover")).toBeNull();

    // 3. commit: video_id, title and topics again on the upload endpoint.
    expect(calls[2]?.url).toBe(
      `https://open.douyin.com${DOUYIN_VIDEO_UPLOAD_PATH}?access_token=${encodeURIComponent("tok 1&2")}`,
    );
    const commitBody = new URLSearchParams(await calls[2]?.text());
    expect(commitBody.get("video_id")).toBe("vid9");
    expect(commitBody.get("title")).toBe("鸿门宴");
    expect(commitBody.get("topics")).toBe("历史,楚汉");
  });

  it("omits the topics field when the package has none", async () => {
    const dir = makeTmp("dy-notopics-");
    const { fetch, calls } = fetchScript([
      () => json(200, { data: { video_id: "v", upload_url: "https://u/1" } }),
      () => json(200, {}),
      () => json(200, { data: { item_id: "i" } }),
    ]);
    await uploadDouyin({
      videoPath: videoPath(dir),
      pkg: { ...PKG, topics: [] },
      accessToken: "t",
      fetchImpl: fetch,
    });
    const createBody = new URLSearchParams(await calls[0]?.text());
    expect(createBody.get("topics")).toBeNull();
    const commitBody = new URLSearchParams(await calls[2]?.text());
    expect(commitBody.get("video_id")).toBe("v");
    expect(commitBody.get("topics")).toBeNull();
  });

  it("attaches the cover file only when it exists on disk", async () => {
    const dir = makeTmp("dy-cover-");
    const cover = path.join(dir, "cover.jpg");
    writeFileSync(cover, "jpeg-bytes");
    const { fetch, calls } = fetchScript([
      () => json(200, { data: { video_id: "v", upload_url: "https://u/2" } }),
      () => json(200, {}),
      () => json(200, { data: { item_id: "i" } }),
    ]);
    await uploadDouyin({
      videoPath: videoPath(dir),
      coverPath: cover,
      pkg: PKG,
      accessToken: "t",
      fetchImpl: fetch,
    });
    const form = await calls[1]?.formData();
    const coverPart = form?.get("cover");
    expect(coverPart).toBeInstanceOf(File);
    expect((coverPart as File).name).toBe("cover.jpg");
    expect(
      Buffer.from(await (coverPart as File).arrayBuffer()).toString(),
    ).toBe("jpeg-bytes");

    // A coverPath that does not exist is skipped, not a crash.
    const { fetch: fetch2, calls: calls2 } = fetchScript([
      () => json(200, { data: { video_id: "v", upload_url: "https://u/3" } }),
      () => json(200, {}),
      () => json(200, { data: { item_id: "i" } }),
    ]);
    await uploadDouyin({
      videoPath: videoPath(dir),
      coverPath: path.join(dir, "missing.jpg"),
      pkg: PKG,
      accessToken: "t",
      fetchImpl: fetch2,
    });
    const form2 = await calls2[1]?.formData();
    expect(form2?.get("cover")).toBeNull();
  });

  it("extracts ids from flat response shapes too", async () => {
    const dir = makeTmp("dy-flat-");
    const { fetch, calls } = fetchScript([
      () => json(200, { video_id: "fv", upload_url: "https://u/4" }),
      () => json(200, {}),
      () => json(200, { aweme_id: "flat-item" }),
    ]);
    const result = await uploadDouyin({
      videoPath: videoPath(dir),
      pkg: { ...PKG, topics: [] },
      accessToken: "t",
      fetchImpl: fetch,
    });
    expect(result).toEqual({ item_id: "flat-item", video_id: "fv" });
    expect(calls).toHaveLength(3);
  });

  it("throws video/create failed with the API's message and code", async () => {
    const dir = makeTmp("dy-createfail-");
    const { fetch, calls } = fetchScript([
      () => json(200, { error_code: 10010, description: "access_token无效" }),
    ]);
    await expect(
      uploadDouyin({
        videoPath: videoPath(dir),
        pkg: PKG,
        accessToken: "t",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/video\/create failed: access_token无效/);
    expect(calls).toHaveLength(1);
    await expect(
      uploadDouyin({
        videoPath: videoPath(dir),
        pkg: PKG,
        accessToken: "t",
        fetchImpl: fetchScript([
          () =>
            json(200, { error_code: 10010, description: "access_token无效" }),
        ]).fetch,
      }),
    ).rejects.toSatisfy(
      (e: DouyinUploadError) =>
        e.apiCode === "10010" && e instanceof DouyinUploadError,
    );
  });

  it("throws when create succeeds but returns no upload_url", async () => {
    const dir = makeTmp("dy-nourl-");
    const { fetch } = fetchScript([
      () => json(200, { data: { video_id: "v" } }),
    ]);
    await expect(
      uploadDouyin({
        videoPath: videoPath(dir),
        pkg: PKG,
        accessToken: "t",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/video\/create failed/);
  });

  it("falls back to the HTTP status when the create body is not JSON", async () => {
    const dir = makeTmp("dy-createhtml-");
    const { fetch } = fetchScript([
      () => new Response("<html>boom</html>", { status: 503 }),
    ]);
    await expect(
      uploadDouyin({
        videoPath: videoPath(dir),
        pkg: PKG,
        accessToken: "t",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/video\/create failed: 503/);
  });

  it("throws file upload failed with the response text", async () => {
    const dir = makeTmp("dy-upfail-");
    const { fetch, calls } = fetchScript([
      () => json(200, { data: { video_id: "v", upload_url: "https://u/5" } }),
      () => new Response("disk full", { status: 500 }),
    ]);
    await expect(
      uploadDouyin({
        videoPath: videoPath(dir),
        pkg: PKG,
        accessToken: "t",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/file upload failed: disk full/);
    expect(calls).toHaveLength(2); // no commit after a failed upload
  });

  it("throws video/upload failed with the API's message on commit", async () => {
    const dir = makeTmp("dy-commitfail-");
    const { fetch, calls } = fetchScript([
      () => json(200, { data: { video_id: "v", upload_url: "https://u/6" } }),
      () => json(200, {}),
      () => json(200, { error_code: 21010001, message: "标题含违规内容" }),
    ]);
    await expect(
      uploadDouyin({
        videoPath: videoPath(dir),
        pkg: PKG,
        accessToken: "t",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/video\/upload failed: 标题含违规内容/);
    expect(calls).toHaveLength(3);
  });

  it("throws when the commit response carries no item id", async () => {
    const dir = makeTmp("dy-noid-");
    const { fetch } = fetchScript([
      () => json(200, { data: { video_id: "v", upload_url: "https://u/7" } }),
      () => json(200, {}),
      () => json(200, { data: {} }),
    ]);
    await expect(
      uploadDouyin({
        videoPath: videoPath(dir),
        pkg: PKG,
        accessToken: "t",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/video\/upload failed/);
  });
});
