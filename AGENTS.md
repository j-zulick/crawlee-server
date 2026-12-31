# Working on crawlee-server

Instructions for coding agents and for people. `CLAUDE.md` points here.

## Before every push
Run `scripts/check-local.sh` on the commit. It runs the CI checks that need no Docker and no browser, and records the files
that passed. `.githooks/pre-push`, which its first run copies into this clone, refuses to push any others. To see a new
test or check fail, run it here: never push a commit to watch CI fail. It names what it did not run; CI runs all of it.
A fresh clone has no guard until that first run.

## Before changing the version
Read "When to release" in [DEPLOYMENT.md](DEPLOYMENT.md). A small find or a package update is no reason for a release: leave `version` as it is.
