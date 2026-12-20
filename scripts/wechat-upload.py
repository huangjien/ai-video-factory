"""Publish a prepared Chinese master through a locally installed ChannelsPublisher."""

import fcntl
import json
import logging
import os
import datetime
from pathlib import Path
import re
import sys
import time
from urllib.parse import urlparse


def write_json(path, data):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=False) + "\n")
    temporary.replace(path)


def normalize(text):
    """The platform's body, compared the way it reads: spaces collapsed."""
    return " ".join((text or "").split())


def short_title(item):
    """The post's short title — the platform keeps it apart from the body."""
    entries = (item.get("desc") or {}).get("shortTitle") or []
    for entry in entries:
        if isinstance(entry, dict) and entry.get("shortTitle"):
            return str(entry["shortTitle"])
        if isinstance(entry, str) and entry:
            return entry
    return ""


def claim_post(items, want):
    """Find the post that belongs to this upload.

    Three ways to recognise it, strongest first:

      1. the object id a previous receipt recorded — the same cut again;
      2. the exact body we posted — the common case;
      3. the same short title, created no earlier than this attempt.

    (3) exists because the platform rewrites the body: it drops a
    hashtag that is a prefix of another ("#科幻" beside "#科幻创作"),
    so the body stops matching what we sent — and a body-only match
    then reports a post that is already live as never confirmed, and
    the receipt is never written.
    """
    object_id = want.get("object_id")
    if object_id:
        for item in items:
            if (item.get("objectId") or item.get("exportId")) == object_id:
                return item
    description = normalize(want.get("description") or "")
    if description:
        for item in items:
            text = normalize((item.get("desc") or {}).get("description", ""))
            if text and text == description:
                return item
    title = (want.get("title") or "").strip()
    since = want.get("since")
    if title:
        candidates = []
        for item in items:
            if short_title(item).strip() != title:
                continue
            created = item.get("createTime") or 0
            if since is not None and created < since:
                continue
            candidates.append((created, item))
        if candidates:
            candidates.sort(key=lambda pair: pair[0])
            return candidates[-1][1]
    return None


def run(directory, cookie_path, request):
    provider = Path(os.environ.get(
        "WECHAT_PUBLISHER_DIR", Path.home() / ".config/ai-video-factory/wechat"
    )).expanduser()
    if not (provider / "channels_publisher.py").is_file():
        raise RuntimeError("缺少本地 ChannelsPublisher，请按 README 配置。")
    sys.path.insert(0, str(provider))
    from channels_publisher import ChannelsPublisher, BASE, parse_mp4_meta

    pending = directory / "upload-pending.json"
    receipt = directory / "upload.json"
    logging.disable(logging.CRITICAL)

    class Publisher(ChannelsPublisher):
        step = "auth"

        def _pick_cdn_host(self):
            host = super()._pick_cdn_host()
            if not host.endswith(".video.qq.com") or "/" in host:
                raise RuntimeError("unexpected CDN host")
            return host

        def _post_json(self, url, body, *args, **kwargs):
            self.step = urlparse(url).path
            publishing = self.step.endswith("/post_create")
            if publishing:
                location = body["objectDesc"]["location"]
                if location or any(body[key] for key in
                                   ("latitude", "longitude", "feedLatitude", "feedLongitude")):
                    raise RuntimeError("unexpected location")
                write_json(pending, {
                    "account": self.finder_id,
                    # When the attempt began: a later run claims the post
                    # by title only if it was created no earlier than this.
                    "started_at": getattr(self, "started_at", None),
                    "title": getattr(self, "title", None),
                })
            try:
                return super()._post_json(url, body, *args, **kwargs)
            except RuntimeError as error:
                # Preserve the marker after transport failures and lost replies.
                if publishing and re.search(r"['\"]errCode['\"]:\s*-?[1-9]\d*", str(error)):
                    pending.unlink(missing_ok=True)
                raise

        def resolve_publish_link(self, **kwargs):
            # The upstream helper may fall back to an unrelated recent post.
            # Resolve the exact video here before changing its visibility.
            return {}

        def collection_request(self, endpoint, data):
            return self._post_json(
                "/collection/" + endpoint, self._common_body({
                    "collectionBusinessType": 0, **data,
                }), referer=BASE + "/platform/post/list?tab=collection",
                use_micro=True,
            ).get("data") or {}

    if cookie_path.stat().st_mode & 0o077:
        raise RuntimeError("登录凭据文件权限过宽，需设为 600。")
    client = Publisher(cookie_path.read_text().strip())
    description = request["description"]
    width = request.get("width")
    height = request.get("height")
    duration = request.get("duration_sec")
    if width is None or height is None or duration is None:
        video_width, video_height, video_duration = parse_mp4_meta(request["video"])
        width = width if width is not None else video_width
        height = height if height is not None else video_height
        duration = duration if duration is not None else round(video_duration, 3)
    expected = " ".join([description, *("#" + t for t in request["topics"])])
    previous = json.loads(receipt.read_text()) if receipt.exists() else {}
    if previous.get("watchUrl") and (
        not request.get("collection") or previous.get("collection") == request["collection"]
    ):
        print(previous["watchUrl"])
        return

    started = int(time.time())
    client.started_at = started
    client.title = request["title"]

    def attempt_floor():
        """When the attempt that may have created the post began.

        The pending marker carries it, so a later run still recognises
        the post it published a moment ago.
        """
        if pending.exists():
            try:
                marked = json.loads(pending.read_text()).get("started_at")
                if isinstance(marked, int) and marked > 0:
                    return marked
            except (OSError, ValueError):
                pass
        return started

    def find_post():
        for page in range(1, 6):
            items = client.post_list(page_size=20, current_page=page).get("list") or []
            found = claim_post(items, {
                "object_id": previous.get("objectId"),
                "title": request["title"],
                "description": expected,
                "since": attempt_floor(),
            })
            if found is not None:
                return found
            if len(items) < 20:
                break
        return None

    def add_to_collection(item, name):
        info = client.collection_request("get_collection_list", {
            "pageNum": 1, "pageSize": 100, "collectionScene": 0,
        })
        matches = [c for c in info.get("collectionList", [])
                   if (c.get("name") or c.get("collectionName") or c.get("title")) == name]
        if len(matches) != 1:
            raise RuntimeError("collection lookup failed")
        collection_id = matches[0].get("collectionId") or matches[0]["id"]
        object_id = item["objectId"]

        def contains_post():
            for page in range(1, 21):
                data = client.collection_request("get_collection_feed_list", {
                    "pageNum": page, "pageSize": 20, "collectionId": collection_id,
                })
                rows = data.get("objectInfo") or []
                if any((row.get("feed") or {}).get("objectId") == object_id for row in rows):
                    return True
                if len(rows) < 20:
                    return False
            raise RuntimeError("collection has more than 400 entries")

        for attempt in range(12):
            if contains_post():
                return
            try:
                client.collection_request("mod_collection_feed", {
                    "collectionId": collection_id, "opType": 1,
                    "objectInfo": [{"objectId": object_id}],
                })
            except Exception:
                # A freshly published video may still be under moderation.
                if attempt == 11:
                    raise
            time.sleep(10)
        if not contains_post():
            raise RuntimeError("collection membership was not confirmed")

    try:
        client.load_env_from_auth(client.auth_data())
        if not client.finder_id:
            raise RuntimeError("missing account")
        if pending.exists() and json.loads(pending.read_text()).get("account") != client.finder_id:
            raise RuntimeError("pending request belongs to a different account")
        item = find_post()
        if item is None and not pending.exists() and not previous:
            client.publish(request["video"], description, request["title"],
                           request["topics"], location=None, cover_path=request["cover"])
        for _ in range(12):
            if item is not None:
                break
            time.sleep(5)
            item = find_post()
        if item is None:
            raise RuntimeError("post has not been confirmed")
        export_id = item.get("exportId") or item["objectId"]
        if item.get("visibleType") != 1:
            client.update_visible(export_id, 1)
            item = find_post()
        if not item or item.get("visibleType") != 1:
            raise RuntimeError("public visibility has not been confirmed")
        url = client.get_object_short_link(export_id, str(item["objectNonce"]))
        parsed = urlparse(url)
        if parsed.scheme != "https" or parsed.hostname != "weixin.qq.com" or not parsed.path.startswith("/sph/"):
            raise RuntimeError("unexpected published URL")
        created = item.get("createTime")
        published_at = None
        if isinstance(created, (int, float)) or (
            isinstance(created, str) and created.isdigit()
        ):
            published_at = (
                datetime.datetime.fromtimestamp(
                    int(created), datetime.timezone.utc
                )
                .isoformat()
                .replace("+00:00", "Z")
            )
        result = {
            "watchUrl": url, "objectId": item.get("objectId") or export_id,
            "visibleType": 1, "location": None,
            # The publish record, not just the link: what the post said
            # and how it was framed. `video backlog` copies this into
            # the idea's publish receipt.
            "title": request["title"],
            "description": description,
            "topics": list(request.get("topics") or []),
            "width": width,
            "height": height,
            "duration_sec": duration,
            "publishedAt": published_at,
        }
        write_json(receipt, result)
        pending.unlink(missing_ok=True)
        if request.get("collection"):
            add_to_collection(item, request["collection"])
            write_json(receipt, {**result, "collection": request["collection"]})
        print(url)
    except Exception as error:
        # Upstream exceptions may contain credentials or raw response payloads,
        # but callers need the platform error code to tell a content-filter
        # reject (300002 → trim the copy and retry) from a rate window.
        code = None
        match = re.search(r"errCode['\"]?[:\s]+(-?\d+)", str(error))
        if match:
            code = match.group(1)
        suffix = f"，errCode={code}" if code else ""
        raise RuntimeError(f"微信视频号阶段 {client.step} 未完成（{type(error).__name__}{suffix}）。") from None


if __name__ == "__main__":
    try:
        directory, cookie = map(Path, sys.argv[1:3])
        request = json.loads(sys.argv[3])
        with (directory / "upload.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            run(directory, cookie, request)
    except RuntimeError as error:
        sys.exit(str(error))
    except Exception as error:
        sys.exit(f"微信视频号上传未完成（{type(error).__name__}）。")
