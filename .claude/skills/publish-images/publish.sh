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
# Version: .lunabee/version holds X.Y.Z-W, upstream's release X.Y.Z (the newest one merged here) and W, Lunabee's
# revision number, bumped for every build with changes and never reset, not even for a new X.Y.Z. Every image is tagged
# vX.Y.Z-W, plane-backend reports it as the instance version (APP_VERSION). A version is pushed once: publishing another
# commit under it is refused.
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

[ -f .lunabee/version ] || die ".lunabee/version is missing: it holds the version to publish, X.Y.Z-W"
version=$(tr -d '[:space:]' <.lunabee/version)
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-[1-9][0-9]*$ ]] || die ".lunabee/version is '$version', not X.Y.Z-W (W from 1)"
upstream_release=$(git describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' --exclude 'v*-*' 2>/dev/null) ||
  die "no upstream release tag in this history: git fetch upstream --tags"
[ "${version%-*}" = "${upstream_release#v}" ] ||
  die ".lunabee/version is $version, but the newest upstream release merged here is $upstream_release: set ${upstream_release#v}-$((${version##*-} + 1)), or, if ${version%-*} was merged here, its PR was squashed (see the upstream-sync skill)"
version_tag="v$version"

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

# The only reuse of a version tag is a retry of the same commit: the tag then holds the image of its sha tag
digest() { docker buildx imagetools inspect --format '{{.Manifest.Digest}}' "$1" 2>/dev/null; }
if ! $dry_run; then
  for entry in "${selected[@]}"; do
    ref="$IMAGE_PREFIX/${entry%%|*}"
    published=$(digest "$ref:$version_tag") || continue
    [ "$published" = "$(digest "$ref:$sha_tag")" ] ||
      die "$ref:$version_tag is already published from another commit: bump W in .lunabee/version"
  done
fi

pushed=()
for entry in "${selected[@]}"; do
  IFS='|' read -r name context dockerfile <<<"$entry"
  ref="$IMAGE_PREFIX/$name"
  say "$name $version_tag: build $platform from $dockerfile"
  build_args=()
  [ "$name" = plane-backend ] && build_args=(--build-arg "APP_VERSION=$version_tag")
  run docker build --platform "$platform" ${build_args[@]+"${build_args[@]}"} \
    --label "org.opencontainers.image.source=$SOURCE_URL" \
    --label "org.opencontainers.image.revision=$revision" \
    --label "org.opencontainers.image.version=$version_tag" \
    -t "$ref:$sha_tag" -t "$ref:$version_tag" -t "$ref:$tag" \
    -f "$dockerfile" "$context"
  push "$ref:$sha_tag"
  push "$ref:$version_tag"
  push "$ref:$tag"
  pushed+=("$ref:$sha_tag" "$ref:$version_tag" "$ref:$tag")
done

say "pushed"
printf '  %s\n' "${pushed[@]}"
