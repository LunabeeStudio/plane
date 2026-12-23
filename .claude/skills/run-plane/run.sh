#!/usr/bin/env bash
# Start or stop an isolated Plane for this checkout. See SKILL.md next to this file.
# Usage: run.sh up [web admin space live] | seed | down
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
cd "$root"

offset="${PLANE_PORT_OFFSET:-10000}"
web=$((3000 + offset)) admin=$((3001 + offset)) space=$((3002 + offset)) live=$((3100 + offset))
api=$((8000 + offset)) redis=$((6379 + offset)) minio=$((9000 + offset))

state="$root/tmp/run-plane"
project="planerun-$(printf '%s' "$root" | cksum | cut -d' ' -f1)"
compose=(docker compose -p "$project" -f docker-compose-local.yml -f "$state/compose.yml")

export VITE_API_BASE_URL="http://localhost:$api"
export VITE_WEB_BASE_URL="http://localhost:$web"
export VITE_ADMIN_BASE_URL="http://localhost:$admin" VITE_ADMIN_BASE_PATH="/god-mode"
export VITE_SPACE_BASE_URL="http://localhost:$space" VITE_SPACE_BASE_PATH="/spaces"
export VITE_LIVE_BASE_URL="http://localhost:$live" VITE_LIVE_BASE_PATH="/live"

write_compose() {
  mkdir -p "$state"
  cat >"$state/compose.yml" <<YML
x-api-env: &api-env
  CORS_ALLOWED_ORIGINS: "http://localhost:$web,http://localhost:$admin,http://localhost:$space,http://localhost:$live"
  WEB_URL: "http://localhost:$api"
  APP_BASE_URL: "http://localhost:$web"
  ADMIN_BASE_URL: "http://localhost:$admin"
  SPACE_BASE_URL: "http://localhost:$space"
  LIVE_BASE_URL: "http://localhost:$live"
  AWS_S3_ENDPOINT_URL: "http://localhost:$minio"
  AWS_ACCESS_KEY_ID: "\${AWS_ACCESS_KEY_ID}"
  AWS_SECRET_ACCESS_KEY: "\${AWS_SECRET_ACCESS_KEY}"
  LIVE_EVENTS_ENABLED: "1"
services:
  plane-redis:
    ports: !override ["127.0.0.1:$redis:6379"]
  plane-minio:
    ports: !override ["127.0.0.1:$minio:9000"]
  plane-db:
    ports: !reset []
  api:
    ports: !override ["127.0.0.1:$api:8000"]
    environment: *api-env
  worker:
    environment: *api-env
  beat-worker:
    environment: *api-env
  migrator:
    environment: *api-env
YML
}

wait_for() { # name url
  for _ in $(seq 1 180); do
    if curl -fsS -o /dev/null --max-time 5 "$2" 2>/dev/null; then
      echo "ready: $1 $2"
      return 0
    fi
    sleep 1
  done
  echo "not ready after 180 tries: $1 $2 (logs: $state/$1.log, or docker compose -p $project logs $1)" >&2
  return 1
}

start_app() { # name dir command...
  local name="$1" dir="$2"
  shift 2
  if [ -f "$state/$name.pid" ] && kill -0 "$(cat "$state/$name.pid")" 2>/dev/null; then return 0; fi
  # Own process group, so down stops the server and its children.
  (cd "$dir" && exec perl -e 'setpgrp(0,0); exec @ARGV or die $!' "$@") >"$state/$name.log" 2>&1 </dev/null &
  echo $! >"$state/$name.pid"
}

up() {
  local apps=("$@") app filters=()
  [ "${#apps[@]}" -gt 0 ] || apps=(web admin live)

  [ -f .env ] || cp .env.example .env
  for app in api web admin space live; do
    [ -f "apps/$app/.env" ] || cp "apps/$app/.env.example" "apps/$app/.env"
  done
  if ! grep -q '^SECRET_KEY=' apps/api/.env; then
    echo "SECRET_KEY=\"$(openssl rand -hex 25)\"" >>apps/api/.env
  fi
  write_compose

  for app in "${apps[@]}"; do filters+=("--filter=$app^..."); done
  [ -d node_modules ] || HUSKY=0 pnpm install --frozen-lockfile
  pnpm turbo run build "${filters[@]}" >"$state/packages.log" 2>&1 &
  local packages=$!
  "${compose[@]}" up -d --build
  wait "$packages" || { echo "package build failed: $state/packages.log" >&2; return 1; }

  for app in "${apps[@]}"; do
    case "$app" in
      web) start_app web apps/web pnpm exec react-router dev --port "$web" --strictPort ;;
      admin) start_app admin apps/admin pnpm exec react-router dev --port "$admin" --strictPort ;;
      space) start_app space apps/space pnpm exec react-router dev --port "$space" --strictPort ;;
      live)
        PORT="$live" API_BASE_URL="http://localhost:$api" WEB_BASE_URL="http://localhost:$web" \
          WEB_URL="http://localhost:$web" LIVE_BASE_URL="http://localhost:$live" LIVE_BASE_PATH="/live" \
          CORS_ALLOWED_ORIGINS="http://localhost:$web" LIVE_EVENTS_ENABLED=1 \
          REDIS_HOST=localhost REDIS_PORT="$redis" REDIS_URL="redis://localhost:$redis/" \
          start_app live apps/live pnpm run dev
        ;;
      *) echo "unknown app: $app" >&2; return 2 ;;
    esac
  done

  wait_for api "http://localhost:$api/api/instances/"
  seed
  for app in "${apps[@]}"; do
    case "$app" in
      web) wait_for web "http://localhost:$web/" ;;
      admin) wait_for admin "http://localhost:$admin/god-mode/" ;;
      space) wait_for space "http://localhost:$space/spaces/" ;;
      live) wait_for live "http://localhost:$live/live/health" ;;
    esac
  done
  cat "$state/account.txt"
}

seed() {
  if [ -f "$state/account.txt" ]; then return 0; fi
  local jar="$state/cookies.txt" base="http://localhost:$api" email="admin@example.com" password token
  password="$(openssl rand -hex 12)"
  rm -f "$jar"
  csrf() { curl -fsS -c "$jar" -b "$jar" "$base/auth/get-csrf-token/" | sed -E 's/.*"csrf_token": ?"([^"]+)".*/\1/'; }
  call() { # method path json
    curl -fsS -o /dev/null -c "$jar" -b "$jar" -X "$1" -H "X-CSRFToken: $(csrf)" \
      -H "Content-Type: application/json" --data "$3" "$base$2"
  }

  token="$(csrf)"
  curl -fsS -o /dev/null -c "$jar" -b "$jar" "$base/api/instances/admins/sign-up/" \
    --form-string "csrfmiddlewaretoken=$token" --form-string "email=$email" --form-string "password=$password" \
    --form-string "first_name=Local" --form-string "last_name=Admin" --form-string "company_name=Local" \
    --form-string "is_telemetry_enabled=false"
  token="$(csrf)"
  curl -fsS -o /dev/null -c "$jar" -b "$jar" "$base/auth/sign-in/" \
    --form-string "csrfmiddlewaretoken=$token" --form-string "email=$email" --form-string "password=$password"

  call POST /api/workspaces/ '{"name":"Local","slug":"local","organization_size":"1-10"}'
  call POST /api/workspaces/local/projects/ '{"name":"Demo","identifier":"DEMO"}'
  call PATCH /api/users/me/profile/ '{"onboarding_step":{"profile_complete":true,"workspace_create":true,"workspace_invite":true,"workspace_join":true}}'
  call PATCH /api/users/me/onboard/ '{"is_onboarded":true}'
  call PATCH /api/users/me/tour-completed/ '{"is_tour_completed":true}'

  cat >"$state/account.txt" <<TXT
web:      http://localhost:$web/local/
admin:    http://localhost:$admin/god-mode/
api:      http://localhost:$api
email:    $email
password: $password
TXT
}

down() {
  local pid_file
  for pid_file in "$state"/*.pid; do
    [ -f "$pid_file" ] || continue
    kill -TERM "-$(cat "$pid_file")" 2>/dev/null || true
  done
  if [ -f "$state/compose.yml" ]; then "${compose[@]}" down -v --remove-orphans --rmi local; fi
  rm -rf "$state"
}

cmd="${1:-}"
[ "$#" -eq 0 ] || shift
case "$cmd" in
  up) up "$@" ;;
  seed) seed ;;
  down) down ;;
  *) echo "usage: run.sh up [web admin space live] | seed | down" >&2; exit 2 ;;
esac
