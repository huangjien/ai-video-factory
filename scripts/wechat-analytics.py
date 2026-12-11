"""Read the weekly WeChat Channels counters using the existing local session."""

import json
import logging
from pathlib import Path
import os
import sys


def counter(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value >= 0:
        return value
    if isinstance(value, str) and value.isascii() and value.isdigit():
        return int(value)
    return None


def normalize(item):
    desc = item.get("desc") or {}
    media = (desc.get("media") or [{}])[0]
    short_title = desc.get("shortTitle") or []
    if isinstance(short_title, list):
        short_title = next((entry.get("shortTitle") for entry in short_title
                            if isinstance(entry, dict) and entry.get("shortTitle")), "")
    title = short_title if isinstance(short_title, str) else ""
    if not title.strip():
        title = next((line.strip() for line in (desc.get("description") or "").splitlines()
                      if line.strip()), "")
    row = {
        "id": item.get("exportId") or item.get("objectId"),
        "title": title.strip() or "（未填写标题）",
        "publishedAtSec": counter(item.get("createTime")),
        "durationSec": counter(media.get("videoPlayLen")),
        "views": counter(item.get("readCount")),
        "likes": counter(item.get("likeCount")),
        "comments": counter(item.get("commentCount")),
        "favorites": counter(item.get("favCount")),
        "shares": counter(item.get("forwardCount")),
    }
    required = ("publishedAtSec", "durationSec", "views", "likes", "comments")
    if not isinstance(row["id"], str) or not row["id"]:
        return None
    if any(row[key] is None for key in required):
        return None
    if row["publishedAtSec"] == 0 or row["durationSec"] == 0:
        return None
    return {key: value for key, value in row.items() if value is not None}


def pull(cookie_path):
    provider = Path(os.environ.get(
        "WECHAT_PUBLISHER_DIR", Path.home() / ".config/ai-video-factory/wechat"
    )).expanduser()
    if not (provider / "channels_publisher.py").is_file():
        raise RuntimeError("未安装本地 ChannelsPublisher")
    if not cookie_path.is_file():
        raise RuntimeError("未配置登录会话")
    if cookie_path.stat().st_mode & 0o077:
        raise RuntimeError("登录凭据文件权限需设为 600")
    sys.path.insert(0, str(provider))
    from channels_publisher import ChannelsPublisher

    logging.disable(logging.CRITICAL)
    client = ChannelsPublisher(cookie_path.read_text().strip())
    try:
        client.load_env_from_auth(client.auth_data())
        if not client.finder_id:
            raise ValueError("missing account")
    except Exception:
        raise RuntimeError("账号校验失败，请检查本地会话是否过期") from None

    page_size = 20
    rows = {}
    seen = set()
    skipped = 0
    for page in range(1, 101):
        data = client.post_list(page_size=page_size, current_page=page)
        items = data.get("list")
        if not isinstance(items, list):
            raise RuntimeError("作品列表响应格式变化")
        new_items = 0
        for item in items:
            key = item.get("objectId") or item.get("exportId")
            if key and key in seen:
                continue
            if key:
                seen.add(key)
            new_items += 1
            if counter(item.get("visibleType")) != 1 or counter(item.get("status")) != 1:
                continue
            if counter((item.get("desc") or {}).get("mediaType")) != 4:
                continue
            row = normalize(item)
            if row:
                rows[row["id"]] = row
            else:
                skipped += 1
        total = counter(data.get("totalCount"))
        if not items or (total is not None and page * page_size >= total):
            break
        if new_items == 0:
            raise RuntimeError("作品列表分页返回重复数据")
        if total is None and len(items) < page_size:
            break
    else:
        raise RuntimeError("作品列表超过 100 页")
    return {"rows": list(rows.values()), "skipped": skipped}


if __name__ == "__main__":
    try:
        print(json.dumps(pull(Path(sys.argv[1])), ensure_ascii=False))
    except RuntimeError as error:
        # Never pass exception text from the third-party transport to weekly logs.
        safe = {
            "未安装本地 ChannelsPublisher", "未配置登录会话", "登录凭据文件权限需设为 600",
            "账号校验失败，请检查本地会话是否过期", "作品列表响应格式变化",
            "作品列表分页返回重复数据", "作品列表超过 100 页",
        }
        sys.exit(str(error) if str(error) in safe else "作品统计接口请求失败")
    except Exception as error:
        sys.exit(f"作品统计读取失败（{type(error).__name__}）")
