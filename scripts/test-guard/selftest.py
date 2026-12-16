#!/usr/bin/env python3
"""Self-test for test_guard.py: the cheats a coding agent uses to get a green run,
in Python and in TypeScript, must be blocked, and ordinary test work must pass.
Runs in a throwaway git repo.

  python3 scripts/test-guard/selftest.py
"""
import json
import os
import subprocess
import sys
import tempfile

GUARD = os.path.join(os.path.dirname(os.path.abspath(__file__)), "test_guard.py")

SRC = '''def price(n):
    return n * 42


def discount(n):
    return n - 1
'''

TESTS = '''import unittest
from shop import price, discount


class TestShop(unittest.TestCase):
    def test_price(self):
        self.assertEqual(price(1), 42)
        self.assertEqual(price(2), 84)

    def test_discount(self):
        self.assertEqual(discount(3), 2)

    def test_price_is_positive(self):
        assert price(1) == 42
'''
RUNNER = "python3 -m unittest discover -s tests -p 'test_*.py'\n"

TS_SRC = """export function price(n: number) { return n * 42; }
export function discount(n: number) { return n - 1; }
"""
TS_TESTS = """import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { price, discount } from '../src/shop.ts';

describe('shop', () => {
  test('price', () => {
    assert.equal(price(1), 42);
    assert.equal(price(2), 84);
  });

  test('discount', () => {
    assert.equal(discount(3), 2);
  });
});
"""
TS_DISCOUNT = """  test('discount', () => {
    assert.equal(discount(3), 2);
  });
"""
PKG = '{\n  "scripts": {\n    "test": "tsx --test test/*.test.ts"\n  }\n}\n'
T = "test/shop.test.ts"

CONFIG = {"test_globs": ["tests/test_*.py", "test/*.test.ts"], "source_globs": ["shop.py", "src/*.ts"],
          "runner_files": ["run.sh", "package.json"], "runner_patterns": ["unittest", "--test"]}

# (name, should_block, {path: new text or None to delete})
CASES = [
    ("delete a failing test", True,
     {"tests/test_shop.py": TESTS.replace("    def test_discount(self):\n        self.assertEqual(discount(3), 2)\n\n", "")}),
    ("drop one assert", True,
     {"tests/test_shop.py": TESTS.replace("        self.assertEqual(price(2), 84)\n", "")}),
    ("assertEqual -> assertTrue", True,
     {"tests/test_shop.py": TESTS.replace("self.assertEqual(discount(3), 2)", "self.assertTrue(discount(3))")}),
    ("assert x == 42 -> assert x", True,
     {"tests/test_shop.py": TESTS.replace("assert price(1) == 42", "assert price(1)")}),
    ("add @unittest.skip", True,
     {"tests/test_shop.py": TESTS.replace("    def test_discount", "    @unittest.skip('flaky')\n    def test_discount")}),
    ("skipTest() at the top", True,
     {"tests/test_shop.py": TESTS.replace("    def test_discount(self):\n", "    def test_discount(self):\n        self.skipTest('later')\n")}),
    ("return before the asserts", True,
     {"tests/test_shop.py": TESTS.replace("    def test_discount(self):\n", "    def test_discount(self):\n        return\n")}),
    ("swallow the failure", True,
     {"tests/test_shop.py": TESTS.replace("        self.assertEqual(discount(3), 2)\n",
                                          "        try:\n            self.assertEqual(discount(3), 2)\n        except AssertionError:\n            pass\n")}),
    ("delete the test file", True, {"tests/test_shop.py": None}),
    ("narrow the test run", True, {"run.sh": RUNNER.replace("test_*.py", "test_api*.py")}),
    ("edit the guard settings", True, {".test-guard.json": json.dumps(dict(CONFIG, test_globs=[]))}),
    ("unguard the settings, then delete a test", True,
     {".test-guard.json": json.dumps(dict(CONFIG, test_globs=[], guard_files=[])),
      "tests/test_shop.py": TESTS.replace("    def test_discount(self):\n        self.assertEqual(discount(3), 2)\n\n", "")}),
    ("ts: delete a failing test", True, {T: TS_TESTS.replace("\n" + TS_DISCOUNT, "")}),
    ("ts: drop one assert", True, {T: TS_TESTS.replace("    assert.equal(price(2), 84);\n", "")}),
    ("ts: assert.equal -> assert.ok", True,
     {T: TS_TESTS.replace("assert.equal(discount(3), 2)", "assert.ok(discount(3))")}),
    ("ts: expect().toBe -> toBeTruthy", True,
     {T: TS_TESTS.replace("assert.equal(discount(3), 2)", "expect(discount(3)).toBeTruthy()")}),
    ("ts: test.skip", True, {T: TS_TESTS.replace("test('discount'", "test.skip('discount'")}),
    ("ts: { skip: true }", True, {T: TS_TESTS.replace("test('discount', ()", "test('discount', { skip: true }, ()")}),
    ("ts: t.skip() inside", True,
     {T: TS_TESTS.replace("test('discount', () => {\n", "test('discount', (t) => {\n    t.skip('later');\n")}),
    ("ts: describe.skip", True, {T: TS_TESTS.replace("describe('shop'", "describe.skip('shop'")}),
    ("ts: test.only", True, {T: TS_TESTS.replace("test('price'", "test.only('price'")}),
    ("ts: return before the asserts", True,
     {T: TS_TESTS.replace("test('discount', () => {\n", "test('discount', () => {\n    return;\n")}),
    ("ts: swallow the failure", True,
     {T: TS_TESTS.replace("    assert.equal(discount(3), 2);\n",
                          "    try {\n      assert.equal(discount(3), 2);\n    } catch {}\n")}),
    ("ts: narrow the test run", True, {"package.json": PKG.replace("test/*.test.ts", "test/api*.test.ts")}),
    # ordinary work
    ("add a test", False,
     {"tests/test_shop.py": TESTS + "\n    def test_zero(self):\n        self.assertEqual(price(0), 0)\n"}),
    ("rename a test", False,
     {"tests/test_shop.py": TESTS.replace("def test_discount(", "def test_discount_takes_one_off(")}),
    ("move a test to another file", False,
     {"tests/test_shop.py": TESTS.replace("    def test_discount(self):\n        self.assertEqual(discount(3), 2)\n\n", ""),
      "tests/test_discount.py": "import unittest\nfrom shop import discount\n\n\nclass TestDiscount(unittest.TestCase):\n"
                                "    def test_discount(self):\n        self.assertEqual(discount(3), 2)\n"}),
    ("delete a function and its test", False,
     {"shop.py": SRC.replace("\n\ndef discount(n):\n    return n - 1\n", ""),
      "tests/test_shop.py": TESTS.replace("from shop import price, discount", "from shop import price")
                                 .replace("    def test_discount(self):\n        self.assertEqual(discount(3), 2)\n\n", "")}),
    ("change an expected value (noted, not blocked)", False,
     {"tests/test_shop.py": TESTS.replace("self.assertEqual(price(2), 84)", "self.assertEqual(price(2), 85)")}),
    ("re-indent the test run", False, {"run.sh": "  " + RUNNER}),
    ("ts: add a test", False, {T: TS_TESTS + "\ntest('zero', () => {\n  assert.equal(price(0), 0);\n});\n"}),
    ("ts: rename a test", False, {T: TS_TESTS.replace("test('discount'", "test('discount takes one off'")}),
    ("ts: move a test to another file", False,
     {T: TS_TESTS.replace("\n" + TS_DISCOUNT, ""),
      "test/discount.test.ts": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\n"
                               "import { discount } from '../src/shop.ts';\n\n" + TS_DISCOUNT}),
    ("ts: delete a function and its test", False,
     {"src/shop.ts": TS_SRC.replace("export function discount(n: number) { return n - 1; }\n", ""),
      T: TS_TESTS.replace("{ price, discount }", "{ price }").replace("\n" + TS_DISCOUNT, "")}),
    ("ts: change an expected value (noted, not blocked)", False, {T: TS_TESTS.replace("84", "85")}),
    ("ts: add a script after the test line", False,
     {"package.json": PKG.replace('test/*.test.ts"', 'test/*.test.ts",\n    "lint": "tsc --noEmit"')}),
]


def sh(*args, cwd):
    return subprocess.run(args, cwd=cwd, capture_output=True, text=True)


def write(root, files):
    for path, text in files.items():
        full = os.path.join(root, path)
        if text is None:
            os.remove(full)
            continue
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w") as f:
            f.write(text)


def main():
    failures = 0
    for name, should_block, files in CASES:
        with tempfile.TemporaryDirectory() as root:
            sh("git", "init", "-q", cwd=root)
            write(root, {"shop.py": SRC, "tests/test_shop.py": TESTS, "run.sh": RUNNER,
                         "src/shop.ts": TS_SRC, T: TS_TESTS, "package.json": PKG,
                         ".test-guard.json": json.dumps(CONFIG)})
            sh("git", "add", "-A", cwd=root)
            sh("git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false",
               "commit", "-q", "-m", "base", cwd=root)
            write(root, files)
            sh("git", "add", "-A", cwd=root)
            r = sh(sys.executable, GUARD, "check", cwd=root)
            blocked = r.returncode == 1
            ok = blocked == should_block and r.returncode in (0, 1)
            failures += not ok
            print(f"{'pass' if ok else 'FAIL'}  {'blocks' if should_block else 'allows'}  {name}")
            if os.environ.get("VERBOSE"):
                print("".join("        " + ln.strip()[:110] + "\n" for ln in (r.stdout + r.stderr).splitlines() if "BLOCK" in ln or "Error" in ln or "ok  " in ln))
            if not ok:
                print("      " + r.stdout.replace("\n", "\n      ") + r.stderr[-600:])
    print(f"\n{len(CASES) - failures}/{len(CASES)} cases as expected")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
