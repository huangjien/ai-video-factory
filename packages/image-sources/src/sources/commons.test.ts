import { afterEach, describe, expect, it, vi } from "vitest";
import { CommonsPictureSource, parseCommonsResponse } from "./commons.js";

const fetchMock = vi.hoisted(() => vi.fn());
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  fetchMock.mockReset();
});

/** A Commons `action=query` response as the API returns it (v2 output). */
function response(
  overrides: Record<string, unknown> = {},
  meta: Record<string, { value: string }> = {},
): unknown {
  return {
    query: {
      pages: [
        {
          pageid: 1,
          title: "File:Portrait of Li Shimin.jpg",
          imageinfo: [
            {
              url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Portrait.jpg",
              thumburl:
                "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Portrait.jpg/1600px-Portrait.jpg",
              descriptionurl:
                "https://commons.wikimedia.org/wiki/File:Portrait_of_Li_Shimin.jpg",
              width: 2400,
              height: 3000,
              extmetadata: {
                License: { value: "pd-old-100" },
                LicenseShortName: { value: "Public domain" },
                Artist: {
                  value: '<a href="//commons.wikimedia.org/wiki/User:X">X</a>',
                },
                LicenseUrl: {
                  value: "https://en.wikipedia.org/wiki/Public_domain",
                },
                ...meta,
              },
            },
          ],
          ...overrides,
        },
      ],
    },
  };
}

describe("parseCommonsResponse", () => {
  it("reads the license, the author and the thumbnail URL", () => {
    const out = parseCommonsResponse(response(), "li shimin portrait");
    expect(out).toHaveLength(1);
    const c = out[0]!;
    expect(c.source).toBe("commons");
    expect(c.license).toBe("PD");
    expect(c.author).toBe("X");
    // The HTML in the artist field is stripped, the tags are not kept.
    expect(c.author).not.toContain("<");
    expect(c.licenseUrl).toContain("Public_domain");
    expect(c.title).toBe("Portrait of Li Shimin.jpg");
    // The scaled thumbnail is preferred over the master file.
    expect(c.fileUrl).toContain("1600px-Portrait.jpg");
    expect(c.pageUrl).toContain("File:Portrait_of_Li_Shimin.jpg");
    expect(c.owned).toBe(false);
    expect(c.digestKey).toContain("PD");
  });

  it("drops a file Wikimedia flags as copyrighted", () => {
    const out = parseCommonsResponse(
      response({}, { Copyrighted: { value: "True" } }),
      "q",
    );
    expect(out).toHaveLength(0);
  });

  it("falls back to the short license name when the code is absent", () => {
    const out = parseCommonsResponse(
      response({}, { License: { value: "" } }),
      "q",
    );
    expect(out[0]?.license).toBe("PD");
  });

  it("survives a response that is not a Commons payload", () => {
    expect(parseCommonsResponse({}, "q")).toEqual([]);
    expect(parseCommonsResponse(null, "q")).toEqual([]);
    expect(parseCommonsResponse({ query: {} }, "q")).toEqual([]);
  });

  it("skips a page without imageinfo instead of failing the batch", () => {
    const page = (response() as { query: { pages: unknown[] } }).query
      .pages[0];
    const out = parseCommonsResponse(
      { query: { pages: [{ pageid: 2, title: "File:Broken.jpg" }, page] } },
      "q",
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.title).toBe("Portrait of Li Shimin.jpg");
  });

  it("uses the master URL and a derived page URL when the API omits them", () => {
    const page = {
      pageid: 3,
      title: "File:Scan.tiff",
      imageinfo: [
        {
          url: "https://upload.wikimedia.org/Scan.tiff",
          extmetadata: { License: { value: "cc-by-4.0" } },
        },
      ],
    };
    const out = parseCommonsResponse({ query: { pages: [page] } }, "q");
    expect(out).toHaveLength(1);
    const c = out[0]!;
    // No thumburl: the master file URL is the file URL.
    expect(c.fileUrl).toBe("https://upload.wikimedia.org/Scan.tiff");
    expect(c.pageUrl).toBe(
      "https://commons.wikimedia.org/wiki/File:Scan.tiff",
    );
    expect(c.digestKey).toBe(
      "https://upload.wikimedia.org/Scan.tiff|CC-BY-4.0",
    );
  });

  it("drops a page whose file URL is missing or empty", () => {
    const noUrl = {
      query: { pages: [{ title: "File:A.jpg", imageinfo: [{}] }] },
    };
    expect(parseCommonsResponse(noUrl, "q")).toEqual([]);
    const emptyUrl = {
      query: { pages: [{ title: "File:A.jpg", imageinfo: [{ url: "" }] }] },
    };
    expect(parseCommonsResponse(emptyUrl, "q")).toEqual([]);
  });

  it("keeps unknown sizes as null and tolerates a missing title", () => {
    const page = {
      imageinfo: [
        {
          url: "https://upload.wikimedia.org/x.jpg",
          thumburl: "https://upload.wikimedia.org/t.jpg",
        },
      ],
    };
    const out = parseCommonsResponse({ query: { pages: [page] } }, "q");
    expect(out).toHaveLength(1);
    const c = out[0]!;
    expect(c.title).toBe("");
    expect(c.width).toBeNull();
    expect(c.height).toBeNull();
    expect(c.pageUrl).toBe("https://commons.wikimedia.org/wiki/");
    expect(c.licenseUrl).toBe("");
    expect(c.author).toBe("");
  });
});

describe("CommonsPictureSource", () => {
  // The stub honors only the abort contract of fetch: an aborted signal
  // rejects, everything else answers with the canned JSON body.
  function stubJson(body: unknown): void {
    fetchMock.mockImplementation(
      async (_url: unknown, init?: { signal?: AbortSignal }) => {
        if (init?.signal?.aborted) {
          throw new Error("This operation was aborted");
        }
        return { ok: true, status: 200, json: async () => body };
      },
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  }

  const searchOpts = { limit: 7 };

  it("queries the API with the search terms, a bitmap filter and the limit", async () => {
    stubJson(response());
    const source = new CommonsPictureSource({ apiBase: "https://api.test" });
    const out = await source.search("li shimin portrait", searchOpts);
    expect(out).toHaveLength(1);
    expect(out[0]?.query).toBe("li shimin portrait");
    const asked = String(fetchMock.mock.calls[0]?.[0]);
    expect(asked.startsWith("https://api.test?")).toBe(true);
    expect(asked).toContain(
      "gsrsearch=li%20shimin%20portrait%20filetype%3Abitmap",
    );
    expect(asked).toContain("gsrlimit=7");
    expect(asked).toContain("iiurlwidth=1600");
    expect(asked).toContain("gsrnamespace=6");
  });

  it("honors a custom thumbnail width and the default API base", async () => {
    stubJson(response());
    const source = new CommonsPictureSource({ thumbWidth: 800 });
    const asked = await source.search("q", searchOpts).then(
      () => String(fetchMock.mock.calls[0]?.[0]),
    );
    expect(asked).toContain("iiurlwidth=800");
    expect(asked.startsWith("https://commons.wikimedia.org/w/api.php?")).toBe(
      true,
    );
  });

  it("gives up when the caller aborts the search mid-flight", async () => {
    const controller = new AbortController();
    // fetchJson swaps the caller's signal for its own controller, so the
    // stub mimics fetch's reaction to the *effective* signal aborting.
    fetchMock.mockImplementation(
      async (_url: unknown, init?: { signal?: AbortSignal }) => {
        // Manual deferred — the repo's TS lib target predates
        // `Promise.withResolvers` (same pattern as packages/llm/retry.ts).
        let reject: (reason: unknown) => void = () => {};
        const promise = new Promise<unknown>((_, rej) => {
          reject = rej;
        });
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("This operation was aborted")),
        );
        return promise;
      },
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const source = new CommonsPictureSource({ apiBase: "https://api.test" });
    const pending = source.search("q", { limit: 1, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow("This operation was aborted");
    expect(fetchMock).toHaveBeenCalled();
  });

  it("answers nothing and stays offline for a blank query", async () => {
    stubJson(response());
    const source = new CommonsPictureSource({ apiBase: "https://api.test" });
    expect(await source.search("   ", searchOpts)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(source.name).toBe("commons");
    expect(source.offline).toBe(false);
  });
});
