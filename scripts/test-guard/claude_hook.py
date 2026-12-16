#!/usr/bin/env python3
"""Claude Code PreToolUse hook for test-guard: the agent may not get around the
git hook. Blocks `git commit --no-verify` / `-n`, changing core.hooksPath,
HUSKY=0, plumbing that commits without hooks, `test_guard.py approve` (only a
person approves), and any edit of the guard's own files. Exit 2 = blocked, the
message goes back to the agent. A person can still do all of this in a terminal
or with a `!` command, which this hook never sees.
"""
import json
import re
import shlex
import sys

GUARDED = (".git/hooks", "scripts/test-guard", ".test-guard.json", ".claude/settings.json",
           ".github/workflows/test-guard.yml", "test-guard-approved")
WRITES = re.compile(r"(>|\btee\b|\bsed\s+-i|\bperl\s+-i|\brm\b|\bmv\b|\bcp\b|\bchmod\b|\bln\b|"
                    r"\btruncate\b|\bpython3?\b|\bnode\b|\bgit\s+(checkout|restore|rm|mv)\b)")


def deny(why):
    print(f"test-guard: blocked. {why} Ask the person to do it if it is really needed.", file=sys.stderr)
    sys.exit(2)


def check_bash(cmd):
    flat = " ".join(cmd.split())
    if re.search(r"core\.hooks[pP]ath|HUSKY=0|\bcommit-tree\b|\bupdate-ref\b", flat):
        deny("Changing or skipping the git hooks is not allowed for the agent.")
    if re.search(r"test_guard\.py\s+approve|test-guard\s+approve", flat):
        deny("Only a person may approve test changes.")
    for seg in re.split(r"&&|\|\||;|\|", cmd):
        try:
            toks = shlex.split(seg)
        except ValueError:
            toks = seg.split()
        if "git" in toks and "commit" in toks:
            after = toks[toks.index("commit") + 1:]
            for t in after:
                if t == "--no-verify" or (t.startswith("-") and not t.startswith("--") and "n" in t[1:]
                                          and not t.startswith("-m")):
                    deny("`git commit --no-verify` skips the test guard.")
    if any(g in cmd for g in GUARDED) and WRITES.search(cmd):
        if not re.match(r"\s*python3?\s+\S*scripts/test-guard/(test_guard|selftest)\.py\s+(check|replay|range|commit-msg)?\b", cmd):
            deny("The test guard's own files are off limits for the agent.")


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        return 0
    tool = data.get("tool_name", "")
    inp = data.get("tool_input") or {}
    if tool == "Bash":
        check_bash(inp.get("command", ""))
    elif tool in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
        path = inp.get("file_path") or inp.get("notebook_path") or ""
        if any(g in path for g in GUARDED):
            deny(f"{path} belongs to the test guard.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
