# Lunabee additions

Lunabee fork features, in their own Django app (`plane.lunabee`, label `lunabee`). Their migrations live in its own
chain, so an upstream migration in `db` never collides with ours on a sync. Add fork features here, not in `db` or
`api`, and keep the edits to upstream files down to wiring (`INSTALLED_APPS`, `plane/api/urls/__init__.py`).

## Work item claims

A lock on one phase of a work item, for agents and tools that pick work from the board (`lb-board`). It replaces the
git refs `refs/lb-claims/<key>/<phase>` that `lb-board` kept on GitHub.

Assignees are not a lock, so claims exist beside them:

- Setting assignees is read-modify-write. Two clients that both read "unassigned" both assign themselves and both win.
- One account runs many agents (several working copies, CI, the board's hooks). An assignee names the account, a
  claim names the agent too.
- A claim has a phase (e.g. `grilling`, `coding`). An assignee says who owns the work item, not what is under way.

A claim is taken under a row lock on its work item and is unique per (work item, phase), so exactly one claimer wins.
`created_by` is the account that took it.

All under `/api/v1/workspaces/<slug>/projects/<project_id>/`, with the usual `X-API-Key`:

| Method and path                          | Who                                                                      | Result                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET work-item-claims/`                  | project members (a restricted guest sees claims on their own work items) | every live claim of the project, paginated like other v1 lists                                                                                    |
| `GET work-items/<id>/claims/`            | project members                                                          | the work item's claims, a plain list                                                                                                              |
| `POST work-items/<id>/claims/`           | members and admins                                                       | `201` the new claim; `200` the same claim when its holder (same `agent`, same account) retries; `409` `{"error", "claim"}` with the holding claim |
| `DELETE work-items/<id>/claims/<phase>/` | members and admins                                                       | `204`; `404` when that phase is not claimed. Anyone may release: a stuck claim must not need its holder                                           |

`POST` body: `phase` (`^[a-z0-9][a-z0-9_-]{0,63}$`), `agent` (up to 255 characters, e.g. `<host>:<working copy>`),
`metadata` (an object, stored and returned as is), `exclusive` (default `false`: when `true`, a claim on any other
phase of the work item also refuses it, with `409`).

A claim object: `id`, `work_item`, `sequence_id`, `phase`, `agent`, `metadata`, `created_by`, `created_at`.

Tests: `plane/tests/contract/api/test_work_item_claims.py`, a concurrent race included.
