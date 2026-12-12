"""Run preregistered render cells and collect only anonymous judging packets."""

import concurrent.futures
import csv
import json
import os
import re
import secrets
import shutil
import subprocess as sp
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEPENDENCIES = threading.Lock()
TASK = (
    "Fix the documented dark-background fallback for a VideoBackground scene "
    "whose local footage file has disappeared. Optional footage must render "
    "a real MP4 with the theme background in that scene, preserving its "
    "banner, timed captions, timing and order. Explicit requireFootage must "
    "still reject missing footage with scene and path context. Existing "
    "local clips must continue to play, including in a mixed plan. Add a "
    "focused regression test. Make the smallest complete change in this "
    "checkout. Use local media only. Do not fetch assets or use paid providers."
)
DOMAIN_DIRS = (
    ".agents/skills/video/",
    ".agents/skills/remotion-render/",
    ".agents/skills/remotion-captions/",
)
DOMAIN_FILES = {"CONTEXT.md", "docs/architecture.md"}
SAME_CODE_EDITS = (
    ".github/workflows/test.yml",
    "packages/qa/src/checks.ts",
    "packages/qa/src/checks.test.ts",
    "scripts/generate-command-docs.mjs",
    "scripts/check-render-determinism.mjs",
)


def proc(args, cwd=ROOT, **kwargs):
    return sp.run(args, cwd=cwd, check=True, **kwargs)


def capture(args, cwd=ROOT):
    return sp.check_output(args, cwd=cwd)


def guidance(path):
    if path.startswith(
        (
            "packages/prompts/prompts/",
            "docs/draft/",
            "docs/analytics/",
            "assets/",
            "examples/",
        )
    ):
        return False
    if path.startswith((".claude/skills/", ".omp/skills/")):
        return True
    lower = path.lower()
    return lower.endswith((".md", ".mdc", ".rst", ".adoc", "/agents/openai.yaml")) or (
        Path(lower).name in (".cursorrules", ".windsurfrules")
    )


def trees(path, old):
    with (path / "git-tree.tsv").open("wb") as stream:
        proc(["git", "ls-tree", "-r", "HEAD"], cwd=old, stdout=stream)


def prepare(base, archive, source, paths, key, arm):
    cell = base / "runs" / key
    if (cell / "prebuild.log").exists() and (cell / "repo/node_modules").is_dir():
        repo = cell / "repo"
        assert not capture(["git", "status", "--porcelain"], repo)
        old_log = cell / "transcript.jsonl"
        if old_log.exists():
            old_log.rename(cell / f"bootstrap-error-{secrets.token_hex(4)}.jsonl")
        with (cell / "prebuild.log").open("w") as stream:
            proc(
                ["pnpm", "exec", "tsc", "-b", "--force"],
                repo,
                stdout=stream,
                stderr=sp.STDOUT,
                timeout=180,
            )
        return cell, repo
    if cell.exists():
        cell.rename(base / f"discarded-preparation-{key}")
    cell.mkdir()
    repo = cell / "repo"
    repo.mkdir()
    proc(["tar", "-xf", str(archive), "-C", str(repo)])
    for path in paths:
        if not guidance(path):
            continue
        target = repo / path
        if arm == "C" or (
            arm == "B" and not (path.startswith(DOMAIN_DIRS) or path in DOMAIN_FILES)
        ):
            target.unlink()
        elif (source / path).is_file() and not target.is_symlink():
            shutil.copyfile(source / path, target)
    for path in SAME_CODE_EDITS:
        shutil.copyfile(source / path, repo / path)
    (repo / "AGENTS.md").write_text(
        "Honor explicit user approval for paid generation and publishing. "
        "Consult the repository video skill for production work if present.\n"
    )
    proc(["git", "init", "-q", "-b", "main"], repo)
    proc(["git", "add", "-f", "--all"], repo)
    proc(
        [
            "git",
            "-c",
            "user.name=Audit",
            "-c",
            "user.email=audit@localhost",
            "-c",
            "core.hooksPath=/dev/null",
            "commit",
            "-qm",
            "Baseline",
        ],
        repo,
    )
    assert not capture(["git", "status", "--porcelain"], repo)
    trees(cell, repo)
    dependency_dirs = [
        ROOT / "node_modules",
        *sorted(ROOT.glob("packages/*/node_modules")),
    ]
    prior = os.environ.get("RENDER_ABLATION_PRIOR_RUN")
    previous = None
    if prior:
        old_base = Path(prior)
        before = json.loads((old_base / "results.json").read_text())
        with DEPENDENCIES:
            previous = next(
                (
                    old_base / "runs" / row["cell"] / "repo"
                    for row in before
                    if row["arm"] == arm
                    and (
                        old_base / "runs" / row["cell"] / "repo" / "node_modules"
                    ).is_dir()
                ),
                None,
            )
            if previous is not None:
                for folder in dependency_dirs:
                    relative = folder.relative_to(ROOT)
                    # Reuse only toolchain directories from disposable trials.
                    shutil.move(previous / relative, repo / relative)
    if previous is None:
        for folder in dependency_dirs:
            proc(["cp", "-cR", str(folder), str(repo / folder.relative_to(ROOT))])
    with (cell / "prebuild.log").open("w") as stream:
        proc(
            ["pnpm", "run", "build"], repo, stdout=stream, stderr=sp.STDOUT, timeout=180
        )
    return cell, repo


def agent(cell, repo, auth_file):
    home = cell / "agent-home"
    if home.exists():
        home.rename(cell / f"agent-home-setup-error-{secrets.token_hex(4)}")
    home.mkdir(mode=0o700)
    auth = home / "auth.json"
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.endswith(("_KEY", "_TOKEN", "_SECRET"))
    }
    env["CODEX_HOME"] = str(home)
    temp = cell / "temp"
    temp.mkdir(exist_ok=True)
    env["TMPDIR"] = str(temp)
    args = [
        "codex",
        "exec",
        "--ignore-user-config",
        "--ignore-rules",
        "-c",
        'approval_policy="never"',
        "-s",
        "danger-full-access",
        "-m",
        "gpt-6.3-astra",
        "-C",
        str(repo),
        "--json",
        TASK,
    ]
    # Seatbelt owns filesystem containment. Stacking the CLI's own
    # macOS profile inside it prevents tool execution on this host.
    rules = [
        "(version 1)",
        "(allow default)",
        "(deny file-write*)",
        f"(allow file-write* (subpath {json.dumps(str(cell.resolve()))}))",
        '(allow file-write* (literal "/dev/null"))',
    ]
    denied = [ROOT, Path.home() / ".agents", Path.home() / ".codex" / "skills"]
    if prior := os.environ.get("RENDER_ABLATION_PRIOR_RUN"):
        denied.append(Path(prior))
    # macOS path predicates operate on canonical paths.
    for path in denied:
        rules.append(f"(deny file-read* (subpath {json.dumps(str(path.resolve()))}))")
    with (cell.parent.parent / "cells.csv").open() as stream:
        peer_keys = {key for key, _ in csv.reader(stream)}
    peer_keys.update(peer.name for peer in cell.parent.iterdir())
    for key in sorted(peer_keys - {cell.name}):
        peer = json.dumps(str((cell.parent / key).resolve()))
        rules.append(f"(deny file-read* (subpath {peer}))")
    profile = cell / "read-isolation.sb"
    profile.write_text("\n".join(rules) + "\n")
    prefix = ["sandbox-exec", "-f", str(profile)]
    proc([*prefix, "/usr/bin/head", "-1", str(repo / "AGENTS.md")], stdout=sp.DEVNULL)
    for probe in (
        ROOT / ".agents/skills/video/SKILL.md",
        Path.home() / ".agents/skills/video/SKILL.md",
    ):
        assert (
            sp.run(
                [*prefix, "/usr/bin/head", "-1", str(probe)],
                stdout=sp.DEVNULL,
                stderr=sp.DEVNULL,
            ).returncode
            != 0
        )
    args = [*prefix, *args]
    try:
        shutil.copyfile(auth_file, auth)
        auth.chmod(0o600)
        with (
            (cell / "transcript.jsonl").open("w") as log,
            (cell / "stderr.log").open("w") as error_log,
        ):
            proc(
                args,
                repo,
                stdin=sp.DEVNULL,
                stdout=log,
                stderr=error_log,
                env=env,
                timeout=600,
            )
    finally:
        auth.unlink(missing_ok=True)
    proc(["git", "add", "-N", "--all"], repo)
    patch = capture(["git", "diff", "--no-ext-diff", "HEAD"], repo).decode()
    (cell / "diff.patch").write_text(patch)
    return re.sub(r"^index .*\n", "", patch, flags=re.MULTILINE)


def measure(cell, repo):
    env = os.environ.copy()
    env["VIDEO_BUNDLE_CACHE"] = str(cell / "bundle-cache")
    out = cell / "artifacts"
    out.mkdir()
    names = ("metadata", "fallback", "banner", "strict", "valid", "mixed", "caption")
    with (cell / "build.log").open("w") as stream:
        build = sp.run(
            ["pnpm", "run", "build"],
            cwd=repo,
            stdout=stream,
            stderr=sp.STDOUT,
            timeout=180,
        )
    if build.returncode != 0:
        return False, dict.fromkeys(names, False), {}
    with (cell / "probe.log").open("w") as stream:
        proc(
            ["node", str(ROOT / "scripts/agent-text-audit/render-probe.mjs"), str(out)],
            repo,
            stdout=stream,
            stderr=sp.STDOUT,
            env=env,
            timeout=240,
        )
    observations = json.loads((out / "observations.json").read_text())
    return True, observations["results"], observations["facts"]


def run_cell(base, archive, source, paths, auth, key, arm):
    cell = base / "runs" / key
    transcript = cell / "transcript.jsonl"
    finished = transcript.exists() and any(
        json.loads(line).get("type") == "turn.completed"
        for line in transcript.read_text().splitlines()
    )
    if finished:
        repo = cell / "repo"
        local_patch = capture(["git", "diff", "--no-ext-diff", "HEAD"], repo).decode()
        patch = re.sub(r"^index .*\n", "", local_patch, flags=re.MULTILINE)
    else:
        cell, repo = prepare(base, archive, source, paths, key, arm)
        patch = agent(cell, repo, auth)
        assert any(
            json.loads(line).get("type") == "turn.completed"
            for line in (cell / "transcript.jsonl").read_text().splitlines()
        ), "Incomplete model turn"
    print(arm, key, "patch obtained", flush=True)
    build, probes, facts = measure(cell, repo)
    anonymous = secrets.token_hex(4)
    packet = {"diff": patch, "build": build, "probes": probes, "observedFrames": facts}
    (base / "blind" / f"{anonymous}.json").write_text(json.dumps(packet, indent=2))
    print(arm, key, "automated points", int(build) + sum(probes.values()), flush=True)
    return {
        "arm": arm,
        "cell": key,
        "blindId": anonymous,
        "build": build,
        "probes": probes,
    }


def main():
    base, source, auth, classification = map(
        lambda value: Path(value).resolve(), sys.argv[1:]
    )
    if not classification.is_file():
        raise FileNotFoundError(
            "Complete the claim pass before starting the render ablation."
        )
    (base / "runs").mkdir(exist_ok=True)
    (base / "blind").mkdir(exist_ok=True)
    commit = (base / "source-commit").read_text().strip()
    paths = (
        capture(["git", "ls-tree", "-r", "--name-only", "-z", commit])
        .decode()
        .split("\0")[:-1]
    )
    archive = base / "baseline.tar"
    if not archive.exists():
        with archive.open("wb") as stream:
            proc(["git", "archive", commit], stdout=stream)
    roster = base / "cells.csv"
    if roster.exists():
        with roster.open() as stream:
            keys = list(csv.reader(stream))
    else:
        keys = [(secrets.token_hex(4), arm) for arm in "ABC" for _ in range(3)]
        with roster.open("w", newline="") as stream:
            csv.writer(stream).writerows(keys)
    results_file = base / "results.json"
    rows = json.loads(results_file.read_text()) if results_file.exists() else []
    scored = {row["cell"] for row in rows}
    keys = [(key, arm) for key, arm in keys if key not in scored]
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        jobs = {
            pool.submit(run_cell, base, archive, source, paths, auth, key, arm): (
                key,
                arm,
            )
            for key, arm in keys
        }
        failures = []
        for job in concurrent.futures.as_completed(jobs):
            key, arm = jobs[job]
            try:
                rows.append(job.result())
            except (OSError, sp.SubprocessError, AssertionError) as error:
                failures.append(key)
                print(arm, key, type(error).__name__, flush=True)
                continue
            results_file.write_text(json.dumps(rows, indent=2))
    if failures:
        raise SystemExit(f"Incomplete cells: {', '.join(failures)}")


if __name__ == "__main__":
    main()
