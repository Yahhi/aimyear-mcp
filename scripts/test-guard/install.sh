#!/bin/sh
# Install test-guard's git hook in this clone (worktrees share it).
set -e
root=$(git rev-parse --show-toplevel)
# the folder git actually runs hooks from: core.hooksPath when the repo sets one
# (a hook in .git/hooks is silently ignored then), else the shared .git/hooks
hooks=$(git rev-parse --path-format=absolute --git-path hooks)
mkdir -p "$hooks"
if [ -e "$hooks/commit-msg" ] && ! grep -q test_guard "$hooks/commit-msg"; then
  echo "a commit-msg hook already exists: add this line to it instead:"
  echo "  python3 \"\$(git rev-parse --show-toplevel)/scripts/test-guard/test_guard.py\" commit-msg \"\$1\" || exit 1"
  exit 1
fi
cat > "$hooks/commit-msg" <<'HOOK'
#!/bin/sh
exec python3 "$(git rev-parse --show-toplevel)/scripts/test-guard/test_guard.py" commit-msg "$1"
HOOK
chmod +x "$hooks/commit-msg"
echo "test-guard: commit-msg hook installed in $hooks"

# TypeScript and JavaScript tests are read with the TypeScript 5 compiler API.
# TypeScript 7 (the native port) has none, so then a copy goes to the cache.
if [ -f "$root/package.json" ]; then
  if ! (cd "$root" && echo '{"mode":"defs","path":"a.ts","text":""}' \
        | node "$root/scripts/test-guard/read_tests_ts.mjs" >/dev/null 2>&1); then
    dir=${TEST_GUARD_TS_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/test-guard}
    npm install --prefix "$dir" --no-audit --no-fund --silent typescript@5
    echo "test-guard: typescript@5 installed in $dir for reading TypeScript tests"
  fi
fi
