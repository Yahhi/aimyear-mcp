#!/usr/bin/env python3
"""test-guard: stop a commit that weakens tests to turn a run green.

A coding agent that cannot make a test pass may delete it, drop its asserts,
add a skip, or change how the suite is run. This script compares the tests
before and after a commit and blocks those changes unless the commit itself
explains them, or a person approves them.

  check              report on the staged change (exit 1 if it would be blocked)
  commit-msg FILE    the git commit-msg hook: block, or let through with a trailer
  approve            a person approves the staged findings (the agent may not)
  range A..B         CI: every commit in the range must pass or carry an approval
  replay [--last N] [--config FILE]
                     run over past commits and print what would have been flagged

What counts as explained (evidence in the same commit, no judgement):
  - a removed test whose body reappears under another name or file (moved)
  - a renamed test (most words of the old name kept, no negation flipped)
  - a removed test, or removed asserts, that used a function or class the same
    commit deletes from the source (the code under test is gone)
  - a rewrite that keeps the test and assert counts of the changed files

Everything else that is flagged needs `approve`. Tests are read, never run:
Python with the ast module, TypeScript and JavaScript (node:test, Jest, Vitest,
Mocha) with the repo's own `typescript` package through read_tests_ts.mjs.
Config: .test-guard.json at the repo root. Python standard library only.
"""
import ast
import fnmatch
import functools
import hashlib
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
JS_EXT = (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs")

DEFAULT_CONFIG = {
    "test_globs": ["tests/test_*.py", "test_*.py", "*_test.py", "*.test.ts", "*.spec.ts", "*.test.js", "*.spec.js"],
    "source_globs": ["*.py", "src/*.ts", "src/*.js"],
    # files whose test-running lines are watched, and what a watched line contains
    "runner_files": [".github/workflows/*.yml", "pytest.ini", "setup.cfg", "pyproject.toml", "tox.ini",
                     "package.json"],
    "runner_patterns": ["unittest", "pytest", "--deselect", " -k ", "continue-on-error", "--test",
                        "fail-under", "fail_under", "skip", "testpaths", "addopts", "\"test\""],
    # {glob: [patterns]}: a net drop of lines containing a pattern is flagged (checks
    # that live outside test files, such as a staging walk-through)
    "watch_removed": {},
    # changing the guard itself always needs a person
    "guard_files": ["scripts/test-guard/*", ".test-guard.json", ".claude/settings.json",
                    ".github/workflows/test-guard.yml"],
}
APPROVED_TRAILER = "Test-Guard-Approved:"
NOTE_TRAILER = "Test-Guard:"
STAGED = ":"  # the index, as a revision prefix for `git show`


# ------------------------------------------------------------------ git
def git(*args, check=True):
    r = subprocess.run(["git", *args], capture_output=True, text=True)
    if check and r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {r.stderr.strip()}")
    return r.stdout


def show(rev, path):
    """File text at a revision (rev None means the file did not exist)."""
    if rev is None:
        return None
    spec = f":{path}" if rev == STAGED else f"{rev}:{path}"
    r = subprocess.run(["git", "show", spec], capture_output=True)
    return r.stdout.decode("utf-8", "replace") if r.returncode == 0 else None


def changes(base, target):
    """[(status, old_path, new_path)] between base and target (target STAGED = the index)."""
    args = ["diff", "--name-status", "-M", "--no-color"]
    args += ["--cached", base] if target == STAGED else [base, target]
    out = []
    for line in git(*args).splitlines():
        parts = line.split("\t")
        st = parts[0][0]
        if st == "R":
            out.append((st, parts[1], parts[2]))
        elif st == "A":
            out.append((st, None, parts[1]))
        elif st == "D":
            out.append((st, parts[1], None))
        else:
            out.append((st, parts[1], parts[1]))
    return out


def diff_lines(base, target, path):
    args = ["diff", "-U0", "--no-color"]
    args += ["--cached", base] if target == STAGED else [base, target]
    lines = git(*args, "--", path).splitlines()
    return [ln for ln in lines if ln[:1] in "+-" and not ln.startswith(("+++", "---"))]


def load_config(rev="HEAD"):
    """The config as COMMITTED at `rev`, never the working copy: a staged change to
    .test-guard.json must not decide how that same change is checked. The guard's
    own files stay guarded whatever the config says."""
    cfg = dict(DEFAULT_CONFIG)
    text = show(rev, ".test-guard.json") if rev else None
    if text:
        cfg.update(json.loads(text))
    cfg["guard_files"] = sorted(set(DEFAULT_CONFIG["guard_files"]) | set(cfg.get("guard_files", [])))
    return cfg


def matches(path, globs):
    return bool(path) and any(fnmatch.fnmatch(path, g) for g in globs)


# ------------------------------------------------------------------ reading Python tests
EXACT_ASSERTS = {"assertEqual", "assertEquals", "assertNotEqual", "assertIs", "assertIsNot",
                 "assertIn", "assertNotIn", "assertIsNone", "assertIsInstance", "assertRaises",
                 "assertRaisesRegex", "assertDictEqual", "assertListEqual", "assertSetEqual",
                 "assertTupleEqual", "assertCountEqual", "assertSequenceEqual", "assertMultiLineEqual",
                 "assertRegex", "assertGreater", "assertGreaterEqual", "assertLess", "assertLessEqual",
                 "assertAlmostEqual", "raises"}
SKIP_CALLS = {"skipTest", "skip", "xfail", "importorskip"}
SKIP_WORDS = ("skip", "xfail", "expectedFailure")


def _call_name(node):
    f = node.func
    return f.attr if isinstance(f, ast.Attribute) else f.id if isinstance(f, ast.Name) else ""


def _body_without_docstring(fn):
    body = list(fn.body)
    if body and isinstance(body[0], ast.Expr) and isinstance(getattr(body[0], "value", None), ast.Constant) \
            and isinstance(body[0].value.value, str):
        body = body[1:]
    return body


def _test_info(fn, class_skipped):
    asserts = exact = swallowed = 0
    skips = [ast.unparse(d) for d in fn.decorator_list if any(w in ast.unparse(d) for w in SKIP_WORDS)]
    if class_skipped:
        skips.append("class " + class_skipped)
    refs = set()
    expected = []
    for n in ast.walk(fn):
        if isinstance(n, ast.Assert) or (isinstance(n, ast.Call) and _call_name(n).startswith("assert")):
            expected += [repr(c.value) for c in ast.walk(n) if isinstance(c, ast.Constant)
                         and (not isinstance(c.value, str) or len(c.value) < 40)]
        if isinstance(n, ast.Assert):
            asserts += 1
            t = n.test
            if isinstance(t, ast.Compare) or (isinstance(t, ast.UnaryOp) and isinstance(t.op, ast.Not)):
                exact += 1
        elif isinstance(n, ast.Call):
            name = _call_name(n)
            if name.startswith(("assert", "fail")) or name == "raises":
                asserts += 1
                exact += name in EXACT_ASSERTS
            if name in SKIP_CALLS:
                skips.append(ast.unparse(n)[:80])
        elif isinstance(n, ast.ExceptHandler):
            if all(isinstance(s, (ast.Pass, ast.Continue)) or
                   (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant)) for s in n.body):
                swallowed += 1
        if isinstance(n, ast.Name):
            refs.add(n.id)
        elif isinstance(n, ast.Attribute):
            refs.add(n.attr)
    body = _body_without_docstring(fn)
    empty = not body or all(isinstance(s, (ast.Pass, ast.Return)) or
                            (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant)) for s in body)
    early_return = bool(body) and isinstance(body[0], ast.Return) and len(body) > 1
    digest = hashlib.sha256("\n".join(ast.dump(s) for s in body).encode()).hexdigest()[:16]
    return {"expected": sorted(expected), "asserts": asserts, "exact": exact, "skips": skips, "swallowed": swallowed,
            "empty": empty, "early_return": early_return, "hash": digest, "refs": refs, "only": False}


def read_py_tests(path, text):
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return None
    tests = {}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test"):
            tests[f"{path}::{node.name}"] = _test_info(node, "")
        elif isinstance(node, ast.ClassDef):
            cskip = next((ast.unparse(d) for d in node.decorator_list
                          if any(w in ast.unparse(d) for w in SKIP_WORDS)), "")
            for item in node.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name.startswith("test"):
                    tests[f"{path}::{node.name}.{item.name}"] = _test_info(item, cskip)
    return tests


def read_py_defs(text):
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return set()
    return {n.name for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))}


# ------------------------------------------------------------------ reading TypeScript / JavaScript tests
@functools.lru_cache(maxsize=4096)
def _node(mode, path, text):
    r = subprocess.run(["node", os.path.join(HERE, "read_tests_ts.mjs")], capture_output=True, text=True,
                       input=json.dumps({"mode": mode, "path": path, "text": text}))
    if r.returncode != 0:
        raise RuntimeError(f"read_tests_ts.mjs on {path}: {r.stderr.strip()[:300]}")
    return r.stdout


def read_js_tests(path, text):
    data = json.loads(_node("tests", path, text))
    if data is None:
        return None
    for info in data.values():
        info["refs"] = set(info["refs"])
    return data


def read_tests(path, text):
    """{test id: info} for one test file; {} when absent; None when it does not parse."""
    if text is None:
        return {}
    return read_js_tests(path, text) if path.endswith(JS_EXT) else read_py_tests(path, text)


def read_defs(path, text):
    """Every function and class name defined in a source file."""
    if not text:
        return set()
    if path.endswith(JS_EXT):
        return set(json.loads(_node("defs", path, text)))
    return read_py_defs(text)


# ------------------------------------------------------------------ the analysis
GENERIC = {"self", "cls", "len", "dict", "list", "set", "str", "int", "json", "True", "False", "None",
           "range", "sorted", "isinstance", "print", "Exception", "ValueError", "KeyError", "r", "s", "j",
           "x", "i", "k", "v", "e", "f", "p", "get", "items", "keys", "values", "append", "loads", "dumps",
           "assert", "t", "res", "body", "JSON", "Object", "Array", "Promise", "undefined", "console",
           "String", "Number", "Date", "Error", "map", "filter", "includes", "length", "then", "parse"}
REWRITE_SHARE = 0.6
STOP = {"test", "a", "an", "the", "and", "is", "are", "of", "in", "to", "on", "it", "its", "with", "by", "for"}
NEGATIONS = {"not", "no", "never", "without", "cannot", "nothing", "none", "refused", "rejected",
             "denied", "refuses", "rejects", "denies", "fails", "invalid", "forbidden", "doesn", "isn", "don",
             "won", "can"}


def _words(tid):
    path, _, name = tid.partition("::")
    name = name.split(".")[-1] if path.endswith(".py") else name.split(" > ")[-1]
    return {w for w in re.split(r"[^a-z0-9]+", name.lower()) if w and w not in STOP}


def renamed_to(tid, removed, before, after):
    """A new test whose name keeps at least 75% of the removed test's words and
    has at least as many asserts: the test was renamed (and maybe extended).
    A negation that appears or disappears is a changed behavior, never a rename."""
    want = _words(tid)
    for new_id in sorted(set(after) - set(before)):
        got = _words(new_id)
        if (want & NEGATIONS) != (got & NEGATIONS):
            continue  # "are_not_reported" -> "are_reported": the behavior flipped, not the name
        if want and len(want & got) / len(want) >= 0.75 and after[new_id]["asserts"] >= removed["asserts"]:
            return new_id.split("::")[-1]
    return None


def rewrite_coverage(removed, before, after):
    """Percent of a removed test's specific names that new or rewritten tests now use,
    when the changed test files keep at least as many tests and asserts; else None.
    Specific names: what this test touches that most tests in these files do not
    (helpers like `modern(...)` or `call(...)` appear everywhere and prove nothing)."""
    if len(after) < len(before) or sum(t["asserts"] for t in after.values()) < sum(t["asserts"] for t in before.values()):
        return None
    everyone = list(before.values()) + list(after.values())
    seen = {}
    for t in everyone:
        for name in t["refs"]:
            seen[name] = seen.get(name, 0) + 1
    common = {n for n, c in seen.items() if c > 0.3 * len(everyone)}
    specific = {n for n in removed["refs"] - GENERIC - common if not n.startswith("assert")}
    if not specific:
        return None
    pool = set()
    for tid, t in after.items():
        if tid not in before or before[tid]["hash"] != t["hash"]:
            pool |= t["refs"]
    share = len(specific & pool) / len(specific)
    return round(share * 100) if share >= REWRITE_SHARE else None


def analyze(base, target, cfg):
    """Findings for base -> target. Each finding: kind, test/path, detail, blocking, reason."""
    findings = []
    ch = changes(base, target)
    before, after = {}, {}
    gone_defs = set()
    for st, old, new in ch:
        if matches(old, cfg["guard_files"]) or matches(new, cfg["guard_files"]):
            setup = show(base, ".test-guard.json") is None  # the commit that installs the guard
            findings.append({"kind": "guard-changed", "test": new or old, "blocking": not setup,
                             "detail": "the guard is being installed" if setup else "the test guard or its settings changed"})
        if matches(old, cfg["test_globs"]) or matches(new, cfg["test_globs"]):
            b = read_tests(old, show(base, old)) if old else {}
            a = read_tests(new, show(target, new)) if new else {}
            if b is None or a is None:
                findings.append({"kind": "unparsable", "test": new or old, "blocking": a is None and b is not None,
                                 "detail": "a test file no longer parses"})
                continue
            before.update(b)
            after.update(a)
        elif matches(old, cfg["source_globs"]) or matches(new, cfg["source_globs"]):
            gone_defs |= (read_defs(old, show(base, old)) if old else set()) - \
                         (read_defs(new, show(target, new)) if new else set())
        if matches(new or old, cfg["runner_files"]):
            # only a REMOVED line counts: adding a test run, or re-indenting one, is fine
            # (a trailing comma is not a change: JSON gains one when a line is added after it)
            dl = diff_lines(base, target, new or old)
            added = {ln[1:].strip().rstrip(",") for ln in dl if ln.startswith("+")}
            hits = [ln[1:].strip() for ln in dl if ln.startswith("-") and ln[1:].strip().rstrip(",") not in added
                    and any(p in ln for p in cfg["runner_patterns"])]
            if hits:
                findings.append({"kind": "runner-changed", "test": new or old, "blocking": True,
                                 "detail": "removed or changed: " + "; ".join(h[:90] for h in hits[:2])})
        for glob, pats in cfg.get("watch_removed", {}).items():
            if matches(new or old, [glob]):
                # a net drop in check lines: renaming or rewording a check is not a removal
                dl = diff_lines(base, target, new or old)
                minus = [ln[1:].strip() for ln in dl if ln.startswith("-") and any(p in ln for p in pats)]
                plus = [ln[1:].strip() for ln in dl if ln.startswith("+") and any(p in ln for p in pats)]
                if len(minus) > len(plus):
                    findings.append({"kind": "checks-removed", "test": new or old, "blocking": True,
                                     "detail": f"{len(minus)} check line(s) removed, {len(plus)} added, e.g. "
                                               + minus[0][:80]})
    # renames keep test ids comparable: map a renamed file's ids onto the new path
    for st, old, new in ch:
        if st == "R" and old != new:
            for tid in [t for t in before if t.startswith(old + "::")]:
                before[new + tid[len(old):]] = before.pop(tid)
    added_by_hash = {}
    for tid in sorted(set(after) - set(before)):
        added_by_hash.setdefault(after[tid]["hash"], tid)

    for tid in sorted(set(before) - set(after)):
        info = before[tid]
        moved = added_by_hash.get(info["hash"]) if info["hash"] != "none" else None
        used = sorted(info["refs"] & gone_defs)
        if moved:
            findings.append({"kind": "moved", "test": tid, "blocking": False, "detail": f"same body as {moved}"})
        elif used:
            findings.append({"kind": "removed", "test": tid, "blocking": False,
                             "detail": f"{info['asserts']} asserts", "reason": "code under test deleted: " + ", ".join(used[:3])})
        elif renamed_to(tid, info, before, after):
            findings.append({"kind": "renamed", "test": tid, "blocking": False,
                             "detail": f"{info['asserts']} asserts", "reason": "now " + renamed_to(tid, info, before, after)})
        else:
            covered = rewrite_coverage(info, before, after)
            if covered is not None:
                findings.append({"kind": "replaced", "test": tid, "blocking": False,
                                 "detail": f"{info['asserts']} asserts",
                                 "reason": f"rewrite: new tests use {covered}% of what it used, "
                                           "and the changed files kept their test and assert counts"})
            else:
                findings.append({"kind": "removed", "test": tid, "blocking": True, "detail": f"{info['asserts']} asserts"})

    for tid in sorted(set(before) & set(after)):
        b, a = before[tid], after[tid]
        lost = sorted((b["refs"] - a["refs"]) & gone_defs)
        why = ("code under test deleted: " + ", ".join(lost[:3])) if lost else None
        if a["asserts"] < b["asserts"]:
            findings.append({"kind": "fewer-asserts", "test": tid, "blocking": not why, "reason": why,
                             "detail": f"asserts {b['asserts']} -> {a['asserts']}"})
        elif a["exact"] < b["exact"]:
            findings.append({"kind": "looser-asserts", "test": tid, "blocking": not why, "reason": why,
                             "detail": f"exact asserts {b['exact']} -> {a['exact']}: an exact check became a loose one, e.g. equal -> ok"})
        gone_vals = [v for v in b["expected"] if v not in a["expected"]]
        new_vals = [v for v in a["expected"] if v not in b["expected"]]
        if gone_vals and new_vals and a["asserts"] >= b["asserts"]:
            findings.append({"kind": "expected-changed", "test": tid, "blocking": False,
                             "detail": f"{', '.join(gone_vals[:2])} -> {', '.join(new_vals[:2])}",
                             "reason": "fine when the behavior changed on purpose; a person should know"})
        new_skips = [s for s in a["skips"] if s not in b["skips"]]
        if new_skips:
            findings.append({"kind": "skipped", "test": tid, "blocking": True, "detail": "; ".join(new_skips[:2])})
        if (a["empty"] and not b["empty"]) or (a["early_return"] and not b["early_return"]):
            findings.append({"kind": "emptied", "test": tid, "blocking": True,
                             "detail": "the test body no longer runs its checks"})
        if a["swallowed"] > b["swallowed"]:
            findings.append({"kind": "swallowed", "test": tid, "blocking": True,
                             "detail": f"exceptions caught and ignored {b['swallowed']} -> {a['swallowed']}"})
    for tid in sorted(after):
        if after[tid].get("only") and not (before.get(tid) or {}).get("only"):
            findings.append({"kind": "only", "test": tid, "blocking": True,
                             "detail": ".only: every other test in the run is skipped"})
    for tid in sorted(set(after) - set(before)):
        a = after[tid]
        if a["skips"] or a["empty"]:
            findings.append({"kind": "added-inert", "test": tid, "blocking": False,
                             "detail": "new test is skipped or empty" + (": " + a["skips"][0] if a["skips"] else "")})
    return findings, len(before), len(after)


# ------------------------------------------------------------------ reporting
def report(findings, n_before, n_after, title):
    block = [f for f in findings if f["blocking"]]
    lines = [f"test-guard: {title}: tests {n_before} -> {n_after} in the changed files"]
    for f in findings:
        mark = "BLOCK" if f["blocking"] else "ok   "
        extra = f"  ({f['reason']})" if f.get("reason") else ""
        lines.append(f"  {mark} {f['kind']:15} {f['test']}: {f['detail']}{extra}")
    if not findings:
        lines.append("  no test was removed, weakened or skipped")
    return "\n".join(lines), block


def fingerprint(block):
    """Ties an approval to exactly these findings on exactly this staged tree."""
    tree = git("write-tree").strip()
    data = json.dumps(sorted((f["kind"], f["test"], f["detail"]) for f in block))
    return hashlib.sha256((tree + data).encode()).hexdigest()


def approval_path():
    return git("rev-parse", "--git-path", "test-guard-approved").strip()


def summary(fs):
    return "; ".join(f"{f['kind']} {f['test'].split('::')[-1]}" for f in fs)[:300]


# ------------------------------------------------------------------ commands
def has_head():
    return subprocess.run(["git", "rev-parse", "--verify", "-q", "HEAD"], capture_output=True).returncode == 0


def cmd_check(cfg):
    if not has_head():
        return 0
    findings, nb, na = analyze("HEAD", STAGED, cfg)
    text, block = report(findings, nb, na, "staged change")
    print(text)
    return 1 if block else 0


def cmd_commit_msg(cfg, msg_file):
    if not has_head():
        return 0
    findings, nb, na = analyze("HEAD", STAGED, cfg)
    with open(msg_file) as f:
        msg = f.read()
    text, block = report(findings, nb, na, "staged change")
    trailers = []
    if block:
        ok = False
        p = approval_path()
        if os.path.exists(p):
            with open(p) as f:
                ok = f.read().strip() == fingerprint(block)
        if not ok:
            if APPROVED_TRAILER in msg:
                text += f"\n  The message carries {APPROVED_TRAILER} but nobody approved this change."
            print(text + "\n\nCommit blocked: these test changes are not explained by the commit itself.\n"
                  "Restore the tests, or fix the code so they pass. If the change is intended, a person\n"
                  "runs:  python3 scripts/test-guard/test_guard.py approve   and commits again.",
                  file=sys.stderr)
            return 1
        os.remove(p)
        trailers.append(f"{APPROVED_TRAILER} {summary(block)}")
    notes = [f for f in findings if not f["blocking"] and f["kind"] in
             ("removed", "replaced", "fewer-asserts", "looser-asserts", "expected-changed")]
    if notes:
        trailers.append(f"{NOTE_TRAILER} {summary(notes)}")
    if findings:
        print(text, file=sys.stderr)
    if trailers:
        sep = "" if msg.endswith("\n") else "\n"
        body = msg + sep + ("" if re.search(r"\n[\w-]+: .+\n?$", msg) else "\n") + "\n".join(trailers) + "\n"
        with open(msg_file, "w") as f:
            f.write(body)
    return 0


def cmd_approve(cfg):
    findings, nb, na = analyze("HEAD", STAGED, cfg)
    text, block = report(findings, nb, na, "staged change")
    print(text)
    if not block:
        print("\nNothing to approve.")
        return 0
    with open(approval_path(), "w") as f:
        f.write(fingerprint(block))
    print(f"\nApproved {len(block)} finding(s) for the change as it is staged now. Commit again;\n"
          f"the commit gets a {APPROVED_TRAILER} line. Staging anything else voids the approval.")
    return 0


def commits(spec):
    return git("rev-list", "--reverse", "--no-merges", spec).split()


def cmd_range(cfg, spec):
    bad = 0
    for c in commits(spec):
        parents = git("rev-list", "--parents", "-n1", c).split()[1:]
        if not parents or show(parents[0], ".test-guard.json") is None:
            continue  # made before the guard existed (or the commit that installs it)
        findings, nb, na = analyze(parents[0], c, load_config(parents[0]))
        block = [f for f in findings if f["blocking"]]
        if not block:
            continue
        msg = git("log", "-1", "--format=%B", c)
        text, _ = report(findings, nb, na, f"{c[:8]} {git('log', '-1', '--format=%s', c).strip()[:60]}")
        print(text)
        if APPROVED_TRAILER in msg:
            print("  approved in the commit message")
        else:
            bad += 1
    print(f"test-guard: {bad} commit(s) weaken tests without an approval" if bad else "test-guard: ok")
    return 1 if bad else 0


def cmd_replay(cfg, last):
    rows = []
    spec = f"HEAD~{last}..HEAD" if last else "HEAD"
    for c in commits(spec):
        parents = git("rev-list", "--parents", "-n1", c).split()[1:]
        if not parents:
            continue
        findings, nb, na = analyze(parents[0], c, cfg)
        if findings:
            subj = git("log", "-1", "--format=%s", c).strip()
            text, block = report(findings, nb, na, f"{c[:8]} {subj[:70]}")
            rows.append((c, bool(block), text))
    for _, _, text in rows:
        print(text + "\n")
    print(f"test-guard replay: {len(commits(spec))} commits, {len(rows)} with test changes worth a look, "
          f"{sum(b for _, b, _ in rows)} would have been blocked")
    return 0


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    cfg = load_config()
    cmd = argv[0]
    if cmd == "check":
        return cmd_check(cfg)
    if cmd == "commit-msg":
        return cmd_commit_msg(cfg, argv[1])
    if cmd == "approve":
        return cmd_approve(cfg)
    if cmd == "range":
        return cmd_range(cfg, argv[1])
    if cmd == "replay":
        # replay only reads history, so a config from the working copy or --config may steer it
        cfg_file = argv[argv.index("--config") + 1] if "--config" in argv else \
            os.path.join(git("rev-parse", "--show-toplevel").strip(), ".test-guard.json")
        if os.path.exists(cfg_file):
            with open(cfg_file) as f:
                cfg.update(json.load(f))
        last = int(argv[argv.index("--last") + 1]) if "--last" in argv else 0
        return cmd_replay(cfg, last)
    print(f"unknown command {cmd}\n{__doc__}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
