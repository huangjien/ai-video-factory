import { describe, expect, it } from "vitest";
import { platformOf, publishRefOf } from "./publish-ref.js";

describe("the platform video id a link carries", () => {
  it("reads the youtube id out of a short link", () => {
    expect(publishRefOf("https://youtu.be/dQw4w9WgXcQ")).toEqual({
      platform: "youtube",
      videoId: "dQw4w9WgXcQ",
    });
  });

  it("reads the youtube id out of a watch link", () => {
    expect(publishRefOf("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toEqual({
      platform: "youtube",
      videoId: "dQw4w9WgXcQ",
    });
  });

  it("reads the bilibili id out of a video link", () => {
    expect(
      publishRefOf("https://www.bilibili.com/video/BV11TCyztEqA"),
    ).toEqual({
      platform: "bilibili",
      videoId: "BV11TCyztEqA",
    });
  });

  it("knows the platform of a wechat share link but not its id", () => {
    // The share code is NOT the platform's video id: `videos` keys
    // wechat rows by `export/<id>`, which the link never carries.
    expect(publishRefOf("https://weixin.qq.com/sph/AnkUR2GAl")).toEqual({
      platform: "wechat",
      videoId: null,
    });
  });

  it("reads the douyin item id out of a video link", () => {
    expect(publishRefOf("https://www.douyin.com/video/7234567890123456789")).toEqual({
      platform: "douyin",
      videoId: "7234567890123456789",
    });
  });

  it("knows the platform of a douyin share link but not its id", () => {
    expect(publishRefOf("https://v.douyin.com/iR7E6x9R/")).toEqual({
      platform: "douyin",
      videoId: null,
    });
  });

  it("yields nothing for a link this repo did not publish", () => {
    expect(publishRefOf("https://example.com/watch/abc")).toBeNull();
    expect(platformOf("https://example.com/watch/abc")).toBeNull();
  });

  it("yields nothing for a string that is not a link", () => {
    expect(publishRefOf("not a url")).toBeNull();
    expect(publishRefOf("")).toBeNull();
  });

  it("does not mistake a short youtube code for an id", () => {
    // The id is 11 characters; anything shorter is a share code.
    expect(publishRefOf("https://youtu.be/abc")).toEqual({
      platform: "youtube",
      videoId: null,
    });
  });
});
