---
name: run-plane
description: Start this Plane fork locally (API, database, web, admin, live server) with a seeded account, on its own ports. Use to run the app, test a change in the browser, call the API, or take screenshots.
---

# Run Plane locally

`run.sh`, next to this file, does all the steps. Run it from the checkout you want to test.

## Setup

You need Docker running, pnpm, and Node from `.node-version`. A fresh checkout needs nothing else: the script copies
each missing `.env` from its `.env.example`, installs the packages and builds them. It never changes an existing
`.env`, except to add a missing `SECRET_KEY` to `apps/api/.env`.

## Launch

```bash
.claude/skills/run-plane/run.sh up              # web, admin, live, and the API stack
.claude/skills/run-plane/run.sh up web          # only the apps you name: web admin space live
```

The command returns once every app answers, after a `ready:` line for each. It then prints the URLs and the account.
The apps keep running in the background and reload when you edit `apps/`. After a change in `packages/`, run
`pnpm turbo run build --filter=<package>`. After a new migration, run `down`, then `up`.

## Own instance

Each checkout gets its own Docker project, database and volumes, so it never touches another stack's data. The default
ports are Plane's usual ones plus 10000:

| Service | URL                              |
| ------- | -------------------------------- |
| Web     | http://localhost:13000           |
| Admin   | http://localhost:13001/god-mode/ |
| Space   | http://localhost:13002/spaces/   |
| Live    | http://localhost:13100/live      |
| API     | http://localhost:18000           |

To run a second checkout at the same time, give it another offset, the same one for `up` and `down`:

```bash
PLANE_PORT_OFFSET=20000 .claude/skills/run-plane/run.sh up
```

## Reach

- The script creates an admin account, a workspace `local` and a project `DEMO`, and skips the onboarding. The
  account is in `tmp/run-plane/account.txt`. Its password is random and works only on this database.
- Sign in on the web app with the email, then the password. You land on http://localhost:13000/local/.
- Live updates are on (`LIVE_EVENTS_ENABLED=1`), unlike in the `.env.example` files.
- For API calls, `tmp/run-plane/cookies.txt` holds a signed-in session: `curl -b tmp/run-plane/cookies.txt …`.

## Teardown

```bash
.claude/skills/run-plane/run.sh down
```

This stops the apps, and deletes the containers, the database and `tmp/run-plane/`. It touches nothing the script did
not start.

## Gotchas

- App logs are in `tmp/run-plane/<app>.log`. For the API, use `docker compose ls` to find the `planerun-…` project, then
  `docker compose -p <project> logs api`.
- colima's default memory (2 GB) is too small. One stack uses about 1 GB on top of the image build.
