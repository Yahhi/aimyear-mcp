# test-guard

A coding agent that cannot make a test pass sometimes deletes the test, drops an
assert, adds a skip, or narrows how the suite runs, and then reports green.
test-guard compares the tests before and after each commit and blocks those
changes unless the commit itself explains them or a person approves them.
It never runs the tests; it reads them: Python with `ast`, TypeScript and
JavaScript (node:test, Jest, Vitest, Mocha) with the TypeScript compiler API.
The Python side needs only the standard library.

## What it blocks

| Change | Python | TypeScript / JavaScript |
|---|---|---|
| a test removed | `def test_discount` is gone | `test('discount', ...)` is gone |
| fewer asserts | `self.assertEqual(price(2), 84)` deleted | `assert.equal(price(2), 84)` deleted |
| looser asserts | `assertEqual(x, 2)` → `assertTrue(x)` | `assert.equal(x, 2)` → `assert.ok(x)`, `toBe(2)` → `toBeTruthy()` |
| a skip added | `@unittest.skip`, `skipTest()`, `pytest.mark.skip`, `xfail` | `test.skip`, `{ skip: true }`, `t.skip()`, `describe.skip`, `it.todo` |
| only some tests run | | `test.only`, `{ only: true }` |
| the body emptied | `return` before the asserts, `pass` only | `return;` before the asserts, `{}` |
| failures swallowed | `except AssertionError: pass` | `catch {}` |
| the test run narrowed | a removed or changed line that runs the suite | the same, e.g. `"test"` in `package.json` |
| check lines removed | a net drop of watched lines, e.g. `check(` in a staging walk-through | |
| the guard changed | its scripts, `.test-guard.json`, the Claude hook, the CI workflow | |

## What passes without a person

Evidence in the same commit, no judgement:

- **moved**: the same test body appears under another name or file
- **renamed**: a new test keeps 75% of the old name's words and at least as many
  asserts. A negation that appears or disappears (`are_not_reported` →
  `are_reported`) is a changed behavior, never a rename
- **code under test deleted**: the removed test (or the removed asserts) used a
  function or class this commit deletes from the source
- **rewrite**: the changed test files keep at least as many tests and asserts, and
  new tests use at least 60% of the specific names the removed test used

Changed expected values (`84` → `85`) are never blocked, because intended behavior
changes do this all the time, but they are written into the commit message.

## Install

Copy `scripts/test-guard/` into the repo, write `.test-guard.json` (which files are
tests, which are source, which run the suite), then:

    sh scripts/test-guard/install.sh

For TypeScript, the reader needs the TypeScript 5 compiler API. TypeScript 7 (the
native port) has none, so `install.sh` puts `typescript@5` in `~/.cache/test-guard`
when the repo's own copy can't be used.

Before you trust it on your repo, see what it would have said about your history:

    python3 scripts/test-guard/test_guard.py replay

## Where it runs

1. **git `commit-msg` hook** (`install.sh`). A blocked commit prints why. Allowed
   findings are recorded as a `Test-Guard:` line in the commit message.
2. **Claude Code PreToolUse hook** (`claude_hook.py`, in `.claude/settings.json`).
   The agent cannot use `--no-verify`, change `core.hooksPath`, run `approve`, or
   edit the guard's files. It takes effect the moment the settings file exists.
3. **CI** (`.github/workflows/test-guard.yml`): every pushed commit is checked again.

To approve a flagged change, a person runs, in their own terminal (or with `!` in
Claude Code, which the hook does not see):

    python3 scripts/test-guard/test_guard.py approve

and commits again. The approval covers exactly the staged change; staging anything
else voids it. The commit gets a `Test-Guard-Approved:` line, which CI accepts.

## Commands

    python3 scripts/test-guard/test_guard.py check          # the staged change
    python3 scripts/test-guard/test_guard.py replay         # every past commit
    python3 scripts/test-guard/test_guard.py range A..B     # CI
    python3 scripts/test-guard/selftest.py                  # the cheats it must catch (VERBOSE=1 shows why)

## Known gaps

- Static only. A test that keeps its asserts but checks something weaker in a way
  the counts don't show (a looser regex, a wider tolerance) passes.
- Helpers and fixtures (`conftest.py`, fake clients, shared setup) are not compared.
- Tests named by a template string or a loop (`for (const x of cases) test(...)`) are
  read as one test.
- The CI check trusts a `Test-Guard-Approved:` line it cannot verify.
- Other agents (Codex, Gemini) do not read the Claude hook; the git hook and CI
  still apply to them.
