---
name: publish-images
description: Build the Lunabee Plane Docker images (plane-frontend, plane-space, plane-admin, plane-live, plane-backend, plane-proxy) on this machine and push them to GHCR under ghcr.io/lunabeestudio. Use when asked to build, publish, push or release the Plane Docker images, or to run the publish-images script.
---

# Publish the Lunabee Plane images

Images are built **on the dev machine** and pushed to GHCR, never built on a server. Same approach as
`french-map`'s `ign release image`. The upstream workflow `.github/workflows/build-branch.yml` pushes to Docker Hub
`makeplane/*` and does not run on this fork's branches: do not use it.

| Image | Context | Dockerfile |
| --- | --- | --- |
| `ghcr.io/lunabeestudio/plane-frontend` | `.` | `apps/web/Dockerfile.web` |
| `ghcr.io/lunabeestudio/plane-space` | `.` | `apps/space/Dockerfile.space` |
| `ghcr.io/lunabeestudio/plane-admin` | `.` | `apps/admin/Dockerfile.admin` |
| `ghcr.io/lunabeestudio/plane-live` | `.` | `apps/live/Dockerfile.live` |
| `ghcr.io/lunabeestudio/plane-backend` | `apps/api` | `apps/api/Dockerfile.api` |
| `ghcr.io/lunabeestudio/plane-proxy` | `apps/proxy` | `apps/proxy/Dockerfile.ce` |

Each image gets three tags on the same build: the immutable `sha-<12-char git sha>` and `vX.Y.Z-W` (for rollback), and
a mutable tag, `latest` by default (`--tag`). Each carries the OCI labels `org.opencontainers.image.source` (the fork's
URL, which also links the GHCR package to the repo), `org.opencontainers.image.revision` (the commit) and
`org.opencontainers.image.version`.

## Version

`.lunabee/version` holds `X.Y.Z-W`: `X.Y.Z` is upstream's release the build is made from (the newest upstream release
tag merged into the branch), `W` is Lunabee's revision number, which only goes up, across upstream releases too.
`plane-backend` gets it as `APP_VERSION` (build arg of `apps/api/Dockerfile.api`), so the instance reports `X.Y.Z-W`:
the admin page shows it, and deploy tooling orders builds by it (`1.5.2` < `1.5.2-1` < `1.5.2-2` < `1.5.3-rc1`).

- Bump `W` in the change it versions (the PR that changes Plane), never reuse one: the script refuses a version
  already published from another commit (a retry of the same commit is allowed).
- After merging a new upstream release, set the new `X.Y.Z` and bump `W` as for any change, without resetting it (e.g.
  `1.5.3-4` then `1.6.0-5`): the script refuses an `X.Y.Z` that is not the newest upstream release merged. `1.5.3-1` is
  the one reset, from before this rule.

## Prerequisites

- A Docker daemon is running. On a Mac, use colima (no Docker Desktop), with Rosetta for the `linux/amd64` builds:
  `colima start --vm-type vz --vz-rosetta --cpu 8 --memory 16 --disk 100`, then `docker context use colima`. The
  web and space builds need several GB of memory: the colima default (2 GB) is too small.
- The `docker-buildx` plugin (the Dockerfiles use BuildKit's `RUN --mount`): `brew install docker-buildx`, with
  `/opt/homebrew/lib/docker/cli-plugins` in `cliPluginsExtraDirs` of `~/.docker/config.json`.
- GHCR credentials: `GHCR_USER` and `GHCR_TOKEN` (a classic token with `write:packages`), from the environment or
  from `.lunabee/ghcr.env` (gitignored). Without them, the script uses an existing `docker login ghcr.io`.
- `.lunabee/version` names the version to publish (see above), and upstream's release tags are fetched
  (`git fetch upstream --tags`).
- No uncommitted tracked change: the revision label would lie. `--allow-dirty` overrides this, for an emergency fix only.

## Steps

1. Usually from `lunabee`, run `.claude/skills/publish-images/publish.sh` with the options the user asked for:
   `--tag <tag>`, `--only plane-backend,plane-frontend`, `--platform linux/arm64`, `--dry-run`.
2. Report the pushed refs it prints, or the failing image and the last lines of its error.

## Rules

- Never push to `makeplane/*` or Docker Hub.
- Do not run it with `--allow-dirty` unless the user asks.
- A new GHCR package starts **private**. Making it public, or granting access, is done by an org admin in the
  package settings on GitHub: say so after a first push.
- The AIO image (`deployments/aio/community`) is not built: its Dockerfile copies from `makeplane/plane-*` images.
