#!/usr/bin/env bash
# Tests .githooks/pre-push with real pushes between throwaway repositories. Needs only git.
set -u
hook="$(cd "$(dirname "$0")/.." && pwd)/.githooks/pre-push"
[ -x "$hook" ] || { echo "$hook is missing or not executable"; exit 1; }
tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_COMMITTER_NAME=t GIT_AUTHOR_EMAIL=noreply@github.com GIT_COMMITTER_EMAIL=noreply@github.com
bad=0
expect() {   # expect allowed|refused NAME PUSH-ARGUMENTS...
  local want=$1 name=$2 got=allowed; shift 2
  git push -q origin "$@" > "$tmp/out" 2>&1 || got=refused
  [ "$got" = allowed ] || grep -q '^pre-push: ' "$tmp/out" || got="failed for another reason"
  if [ "$got" = "$want" ]; then echo "ok   $name"; else cat "$tmp/out"; echo "FAIL $name: $got, expected $want"; bad=1; fi
}
commit() { echo "$1" > file; git add file; git commit -qm "$1"; }
pass() { git rev-parse "HEAD^{tree}" >> "$(git rev-parse --git-common-dir)/checked-trees"; }

git init -q --bare -b main "$tmp/remote"
git init -q -b main "$tmp/work" && cd "$tmp/work" || exit 1
git remote add origin "$tmp/remote"; commit start; git push -q origin main
mkdir "$tmp/hooks"; cp "$hook" "$tmp/hooks/"; git config core.hooksPath "$tmp/hooks"

git switch -qc one;       expect allowed "a commit that main already has" one
commit first;             expect refused "files that were not checked" one
grep -q scripts/check-local.sh "$tmp/out" || { echo "FAIL the message does not name scripts/check-local.sh"; bad=1; }
pass;                     expect allowed "files that passed" one
commit second;            expect refused "a new commit after a pass" one
pass; git commit -q --amend -m "other words"; expect allowed "the same files with another message" one
git switch -qc two;       commit third; expect refused "two branches, one not checked" one two
                          expect refused "HEAD as the name" HEAD:refs/heads/two
git tag v1;               expect allowed "a tag" v1
                          expect allowed "a deletion" :one
git worktree add -q "$tmp/tree" -b three; cd "$tmp/tree" || exit 1
commit fourth;            expect refused "a linked worktree, not checked" three
(cd "$tmp/work" && git switch -q --detach three && pass); expect allowed "a linked worktree, passed in the other" three
exit "$bad"
