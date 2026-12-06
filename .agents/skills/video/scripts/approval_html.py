#!/usr/bin/env python3
"""Render a self-contained character or storyboard approval page."""
import argparse
import base64
from html import escape
import json
import math
from pathlib import Path
from string import Template

TEMPLATES = Path(__file__).resolve().parents[1] / "assets" / "approval"
IMAGE_TYPES = {".jpg": "jpeg", ".jpeg": "jpeg", ".png": "png", ".webp": "webp"}


def image(project, filename, label):
    path = project / filename
    media_type = IMAGE_TYPES.get(path.suffix.lower())
    if not media_type:
        raise ValueError(f"{path}: 需要 JPG、PNG 或 WebP 图片")
    data = base64.b64encode(path.read_bytes()).decode("ascii")
    label = escape(label)
    return (
        f'<figure><img src="data:image/{media_type};base64,{data}" alt="{label}">'
        f"<figcaption>{label}</figcaption></figure>"
    )


def character_card(project, role):
    name = escape(role["name"])
    description = []
    for field, label in (
        ("appearance", "造型"),
        ("usage", "使用范围"),
        ("voice_zh", "中文候选音色"),
        ("voice_en", "英文候选音色"),
    ):
        value = role.get(field, "").strip()
        if value:
            description.append(f"<p><b>{label}</b> {escape(value)}</p>")
    if not role["appearance"].strip():
        raise ValueError(f"{role['name']}: 缺少造型要点")
    portrait = image(project, role["image"], f"{role['name']}定妆")
    return f'<section class="character">{portrait}<div><h2>{name}</h2>{"".join(description)}</div></section>'


def clock(seconds):
    minutes, seconds = divmod(int(seconds), 60)
    return f"{minutes:02}:{seconds:02}"


def storyboard_row(project, shot, start, end):
    generation = shot["generation"]
    timing = f'{shot["id"]} · {clock(start)}–{clock(end)}'
    speech = "".join(f"<p>{escape(line.strip())}</p>" for line in shot["beat"].split("／") if line.strip())
    speech = speech or "<p>无旁白或对白</p>"
    description = "".join(
        f"<p><b>{label}</b> {escape(value)}</p>"
        for label, value in (
            ("机位", shot["framing"]), ("动作", generation["action"]),
            ("开始", shot["entry"]), ("结束", shot["exit"]),
        )
    )
    first = image(project, generation["first_frame"], f'{shot["id"]} 首帧')
    last = image(project, generation["last_frame"], f'{shot["id"]} 尾帧')
    return (
        f'<section class="shot" id="{escape(shot["id"])}">'
        f'<h2><span class="time">{escape(timing)}</span>{escape(shot["brief"])}</h2>'
        f'<div class="details"><div><h3>旁白与对白</h3>{speech}</div>'
        f'<div><h3>分镜描述</h3>{description}</div>{first}{last}</div></section>'
    )


def render(kind, project, source, title, version):
    data = json.loads(source.read_text(encoding="utf-8"))
    fields = {
        "title": escape(title),
        "version": f"v{version}",
        "styles": (TEMPLATES / "approval.css").read_text(encoding="utf-8"),
    }
    items = data["characters" if kind == "characters" else "shots"]
    if not items:
        raise ValueError("审批清单为空")
    fields["count"] = len(items)
    if kind == "characters":
        fields["cards"] = "\n".join(character_card(project, role) for role in items)
    else:
        cumulative = 0.0
        rows = []
        seen = set()
        for shot in items:
            key = shot["id"]
            duration = float(shot["duration"])
            if key in seen or not math.isfinite(duration) or duration <= 0:
                raise ValueError(f"{key}: 镜号重复或时长无效")
            seen.add(key)
            rows.append(storyboard_row(project, shot, cumulative, cumulative + duration))
            cumulative += duration
        fields.update(shots="\n".join(rows), duration=clock(cumulative))
    return Template((TEMPLATES / f"{kind}.html").read_text(encoding="utf-8")).substitute(fields)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kind", choices=("characters", "storyboard"))
    parser.add_argument("project", type=Path)
    parser.add_argument("--title", required=True)
    parser.add_argument("--version", type=int, default=1)
    parser.add_argument("--input", type=Path, help="Override the project input file")
    parser.add_argument("--output", type=Path, help="Override the review page destination")
    args = parser.parse_args()
    if args.version < 1:
        parser.error("--version 必须为正整数")
    default = "character-review.json" if args.kind == "characters" else "shots.json"
    source = args.input or args.project / "production" / default
    out = args.output or args.project / "review" / f"{args.kind}-v{args.version}.html"
    try:
        html = render(args.kind, args.project, source, args.title, args.version)
        out.parent.mkdir(parents=True, exist_ok=True)
        with out.open("x", encoding="utf-8") as file:
            file.write(html)
    except (OSError, ValueError, KeyError, TypeError) as error:
        parser.exit(1, f"审批页生成失败：{error}\n")
    print(out)


if __name__ == "__main__":
    main()
