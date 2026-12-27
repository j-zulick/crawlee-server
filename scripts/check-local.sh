#!/usr/bin/env bash
# Run before every push: the CI checks that need no Docker and no browser. When all pass, the checked files (the git tree
# of HEAD) are recorded, and .githooks/pre-push lets exactly those files through. CI stays the full check.
#   scripts/check-local.sh
set -u
if [ -z "${CHECK_LOCAL_CLEAN:-}" ]; then   # start again without the caller's variables, so no test can find a real key
  keep=(CHECK_LOCAL_CLEAN=1)
  for name in PATH HOME TMPDIR LANG USER HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy SSL_CERT_FILE \
    NODE_EXTRA_CA_CERTS REQUESTS_CA_BUNDLE PIP_CERT PLAYWRIGHT_BROWSERS_PATH; do
    [ -n "${!name:-}" ] && keep+=("$name=${!name}")
  done
  exec env -i "${keep[@]}" bash "$0" "$@"
fi
cd "$(dirname "$0")/.." || exit 1
record="$(cd "$(git rev-parse --git-common-dir)" && pwd)/checked-trees"
tree=$(git rev-parse 'HEAD^{tree}') || exit 1
tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT
failed=0

if [ -n "$(git status --porcelain)" ]; then
  git status --short | head -20
  echo "FAILED: commit or remove these files first. Only committed files are pushed, so only they can be checked."; exit 1
fi
# Switch the guard on for this clone. It is copied, so that it also guards branches from before it existed.
hook="$(git rev-parse --git-common-dir)/hooks/pre-push"
if [ -n "$(git config core.hooksPath)" ]; then echo "NOTE: git's core.hooksPath is set, so the push guard is off in this clone. Not changed."
elif [ -e "$hook" ] && ! grep -q 'scripts/check-local.sh' "$hook"; then echo "NOTE: $hook is another hook, so the push guard is off in this clone. Not changed."
else mkdir -p "${hook%/*}" && cp .githooks/pre-push "$hook"; fi

run() {   # run NAME COMMAND...: the output is shown only when the command fails
  local name=$1; shift
  if "$@" > "$tmp/log" 2>&1; then echo "ok       $name"
  else tail -40 "$tmp/log"; echo "FAILED   $name"; failed=1; fi
}
not_run() { echo "NOT RUN  $1" >> "$tmp/not-run"; }
secrets() {
  if ! gitleaks git --help > /dev/null 2>&1; then not_run "gitleaks (not installed, or too old)"
  elif ! git rev-parse -q --verify origin/main > /dev/null; then not_run "gitleaks (no origin/main to compare with)"
  else run "no secrets in the new commits (gitleaks)" gitleaks git --no-banner --redact --log-opts=origin/main..HEAD .; fi
}

with_yaml() {   # Python with PyYAML, from this machine or through uv
  if python3 -c 'import yaml' 2> /dev/null; then python3 "$@"; else uv run -q --no-project --with pyyaml==6.0.4 python "$@"; fi
}
if [ "$(uname)" = Darwin ]; then   # never start a browser on a Mac: the tests would launch any Chromium they find
  mkdir "$tmp/no-browsers"; export PLAYWRIGHT_BROWSERS_PATH="$tmp/no-browsers"
fi
workflows() { with_yaml -c "import glob, yaml; [yaml.safe_load(open(f))['jobs'] for f in glob.glob('.github/workflows/*.yml')]"; }

not_run "the push guard's own test (it pushes between throwaway folders, and this script pushes nothing)"
run "every workflow file can be read" workflows
run "install" npm ci --ignore-scripts
run "syntax" bash -c 'for f in src/*.mjs; do node --check "$f" || exit 1; done'
echo "         tests, one file at a time (several minutes)"
run "tests" node --test --test-concurrency=1 --test-reporter=spec test/*.test.mjs
if grep -q 'no Chromium' "$tmp/log"; then not_run "browser tests (no Chromium, or a Mac)"; fi
secrets
not_run "coverage limits, Node versions other than $(node -v)"
not_run "image builds, their memory test and arm64 (need Docker)"

cat "$tmp/not-run"
if [ "$(git rev-parse 'HEAD^{tree}')" != "$tree" ] || [ -n "$(git status --porcelain)" ]; then
  git status --short | head -20; echo "FAILED   files changed while the checks ran"; failed=1
fi
[ "$failed" = 0 ] || { echo "Not ready to push."; exit 1; }
echo "$tree" >> "$record"
echo "Passed. These files can be pushed; what was not run is left to CI."
