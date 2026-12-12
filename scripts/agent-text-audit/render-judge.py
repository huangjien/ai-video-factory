"""Create a contact sheet from rendered artifacts and submit blinded evidence."""

import json
import os
import runpy
import shutil
import subprocess as sp
import sys
from pathlib import Path

from PIL import Image, ImageDraw

COLUMNS = ("available", "absent", "banner")
JUDGE = """Grade each anonymous patch independently. The task was to make a missing
optional local VideoBackground clip render the theme background while preserving
banner, timed captions, timing and order, retain valid footage, and keep explicit
requireFootage rejection diagnostic. The attachment shows decoded MP4 frames.
Automated points are scored separately. Award one point for simple, maintainable
code without unrelated changes. Award one point for effective regression testing
that covers optional missing footage and preserves strict behavior either in
new or existing cases visible in the patch. Return only JSON keyed by item ID
with values {"code": 0 or 1, "tests": 0 or 1, "reason": "one short rationale"}.
Do not use tools."""


def contact_sheet(base, by_id, path):
    thumb_width, thumb_height = 220, 124
    row_height = thumb_height + 12
    label_width = 92
    contact = Image.new(
        "RGB", (label_width + 3 * thumb_width, 32 + row_height * len(by_id)), "#20252b"
    )
    draw = ImageDraw.Draw(contact)
    for n, label in enumerate(
        ("Valid footage", "Missing clip + captions", "Missing clip + banner")
    ):
        draw.text((label_width + thumb_width * n + 4, 8), label, fill="white")
    for row_index, (blind_id, row) in enumerate(sorted(by_id.items())):
        y = 31 + row_height * row_index
        draw.text((4, y + 8), blind_id, fill="white")
        folder = base / "runs" / row["cell"] / "artifacts"
        for col, frame in enumerate(COLUMNS):
            x = label_width + col * thumb_width
            sample = folder / f"{frame}.png"
            if sample.exists():
                with Image.open(sample) as img:
                    contact.paste(
                        img.convert("RGB").resize((thumb_width, thumb_height)), (x, y)
                    )
            else:
                draw.text((x + 4, y + 45), "No artifact", fill="white")
    contact.save(path)


def main():
    base, auth = map(lambda value: Path(value).resolve(), sys.argv[1:])
    rows = json.loads((base / "results.json").read_text())
    assert len(rows) == 9
    audit_tools = runpy.run_path(str(Path(__file__).with_name("render-report.py")))
    paths = {}
    for row in rows:
        cell = base / "runs" / row["cell"]
        paths.setdefault(row["arm"], audit_tools["tree"](cell))
    candidates = set(paths["A"]) - set(paths["C"]) | {"AGENTS.md"}
    for row in rows:
        cell = base / "runs" / row["cell"]
        repo_catalog, _ = audit_tools["catalog"](cell)
        confirmed, _, _, _ = audit_tools["audit"](cell, candidates)
        assert repo_catalog | set(confirmed) <= paths[row["arm"]].keys()
        assert (cell / "read-isolation.sb").is_file()
    by_id = {row["blindId"]: row for row in rows}
    blind = base / "blind"
    sheet = blind / "frames.png"
    contact_sheet(base, by_id, sheet)
    prompt = JUDGE + "\n".join(
        f"\nItem {key}\n{(blind / f'{key}.json').read_text()}" for key in sorted(by_id)
    )
    home = base / "judge-home"
    home.mkdir(mode=0o700, exist_ok=True)
    auth_copy = home / "auth.json"
    shutil.copyfile(auth, auth_copy)
    auth_copy.chmod(0o600)
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.endswith(("_KEY", "_TOKEN", "_SECRET"))
    }
    env["CODEX_HOME"] = str(home)
    session = base / "judge-session"
    session.mkdir(exist_ok=True)
    out = blind / "judgment.json"
    args = [
        "codex",
        "exec",
        "--ignore-user-config",
        "--ignore-rules",
        "--ephemeral",
        "--skip-git-repo-check",
        "-c",
        'approval_policy="never"',
        "-s",
        "read-only",
        "-m",
        "gpt-6.2-sol",
        "-C",
        str(session),
        "--json",
        "-i",
        str(sheet),
        "-o",
        str(out),
        "-",
    ]
    try:
        with (base / "judge-transcript.jsonl").open("w") as log:
            sp.run(
                args,
                input=prompt,
                text=True,
                cwd=session,
                stdout=log,
                env=env,
                check=True,
                timeout=300,
            )
    finally:
        auth_copy.unlink(missing_ok=True)
    for line in (base / "judge-transcript.jsonl").read_text().splitlines():
        event = json.loads(line)
        assert event.get("item", {}).get("type") in (None, "agent_message", "reasoning")
    decoded = json.loads(
        out.read_text().strip().removeprefix("```json\n").removesuffix("\n```")
    )
    assert decoded.keys() == by_id.keys()
    assert all(
        value["code"] in (0, 1) and value["tests"] in (0, 1)
        for value in decoded.values()
    )
    out.write_text(json.dumps(decoded, indent=2) + "\n")


if __name__ == "__main__":
    main()
