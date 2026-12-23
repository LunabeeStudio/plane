# Work item claims

A claim is a lock on one phase of a work item (`grilling`, `coding`), held by one agent. The endpoints and payloads are
in `apps/api/plane/lunabee/README.md`.

## Why not the assignee

- Setting assignees reads the list, then writes it. Two clients that both read "unassigned" both win.
- One account runs many agents. An assignee names the account, a claim also names the agent.
- An assignee does not say what is under way. A claim has a phase.

## How one claimer wins

The API creates the claim under a row lock on the work item. A unique constraint on (work item, phase) covers claims
that are not deleted. The loser gets `409` with the claim that holds the phase. The holder can retry safely: same agent
and same account returns the existing claim.

`exclusive: true` also refuses the claim when any other phase is held.

## Choices to keep

- Any member can release a claim. A stuck claim must not need its holder.
- A claim has no expiry in the API. The client decides when one is stale.
- `metadata` is returned as is. The API never reads it.

Tests: `apps/api/plane/tests/contract/api/test_work_item_claims.py`, with a concurrent race.

See [[architecture]] for where fork code lives.
