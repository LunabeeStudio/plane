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

Each image gets two tags on the same build: the immutable `sha-<12-char git sha>` (for rollback) and a mutable tag,
`latest` by default (`--tag`). Each carries the OCI labels `org.opencontainers.image.source` (the fork's URL, which
also links the GHCR package to the repo) and `org.opencontainers.image.revision` (the commit).

## Prerequisites

- A Docker daemon is running. On a Mac, use colima (no Docker Desktop), with Rosetta for the `linux/amd64` builds:
  `colima start --vm-type vz --vz-rosetta --cpu 8 --memory 16 --disk 100`, then `docker context use colima`. The
  web and space builds need several GB of memory: the colima default (2 GB) is too small.
- The `docker-buildx` plugin (the Dockerfiles use BuildKit's `RUN --mount`): `brew install docker-buildx`, with
  `/opt/homebrew/lib/docker/cli-plugins` in `cliPluginsExtraDirs` of `~/.docker/config.json`.
- GHCR credentials: `GHCR_USER` and `GHCR_TOKEN` (a classic token with `write:packages`), from the environment or
  from `.lunabee/ghcr.env` (gitignored). Without them, the script uses an existing `docker login ghcr.io`.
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
