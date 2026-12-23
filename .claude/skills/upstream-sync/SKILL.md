---
name: upstream-sync
description: Sync the LunabeeStudio/plane fork with upstream makeplane/plane, then merge upstream master (its releases) into lunabee through a PR, resolving merge conflicts and reporting them in the PR. Use when asked to check upstream news, sync or update the fork, pull upstream, bring master up to date, merge a new Plane release into lunabee, or run the upstream-sync script.
---

# Upstream sync for the lunabee fork

Remotes: `origin` = `LunabeeStudio/plane` (the fork), `upstream` = `makeplane/plane`. If `upstream` is missing, the
script stops and prints the `git remote add` command.

| Branch | Policy |
| --- | --- |
| `master` | Mirrors upstream, which keeps only releases on it (one `release: vX.Y.Z` commit each). The script fast-forwards origin without asking (and creates the branch on origin if it is missing), and stops if origin has commits of its own. |
| `lunabee` | Lunabee's branch and the fork's default branch: an upstream release plus Lunabee's changes. It takes upstream `master` by **merge** (never rebase, never force-push), on a `sync/master-<sha>` branch, through a PR into `lunabee`. |
| `preview`, `develop` | Not used. `preview` is upstream's default branch, unreleased work; `develop` is abandoned (last commit at v0.24.1). |

The script is `sync.sh` next to this file. It re-runs itself from a temp copy, because it switches branches in the
repo that holds it. This skill exists only on `lunabee` and branches made from it.

## Steps

1. From the repo root, with no tracked changes, run `.claude/skills/upstream-sync/sync.sh`. Print what it reports as
   upstream news: the commits brought into each branch.
2. Act on its exit code:
   - **0**: done. Either nothing new, a branch already pushed (it prints the PR), or a clean merge with its PR opened.
     Go to step 5.
   - **1**: an error, e.g. a dirty tree or origin ahead of upstream. Report it. Do not work around it.
   - **2**: the merge stopped on conflicts, on the `sync/master-<sha>` branch. Go to step 3.
3. Resolve each conflicted file (`git diff --name-only --diff-filter=U`):
   - Find each side's intent. `mb=$(git merge-base origin/lunabee origin/master)`, then
     `git log --oneline $mb..origin/lunabee -- <file>` and `git log --oneline $mb..origin/master -- <file>`.
   - Default: take upstream's version and reapply the Lunabee change on top. Upstream code moves on, and Lunabee
     changes are small and deliberate.
   - Check: `git diff origin/master -- <file>` must show only Lunabee's own changes. Check also that no conflict
     marker is left.
   - Migrations: never edit `apps/api/migrations_lockfile.txt` by hand. If a conflict touches it or
     `apps/api/plane/db/migrations/`, stop and ask the user (see "Migrations" in `AGENTS.md`).
   - When a side's intent is unclear, or both sides changed behaviour in ways that do not combine, stop and ask the
     user. Do not guess.
   - Then `git add` the files and run `git commit --no-edit`.
4. Write the conflict report to a file in the scratchpad and run `.claude/skills/upstream-sync/sync.sh --finish --notes <file>`.
   It pushes the branch and opens the PR, with the upstream commit list followed by the notes. The notes use this shape:

   ```markdown
   ## Conflicts

   <N> file(s). <Other files changed on both sides, auto-merged: list, or "No other file was changed on both sides.">

   ### `<path>`
   - Upstream (`<sha>`, #<pr>): <what it changed>.
   - `lunabee` (`<sha>`): <what it changed>.
   - Resolution: <what was kept>. Compared with `master`, the file now differs only by <the Lunabee changes>.

   ## Not verified

   - <builds and tests not run after the merge>

   🤖 Generated with [Claude Code](https://claude.com/claude-code)
   ```

   To list the files changed on both sides: `comm -12 <(git diff --name-only $mb origin/lunabee | sort) <(git diff --name-only $mb origin/master | sort)`.
5. Report to the user:
   - the number of commits brought into each branch;
   - the conflicts and how each was resolved;
   - the PR link;
   - what was not built or tested (`pnpm check`, the backend test suite, the Docker images).

   The repo is left on the sync branch. Say so.

## Rules

- A sync that merges a new upstream release `X.Y.Z` sets `.lunabee/version` to `X.Y.Z-W` in the same PR
  (publish-images refuses another `X.Y.Z`). `W` is not reset: it is the previous `W` + 1, e.g. `1.5.3-4` then `1.6.0-5`.
- Do not merge the PR. The user reviews it.
- The PR must be merged with "Create a merge commit". A squash or rebase drops upstream's commits from the history:
  publish-images then refuses the version, and the next sync conflicts again. Tell the user in the report.
- Do not push to `lunabee` directly, and do not force-push any branch.
- If any merged upstream commit touches a Lunabee area (`.claude/skills/`, the Dockerfiles used by the
  `publish-images` skill, migrations), list it under "Not verified" even when git merged it cleanly.
