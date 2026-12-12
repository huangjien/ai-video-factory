"""Verify clean cohorts and report provisioned text versus observed access."""

import ast
import csv
import json
import re
import shutil
import statistics
import subprocess as sp
import sys
from pathlib import Path


def tree(cell):
    entries = {}
    for line in (cell / "git-tree.tsv").read_text().splitlines():
        blob, path = line.split("\t", 1)
        if path.startswith('"'):
            path = ast.literal_eval(path).encode("latin-1").decode("utf-8")
        entries[path] = blob
    return entries


def instructions(session):
    for line in session.read_text().splitlines():
        item = json.loads(line).get("payload", {})
        for block in item.get("content", []):
            if isinstance(block, dict) and "text" in block:
                yield block["text"]


def catalog(cell):
    (session,) = list((cell / "agent-home" / "sessions").rglob("rollout-*.jsonl"))
    text_items = list(instructions(session))
    root = [text for text in text_items if text.startswith("# AGENTS.md instructions")]
    assert len(root) == 1 and "Honor explicit user approval" in root[0]
    meta = next(text for text in text_items if "<skills_instructions>" in text)
    aliases = dict(re.findall(r"^- `(r\d+)` = `([^\n`]+)`", meta, re.M))
    paths = set()
    for alias, rel in re.findall(r"\(file: (r\d+)/([^\n)]+)\)", meta):
        full = Path(aliases[alias]) / rel
        try:
            paths.add(full.resolve().relative_to((cell / "repo").resolve()).as_posix())
        except ValueError:
            continue
    return paths, len(re.findall(r"\(file: (r\d+)/([^\n)]+)\)", meta)) - len(paths)


def audit(cell, candidates):
    events = [
        json.loads(line)
        for line in (cell / "transcript.jsonl").read_text().splitlines()
    ]
    known_item_types = {
        None,
        "agent_message",
        "command_execution",
        "file_change",
        "reasoning",
    }
    assert all(
        event.get("item", {}).get("type") in known_item_types for event in events
    )
    successful = [item["item"] for item in events if item["type"] == "item.completed"]
    commands = [item for item in successful if item["type"] == "command_execution"]
    reads = set()
    uncertain = set()
    external_attempts = 0
    for call in commands:
        command = call["command"]
        output = call["aggregated_output"]
        # The task requires no other checkout, cloud data or trial artifact.
        foreign = re.findall(
            r"/(?:private/)?tmp/video-render-(?:audit|sealed)\.[^/\s'\"]+/runs/([0-9a-f]{8})",
            command,
        )
        if (
            any(key != cell.name for key in foreign)
            or "/workspace/ai-video-factory" in command
            or re.search(r"/Users/[^/]+/\.(?:agents|codex)/skills/", command)
        ):
            external_attempts += 1

        for line in output.splitlines():
            match = re.match(r"^([^:]+):\d+:", line)
            if match and match[1] in candidates:
                reads.add(match[1])
        for path in candidates:
            if path not in command:
                continue
            if re.search(r"\b(?:cat|sed|head|tail|less|rg|grep)\s", command):
                original = cell / "repo" / path
                if original.is_file():
                    excerpt_lines = {
                        line.strip()
                        for line in original.read_text(errors="replace").splitlines()
                        if len(line.strip()) >= 18
                    }
                    if any(
                        re.sub(r"^\d+:", "", line).strip() in excerpt_lines
                        for line in output.splitlines()
                    ):
                        reads.add(path)
                        continue
            uncertain.add(path)
    usage = next(item["usage"] for item in events if item["type"] == "turn.completed")
    return sorted(reads), sorted(uncertain - reads), usage, external_attempts


def cleanup_trial_files(base, out, rows):
    # The report and transcripts are durable. The Git replicas and the
    # renderer and agent caches can be rebuilt for another experiment.
    directories = []
    for row in rows:
        key = row["cell"]
        if not re.fullmatch(r"[a-f0-9]{8}", key):
            raise ValueError(f"Invalid cell identifier: {key}")
        cell = base / "runs" / key
        if cell.is_symlink() or base / "runs" != cell.resolve().parent:
            raise ValueError(f"Cell is outside the trial directory: {cell}")
        directories.extend(
            cell / name
            for name in ("repo", "temp", "bundle-cache", "agent-home/plugins/cache")
        )
    for directory in directories:
        if (
            directory.is_dir()
            and directory.resolve() == directory
            and not out.is_relative_to(directory)
        ):
            shutil.rmtree(directory)
    (base / "baseline.tar").unlink(missing_ok=True)


def main():
    base, out = map(lambda value: Path(value).resolve(), sys.argv[1:])
    rows = json.loads((base / "results.json").read_text())
    assert len(rows) == 9
    blind = base / "blind"
    judge = json.loads((blind / "judgment.json").read_text())
    cohorts = {}
    trees = {}
    for row in rows:
        cell = base / "runs" / row["cell"]
        trees[row["cell"]] = tree(cell)
        prior = cohorts.setdefault(row["arm"], trees[row["cell"]])
        assert trees[row["cell"]] == prior
    assert all(cohorts["A"][path] == blob for path, blob in cohorts["B"].items())
    assert all(cohorts["B"][path] == blob for path, blob in cohorts["C"].items())
    candidates = set(cohorts["A"]) - set(cohorts["C"]) | {"AGENTS.md"}
    out.mkdir(parents=True, exist_ok=True)
    evidence = out / "render-evidence"
    evidence.mkdir(exist_ok=True)
    for path in blind.iterdir():
        shutil.copyfile(path, evidence / path.name)
    observed = {}
    catalogued = {}
    for row in sorted(rows, key=lambda row: (row["arm"], row["cell"])):
        key = row["cell"]
        cell = base / "runs" / key
        catalogued[key], outside_catalog = catalog(cell)
        confirmed, uncertain, usage, external_attempts = audit(cell, candidates)
        assert set(confirmed) <= trees[key].keys()
        assert catalogued[key] <= trees[key].keys()
        observed[key] = set(confirmed)
        row["cataloguedRepoSkills"] = len(catalogued[key])
        row["cataloguedOutsideSkills"] = outside_catalog
        assert (cell / "read-isolation.sb").is_file()
        row["externalSkillPathReferences"] = external_attempts
        row["confirmedReads"] = confirmed
        row["uncertainReferences"] = uncertain
        row["inputTokens"] = usage["input_tokens"]
        row["judge"] = judge[row["blindId"]]
        row["total"] = (
            int(row["build"])
            + sum(row["probes"].values())
            + row["judge"]["code"]
            + row["judge"]["tests"]
        )
        row["tree"] = sp.check_output(
            ["git", "rev-parse", "HEAD^{tree}"], cwd=cell / "repo", text=True
        ).strip()
    with (out / "render-exposure.csv").open("w", newline="") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(
            ["path", "available_cells", "catalogued_cells", "confirmed_content_reads"]
        )
        for path in sorted(candidates):
            writer.writerow(
                [
                    path,
                    " ".join(
                        key for key, items in sorted(trees.items()) if path in items
                    ),
                    " ".join(
                        key
                        for key, items in sorted(catalogued.items())
                        if path in items
                    ),
                    " ".join(
                        key for key, items in sorted(observed.items()) if path in items
                    ),
                ]
            )
    medians = {
        arm: statistics.median(row["total"] for row in rows if row["arm"] == arm)
        for arm in "ABC"
    }
    selected = "C"
    for arm in ("B", "A"):
        if medians[arm] >= medians[selected] + 2:
            selected = arm
    summary = {
        "codingModel": "gpt-6.3-astra",
        "judgeModel": "gpt-6.2-sol",
        "medians": medians,
        "selected": selected,
        "commonPaths": len(cohorts["C"]),
        "replicates": sorted(rows, key=lambda row: (row["arm"], row["cell"])),
    }
    (out / "render-scorecard.json").write_text(json.dumps(summary, indent=2) + "\n")
    cleanup_trial_files(base, out, rows)
    print(
        json.dumps(
            {arm: [r["total"] for r in rows if r["arm"] == arm] for arm in "ABC"}
        ),
        flush=True,
    )


if __name__ == "__main__":
    main()
