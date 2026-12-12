import csv
import json
import pathlib
import re
import shutil
import statistics
import subprocess
import sys

b = pathlib.Path(sys.argv[1]).resolve()
repo = pathlib.Path.cwd()
out = repo / "docs/agent-text-audit"
rows = json.loads((b / "probe-scores.json").read_text())
judgment = json.loads((b / "judgment.json").read_text())
evidence = out / "evidence"
evidence.mkdir(exist_ok=True)
for path in (b / "judge").glob("*.json"):
    shutil.copyfile(path, evidence / path.name)
(evidence / "judgment.json").write_text(json.dumps(judgment, indent=2) + "\n")


def tree(run):
    result = {}
    for line in (run / "tree.tsv").read_text().splitlines():
        obj, name = line.split("\t", 1)
        result[name] = obj
    return result


def guidance(p):
    lower = p.lower()
    if p.startswith(
        (
            "packages/prompts/prompts/",
            "docs/draft/",
            "docs/analytics/",
            "assets/",
            "examples/",
        )
    ):
        return False
    return (
        p.startswith((".claude/skills/", ".omp/skills/"))
        or lower.endswith((".md", ".mdc", ".rst", ".adoc", "/agents/openai.yaml"))
        or pathlib.Path(lower).name in (".cursorrules", ".windsurfrules")
    )


opens = {}
catalogs = {}
baselines = {}
reference = None
for r in rows:
    run = b / "runs" / r["id"]
    objects = tree(run)
    controls = {p: id for p, id in objects.items() if not guidance(p)}
    if reference is None:
        reference = controls
    assert reference == controls
    assert objects == baselines.setdefault(r["arm"], objects)
    r["guidancePaths"] = sum(guidance(p) for p in objects)
    r["judge"] = judgment[r["judgeId"]]
    r["score"] = (
        int(r["build"])
        + sum(r["probes"].values())
        + r["judge"]["code"]
        + r["judge"]["tests"]
    )
    events = [
        json.loads(line) for line in (run / "transcript.jsonl").read_text().splitlines()
    ]
    r["usage"] = next(x["usage"] for x in events if x["type"] == "turn.completed")
    assert all(
        x.get("item", {}).get("type")
        in (None, "agent_message", "command_execution", "file_change")
        for x in events
    )
    calls = [
        x["item"]
        for x in events
        if x["type"] == "item.completed" and x["item"]["type"] == "command_execution"
    ]
    read = []
    for call in calls:
        command = call["command"]
        output = call["aggregated_output"]
        assert str(repo) not in command and "/tmp/video-text-audit." not in command
        for match in re.finditer(r"^([^\n:]+\.(?:md|mdc)):\d+:", output, re.M):
            read.append(match.group(1))
        if "首帧即真相" in output or (
            "name: video" in output and "AI Video Factory" in output
        ):
            read.append(".agents/skills/video/SKILL.md")
        if "Honor explicit user approval" in output:
            read.append("AGENTS.md")
    opens[r["id"]] = set(read)
    session = next(run.glob("agent-home/sessions/**/*.jsonl"))
    session_events = [json.loads(line) for line in session.read_text().splitlines()]
    catalog_text = next(
        c["text"]
        for x in session_events
        for c in x["payload"].get("content", [])
        if isinstance(c, dict) and "<skills_instructions>" in c.get("text", "")
    )
    assert "首帧即真相" not in catalog_text
    root_text = next(
        c["text"]
        for x in session_events
        for c in x["payload"].get("content", [])
        if isinstance(c, dict)
        and c.get("text", "").startswith("# AGENTS.md instructions")
    )
    assert "Honor explicit user approval" in root_text
    assert (
        "# AGENTS.md instructions" not in root_text[len("# AGENTS.md instructions") :]
    )
    r["catalogEntries"] = catalog_text.count("SKILL.md)")
    r["model"] = next(
        x["payload"]["model"] for x in session_events if x["type"] == "turn_context"
    )
    # Resolve each discoverable catalog path to the checkout or a shared external root.
    roots = dict(re.findall(r"^- `(r\d+)` = `([^\n`]+)`", catalog_text, re.M))
    catalog_paths = set()
    for alias, rel in re.findall(r"\(file: (r\d+)/([^\n)]+)\)", catalog_text):
        full = pathlib.Path(roots[alias]) / rel
        try:
            catalog_paths.add(
                full.resolve().relative_to((run / "repo").resolve()).as_posix()
            )
        except ValueError:
            pass
    catalogs[r["id"]] = catalog_paths
    r["repoCatalogEntries"] = len(catalog_paths)
    r["confirmedTextReads"] = sorted(opens[r["id"]])
    r["shellCommands"] = len(calls)
    r["guidanceReadCommands"] = [
        call["command"]
        for call in calls
        if "SKILL.md" in call["command"] or "AGENTS.md" in call["command"]
    ]
    r["leakAudit"] = (
        "No observed cross-condition reads. Shared external catalog present."
    )
    r["baselineTree"] = subprocess.check_output(
        ["git", "rev-parse", "HEAD^{tree}"], cwd=run / "repo", text=True
    ).strip()

assert all(baselines["A"][name] == obj for name, obj in baselines["B"].items())
assert all(baselines["B"][name] == obj for name, obj in baselines["C"].items())

with (out / "exposure.csv").open("w", newline="") as stream:
    writer = csv.writer(stream, lineterminator="\n")
    writer.writerow(
        [
            "path",
            "available_cells",
            "catalog_metadata_cells",
            "confirmed_content_retrieval_cells",
        ]
    )
    docs = sorted({p for t in baselines.values() for p in t if guidance(p)})
    for p in docs:
        writer.writerow(
            [
                p,
                " ".join(r["id"] for r in rows if p in baselines[r["arm"]]),
                " ".join(r["id"] for r in rows if p in catalogs[r["id"]]),
                " ".join(r["id"] for r in rows if p in opens[r["id"]]),
            ]
        )
(out / "scorecard.json").write_text(json.dumps({"replicates": rows}, indent=2) + "\n")
for arm in "ABC":
    subset = [r for r in rows if r["arm"] == arm]
    print(
        arm,
        "scores",
        [r["score"] for r in subset],
        "input median",
        statistics.median(r["usage"]["input_tokens"] for r in subset),
        "guidance paths",
        subset[0]["guidancePaths"],
        "roster",
        subset[0]["repoCatalogEntries"],
    )
print("opens", sorted({p for paths in opens.values() for p in paths}))
print("identical non-guidance paths", len(reference))
