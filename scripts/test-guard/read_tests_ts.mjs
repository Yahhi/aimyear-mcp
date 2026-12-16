// test-guard's reader for TypeScript and JavaScript tests (node:test, Jest, Vitest, Mocha).
// stdin: {"mode": "tests" | "defs", "path": "...", "text": "..."}
// stdout: JSON. tests: {id: info} or null when the file does not parse; defs: [names].
// Uses the repo's own `typescript` package when it has the JS compiler API (5.x and
// earlier); TypeScript 7 (the native port) has none, so then the copy that
// test_guard.py installs in TEST_GUARD_TS_DIR (default ~/.cache/test-guard).
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

function loadTs() {
  const dirs = [process.cwd(), process.env.TEST_GUARD_TS_DIR
    || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'test-guard')];
  for (const dir of dirs) {
    try {
      const t = createRequire(path.join(dir, 'package.json'))('typescript');
      if (typeof t.createSourceFile === 'function') return t;
    } catch { /* try the next one */ }
  }
  process.stderr.write('test-guard: no TypeScript with the compiler API (5.x); run: '
    + 'npm install --prefix ~/.cache/test-guard typescript@5\n');
  process.exit(3);
}
const ts = loadTs();
const input = JSON.parse(readFileSync(0, 'utf8'));
const kind = /\.(tsx|jsx)$/.test(input.path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
const sf = ts.createSourceFile(input.path, input.text, ts.ScriptTarget.Latest, true, kind);

const TEST_FNS = new Set(['test', 'it', 'specify']);
const SUITE_FNS = new Set(['describe', 'suite', 'context']);
const EXACT = new Set(['equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'notEqual', 'notStrictEqual',
  'notDeepEqual', 'notDeepStrictEqual', 'match', 'doesNotMatch', 'throws', 'rejects', 'partialDeepStrictEqual',
  'toBe', 'toEqual', 'toStrictEqual', 'toThrow', 'toThrowError', 'toMatch', 'toContain', 'toContainEqual',
  'toHaveLength', 'toMatchObject', 'toHaveProperty', 'toBeNull', 'toBeUndefined', 'toBeGreaterThan',
  'toBeLessThan', 'toBeCloseTo', 'toHaveBeenCalledWith', 'toHaveBeenCalledTimes', 'toMatchInlineSnapshot']);

function calleeParts(call) {
  // test.skip(...) -> ['test', 'skip']; it(...) -> ['it']
  const e = call.expression;
  if (ts.isIdentifier(e)) return [e.text];
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) return [e.expression.text, e.name.text];
  return [];
}

function title(arg) {
  if (!arg) return '(no name)';
  if (ts.isStringLiteralLike(arg)) return arg.text;
  return arg.getText(sf).slice(0, 120);
}

function leftmost(expr) {
  while (ts.isPropertyAccessExpression(expr) || ts.isCallExpression(expr) || ts.isElementAccessExpression(expr)) {
    expr = expr.expression;
  }
  return expr;
}

function assertionName(call) {
  // assert(x) / assert.equal / t.assert.ok / assert.strict.equal / expect(x).not.toBe(...)
  const e = call.expression;
  if (ts.isIdentifier(e) && e.text === 'assert') return 'ok';
  if (!ts.isPropertyAccessExpression(e)) return null;
  const name = e.name.text;
  const text = e.expression.getText(sf);
  if (/^(\w+\.)?assert(\.strict)?$/.test(text)) return name;
  const left = leftmost(e.expression);
  if (ts.isIdentifier(left) && left.text === 'expect' && name.startsWith('to')) return name;
  return null;
}

function optionsSkip(args) {
  for (const a of args) {
    if (!ts.isObjectLiteralExpression(a)) continue;
    for (const p of a.properties) {
      const n = p.name && p.name.getText(sf);
      if (n === 'skip' || n === 'todo') {
        const v = ts.isPropertyAssignment(p) ? p.initializer.getText(sf) : 'true';
        if (v !== 'false' && v !== 'undefined') return `{ ${n}: ${v.slice(0, 40)} }`;
      }
      if (n === 'only' && ts.isPropertyAssignment(p) && p.initializer.getText(sf) !== 'false') return 'only';
    }
  }
  return null;
}

function info(fn, extraSkips, only) {
  let asserts = 0, exact = 0, swallowed = 0;
  const skips = [...extraSkips];
  const refs = new Set();
  const expected = [];
  const param = fn.parameters[0] && ts.isIdentifier(fn.parameters[0].name) ? fn.parameters[0].name.text : null;
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const an = assertionName(n);
      if (an) {
        asserts += 1;
        if (EXACT.has(an)) exact += 1;
        const lit = (m) => {
          if (ts.isNumericLiteral(m)) expected.push(m.text);
          else if (ts.isStringLiteralLike(m) && m.text.length < 40) expected.push(JSON.stringify(m.text));
          else if (m.kind === ts.SyntaxKind.TrueKeyword || m.kind === ts.SyntaxKind.FalseKeyword
                   || m.kind === ts.SyntaxKind.NullKeyword) expected.push(m.getText(sf));
          ts.forEachChild(m, lit);
        };
        n.arguments.forEach(lit);
      }
      const e = n.expression;
      if (ts.isPropertyAccessExpression(e) && ['skip', 'todo'].includes(e.name.text)) {
        const obj = e.expression.getText(sf);
        if (obj === param || obj === 'this' || obj === 'context') skips.push(n.getText(sf).slice(0, 80));
      }
    }
    if (ts.isCatchClause(n) && n.block.statements.length === 0) swallowed += 1;
    if (ts.isIdentifier(n)) refs.add(n.text);
    ts.forEachChild(n, visit);
  };
  visit(fn.body);
  let empty = false, earlyReturn = false;
  if (ts.isBlock(fn.body)) {
    const st = fn.body.statements;
    empty = st.length === 0 || st.every(s => ts.isReturnStatement(s) || ts.isEmptyStatement(s));
    earlyReturn = st.length > 1 && ts.isReturnStatement(st[0]);
  }
  const body = fn.body.getText(sf).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ');
  const hash = createHash('sha256').update(body).digest('hex').slice(0, 16);
  return { expected: expected.sort(), asserts, exact, skips, swallowed, empty, early_return: earlyReturn,
           hash, refs: [...refs], only };
}

function collectTests() {
  const tests = {};
  const add = (id, value) => {
    let key = id, i = 2;
    while (tests[key]) key = `${id} #${i++}`;
    tests[key] = value;
  };
  const walk = (node, prefix, inheritedSkip, inheritedOnly) => {
    if (ts.isCallExpression(node)) {
      const [base, mod] = calleeParts(node);
      const fn = [...node.arguments].reverse().find(a => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
      const opt = optionsSkip(node.arguments.slice(1));
      const skip = (mod === 'skip' || mod === 'todo') ? `${base}.${mod}` : (opt && opt !== 'only' ? opt : null);
      const only = inheritedOnly || mod === 'only' || opt === 'only';
      if (SUITE_FNS.has(base) && fn) {
        const name = `${prefix}${title(node.arguments[0])} > `;
        ts.forEachChild(fn.body, c => walk(c, name, skip || inheritedSkip, only));
        return;
      }
      if (TEST_FNS.has(base)) {
        const id = `${input.path}::${prefix}${title(node.arguments[0])}`;
        const skips = [skip, inheritedSkip && `suite ${inheritedSkip}`].filter(Boolean);
        if (fn) add(id, info(fn, skips, only));
        else add(id, { expected: [], asserts: 0, exact: 0, skips: skips.length ? skips : ['no body (todo)'],
                       swallowed: 0, empty: true, early_return: false, hash: 'none', refs: [], only });
        return;  // subtests (t.test) count as part of this test
      }
    }
    ts.forEachChild(node, c => walk(c, prefix, inheritedSkip, inheritedOnly));
  };
  walk(sf, '', null, false);
  return tests;
}

function collectDefs() {
  const names = new Set();
  const visit = (n) => {
    if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isMethodDeclaration(n)
         || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) && n.name) names.add(n.name.getText(sf));
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer
        && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) names.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...names];
}

if (input.mode === 'defs') {
  process.stdout.write(JSON.stringify(collectDefs()));
} else {
  process.stdout.write(JSON.stringify(sf.parseDiagnostics && sf.parseDiagnostics.length ? null : collectTests()));
}
