#!/usr/bin/env bash
# publish-images skill: build the Plane service images on this machine and push them to GHCR.
#
#   publish.sh [--tag TAG] [--only NAME[,NAME...]] [--platform PLATFORM] [--allow-dirty] [--dry-run]
#
#   --tag TAG        mutable tag pushed next to the immutable sha-<git-sha> tag (default: latest)
#   --only NAMES     build only these images, e.g. --only plane-backend,plane-frontend
#   --platform P     docker build platform (default: linux/amd64, the servers are x86)
#   --allow-dirty    build even with uncommitted tracked changes (the image would carry a wrong revision label)
#   --dry-run        print the docker commands without running them
#
# Credentials: GHCR_USER and GHCR_TOKEN (a token with write:packages), from the environment or from
# .lunabee/ghcr.env (gitignored). Without them, the script relies on an existing `docker login ghcr.io`.
#
# Exit codes: 0 all images pushed, 1 error.
set -euo pipefail

IMAGE_PREFIX=${IMAGE_PREFIX:-ghcr.io/lunabeestudio}
SOURCE_URL=https://github.com/LunabeeStudio/plane

# name|build context|Dockerfile, relative to the repo root (same as .github/workflows/build-branch.yml).
IMAGES=(
  "plane-frontend|.|apps/web/Dockerfile.web"
  "plane-space|.|apps/space/Dockerfile.space"
  "plane-admin|.|apps/admin/Dockerfile.admin"
  "plane-live|.|apps/live/Dockerfile.live"
  "plane-backend|apps/api|apps/api/Dockerfile.api"
  "plane-proxy|apps/proxy|apps/proxy/Dockerfile.ce"
)

die() { echo "publish.sh: $*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }

tag=latest only="" platform=linux/amd64 allow_dirty=false dry_run=false
while [ $# -gt 0 ]; do
  case "$1" in
    --tag) tag=${2:?--tag needs a value}; shift 2 ;;
    --only) only=${2:?--only needs a value}; shift 2 ;;
    --platform) platform=${2:?--platform needs a value}; shift 2 ;;
    --allow-dirty) allow_dirty=true; shift ;;
    --dry-run) dry_run=true; shift ;;
    *) die "unknown argument: $1" ;;
  esac
done

run() {
  echo "+ $*"
  $dry_run || "$@"
}

# GHCR often refuses the first push to a new package ("denied" or an EOF), then accepts the same push.
push() { # ref
  local i
  for i in 1 2 3; do
    run docker push "$1" && return 0
    [ "$i" -lt 3 ] && { echo "  push of $1 failed (try $i/3), retrying in 10s"; sleep 10; }
  done
  die "push of $1 failed 3 times"
}

cd "$(git rev-parse --show-toplevel)"

if ! $allow_dirty && ! { git diff --quiet && git diff --cached --quiet; }; then
  git diff --name-only HEAD | sed 's/^/  /' >&2
  die "tracked changes: the images would be labelled with a commit that does not match them. Commit them, or pass --allow-dirty"
fi

selected=()
for entry in "${IMAGES[@]}"; do
  name=${entry%%|*}
  if [ -z "$only" ] || [[ ",$only," == *",$name,"* ]]; then selected+=("$entry"); fi
done
[ ${#selected[@]} -gt 0 ] || die "--only matched no image; known: $(printf '%s ' "${IMAGES[@]%%|*}")"

$dry_run || docker info >/dev/null 2>&1 || die "the Docker daemon is not running (on a Mac: colima start --vm-type vz --vz-rosetta --cpu 8 --memory 16 --disk 100)"
$dry_run || docker buildx version >/dev/null 2>&1 || die "docker-buildx is missing (brew install docker-buildx), the Dockerfiles need BuildKit"

revision=$(git rev-parse HEAD)
sha_tag="sha-$(git rev-parse --short=12 HEAD)"

if [ -z "${GHCR_TOKEN:-}" ] && [ -f .lunabee/ghcr.env ]; then
  set -a; . .lunabee/ghcr.env; set +a
fi
if [ -n "${GHCR_TOKEN:-}" ]; then
  [ -n "${GHCR_USER:-}" ] || die "GHCR_TOKEN is set but GHCR_USER is not"
  say "docker login ghcr.io as $GHCR_USER"
  $dry_run || printf '%s' "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USER" --password-stdin
else
  echo "  GHCR_USER/GHCR_TOKEN not set: using the existing docker login for ghcr.io"
fi

pushed=()
for entry in "${selected[@]}"; do
  IFS='|' read -r name context dockerfile <<<"$entry"
  ref="$IMAGE_PREFIX/$name"
  say "$name: build $platform from $dockerfile"
  run docker build --platform "$platform" \
    --label "org.opencontainers.image.source=$SOURCE_URL" \
    --label "org.opencontainers.image.revision=$revision" \
    -t "$ref:$sha_tag" -t "$ref:$tag" \
    -f "$dockerfile" "$context"
  push "$ref:$sha_tag"
  push "$ref:$tag"
  pushed+=("$ref:$sha_tag" "$ref:$tag")
done

say "pushed"
printf '  %s\n' "${pushed[@]}"
