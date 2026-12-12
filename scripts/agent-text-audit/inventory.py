"""List repository guidance with exact byte sizes and auditable line ranges."""

import csv
import os
import re
import subprocess
import sys
from pathlib import Path


def role(path):
    name = path.name.lower()
    text = path.as_posix()
    if text.startswith(("docs/agent-text-audit/", "scripts/agent-text-audit/")):
        return None
    if text.startswith((".claude/skills/", ".omp/skills/")) and path.is_symlink():
        return "skill-discovery-alias"
    if path.suffix.lower() not in (".md", ".mdc", ".rst", ".adoc", ".txt"):
        if name not in (".cursorrules", ".windsurfrules") and not text.endswith(
            "/agents/openai.yaml"
        ):
            return None
    if text.startswith("packages/prompts/prompts/"):
        return "runtime-prompt"
    if text.startswith("docs/draft/") or text.startswith("docs/analytics/"):
        return "production-or-report"
    if name in (
        "agents.md",
        "claude.md",
        ".cursorrules",
        ".windsurfrules",
    ) or text.startswith((".cursor/", ".windsurf/")):
        return "instructions"
    if text.startswith(".agents/skills/"):
        return (
            "runtime-and-skill"
            if text == ".agents/skills/animation-principles/SKILL.md"
            else "skill"
        )
    if text.startswith((".opencode/", ".omp/", ".pi/")):
        return "agent-entrypoint"
    if text.startswith(("assets/", "examples/", "projects/")):
        return "production-or-example"
    return "documentation"


def blocks(lines):
    start = None
    for number, line in enumerate(lines, 1):
        if line.strip():
            start = start or number
        elif start is not None:
            yield start, number - 1
            start = None
    if start is not None:
        yield start, len(lines)


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    tracked = subprocess.check_output(["git", "ls-files", "-z"]).split(b"\0")
    files = sorted({Path(os.fsdecode(item)) for item in tracked if item})
    with (
        (out / "files.csv").open("w", newline="") as file_out,
        (out / "claim-review.csv").open("w", newline="") as claim_out,
    ):
        inventory = csv.writer(file_out)
        claims = csv.writer(claim_out)
        inventory.writerow(["path", "bytes", "role", "alias_target"])
        claims.writerow(
            ["path", "start_line", "end_line", "classification", "evidence"]
        )
        for path in files:
            kind = role(path)
            if kind is None or not (path.exists() or path.is_symlink()):
                continue
            if path.is_symlink():
                inventory.writerow(
                    [path, path.lstat().st_size, kind, os.readlink(path)]
                )
                continue
            raw = path.read_bytes()
            inventory.writerow([path, len(raw), kind, ""])
            if kind in (
                "runtime-prompt",
                "production-or-report",
                "production-or-example",
            ):
                continue
            lines = raw.decode("utf-8", errors="replace").splitlines()
            for start, end in blocks(lines):
                body = "\n".join(lines[start - 1 : end])
                category, evidence = "pending-human-review", ""
                if re.fullmatch(r"#+ [^\n]+", body):
                    category = "heading"
                elif (
                    path.as_posix() == "docs/architecture.md" and "Math.random" in body
                ):
                    category = "mechanically-enforceable"
                    evidence = "scripts/check-render-determinism.mjs"
                elif (
                    path.as_posix() == "docs/architecture.md"
                    and "sceneImageDigest" in body
                ):
                    category = "restates-code-or-types"
                    evidence = "packages/video-renderer/src/scene-cache.test.ts and packages/make/src/render-cache.test.ts"
                elif (
                    path.as_posix() == ".agents/skills/video/SKILL.md"
                    and body.startswith("> 先用一句话")
                ):
                    category = "irreducible-judgment"
                    evidence = "Choosing representative visual and audio evidence requires editorial judgment."
                claims.writerow([path, start, end, category, evidence])


if __name__ == "__main__":
    main()
