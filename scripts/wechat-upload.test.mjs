import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";

const REPO = path.resolve(import.meta.dirname, "..");
const SCRIPT = path.join(REPO, "scripts/wechat-upload.py");

/** Run `claim_post` in the Python script and bring the answer back as JSON.
 *
 *  The uploader is Python (it drives the local ChannelsPublisher), so
 *  its matching logic is exercised the same way: a real interpreter,
 *  the real module, the real function. */
function claim(items, want) {
  const program = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("wechat_upload", ${JSON.stringify(SCRIPT)})
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
items = json.loads(sys.argv[1])
want = json.loads(sys.argv[2])
found = module.claim_post(items, want)
print(json.dumps(found.get("objectId") if found else None))
`;
  const out = execFileSync(
    "python3",
    ["-c", program, JSON.stringify(items), JSON.stringify(want)],
    {
      encoding: "utf8",
    },
  );
  return JSON.parse(out.trim());
}

function post(objectId, title, description, createTime) {
  return {
    objectId,
    exportId: objectId,
    createTime,
    desc: { shortTitle: [{ shortTitle: title }], description },
  };
}

describe("claim_post", () => {
  it("claims the post whose object id the last receipt recorded", () => {
    const items = [
      post("export/AAA", "别的标题", "别的正文", 100),
      post("export/BBB", "本片", "正文", 200),
    ];
    expect(
      claim(items, {
        object_id: "export/BBB",
        title: "别的标题",
        description: "别的正文",
        since: 0,
      }),
    ).toBe("export/BBB");
  });

  it("claims the post whose body is exactly what was sent", () => {
    const body = "一句正文 #标签一 #标签二";
    const items = [
      post("export/AAA", "别的标题", "别的正文", 100),
      post("export/BBB", "本片", body, 200),
    ];
    expect(claim(items, { title: "本片", description: body, since: 0 })).toBe(
      "export/BBB",
    );
  });

  it("claims the post by title when the platform rewrote the body", () => {
    // The platform drops a hashtag that is a prefix of another, so the
    // live body no longer matches what we sent.
    const items = [
      post(
        "export/AAA",
        "科幻作者的三难困境",
        "正文 #科幻创作 #写作方法 #创意写作",
        500,
      ),
    ];
    expect(
      claim(items, {
        title: "科幻作者的三难困境",
        description: "正文 #科幻创作 #写作方法 #创意写作 #科幻",
        since: 400,
      }),
    ).toBe("export/AAA");
  });

  it("leaves an older post with the same title alone", () => {
    const items = [post("export/AAA", "玄武门之变", "旧正文", 100)];
    expect(
      claim(items, { title: "玄武门之变", description: "新正文", since: 400 }),
    ).toBeNull();
  });

  it("claims the newest of several same-title posts inside the window", () => {
    const items = [
      post("export/AAA", "玄武门之变", "旧正文", 100),
      post("export/BBB", "玄武门之变", "新正文", 500),
      post("export/CCC", "玄武门之变", "更新正文", 600),
    ];
    expect(
      claim(items, {
        title: "玄武门之变",
        description: "找不到的正文",
        since: 400,
      }),
    ).toBe("export/CCC");
  });

  it("claims nothing when the title and the body are both absent", () => {
    const items = [post("export/AAA", "别的标题", "别的正文", 100)];
    expect(
      claim(items, { title: "本片", description: "正文", since: 50 }),
    ).toBeNull();
  });
});
