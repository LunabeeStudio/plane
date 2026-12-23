# Glossary

One word per thing, same word everywhere: UI, code, tasks, PRs, wiki. For whole team — agents read it too.

## Rules

- **One thing, one term.** Thing listed → use its term. Never a word from its `Never` column.
- **Code** = its name in source. New type, file or variable for it → that name. Existing code named otherwise → not renamed unasked.
- **Means** = one line, ≤ 12 words. More → link a wiki page.
- **New thing** → add a row. Agents propose rows, write them only on a yes.
- Short list: what users see or team argues about. Not a dictionary.

## Concepts

Product objects and notions users see: entities, states, roles, plans.

| Term        | Never            | Code                                         | Means                                       |
| ----------- | ---------------- | -------------------------------------------- | ------------------------------------------- |
| Work item   | Issue, ticket    | `Issue` (Python), `TIssue` (web)             | a task on a project's board                 |
| Epic        |                  | `IssueType.is_epic`                          | large work item that groups others          |
| Cycle       | Sprint           | `Cycle`                                      | time-boxed set of work items                |
| Module      | Milestone        | `Module`                                     | set of work items for one goal or release   |
| Intake      | Inbox            | `Intake`, `IntakeIssue` (API), `inbox` (web) | proposed work items waiting for triage      |
| State       | Column, status   | `State`                                      | step of a work item, one board column       |
| Claim       | Lock, assignment | `WorkItemClaim`                              | an agent's lock on one phase of a work item |
| Live update | Realtime sync    | `live_events`, `live-events`                 | others' changes shown without a reload      |
| Space       | Public board     | `apps/space`                                 | published boards, open without an account   |

## Screens

One precise screen, by team's name for it. Test steps and bug reports name screens from here.

| Name | Never | Code | Means |
| ---- | ----- | ---- | ----- |
