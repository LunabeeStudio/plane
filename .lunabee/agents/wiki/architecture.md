# Architecture

This repo is Lunabee's fork of `makeplane/plane`. `AGENTS.md` maps features to folders. This page says how the parts
work together.

## Services

| Service | Folder       | Role                                                             |
| ------- | ------------ | ---------------------------------------------------------------- |
| Web     | `apps/web`   | The app. Client-side only (`ssr: false`), served as static files |
| Admin   | `apps/admin` | Instance settings, under `/god-mode`                             |
| Space   | `apps/space` | Public published boards, under `/spaces`                         |
| Live    | `apps/live`  | Document collaboration and [[live-updates]], under `/live`       |
| API     | `apps/api`   | Django. Also runs as `worker`, `beat-worker` and `migrator`      |

The API uses Postgres for data, Redis for cache and pub/sub, RabbitMQ for Celery tasks, and S3-compatible storage for
files.

## Two APIs over the same models

- `/api/` (`plane/app`) serves the web app, with a session cookie.
- `/api/v1/` (`plane/api`) is public, with an `X-API-Key`. `lb-board` uses it.

They have separate views and serializers. A behaviour change often has to be made in both.

## Side effects of a change

The views record work item changes with the Celery task `bgtasks/issue_activities_task.py`. It writes the activity
history and publishes the live event. A few views publish live events directly: metadata such as states and labels,
archives, deletions.

## Fork rules

- New models and endpoints go in the Django app `plane.lunabee`. Its own migration chain means an upstream sync never
  meets a migration conflict with ours.
- Elsewhere, fork code goes in new files, and upstream files get only the wiring. Each edited upstream line can
  conflict at the next sync.
- `plane.lunabee` holds [[work-item-claims]] and the lookup of a work item's GitHub pull request
  (`pull_requests.py`). Its URL pattern must stay the same as in `apps/web/lib/github-pull-request.ts`.

## Related repository

`LunabeeStudio/Lunabee-Plane` (private) holds `lb-board`, the board CLI, and the receiver that moves cards on GitHub
events. Both repos share one board. A change to the claims API here can need a change there.
