# Live updates

When someone changes a work item, the other open browsers show it without a reload. The feature is off unless
`LIVE_EVENTS_ENABLED=1` on both the API and the live server.

## Path of a change

1. The API publishes ids to the Redis channel `plane:live-events:<project_id>` (`apps/api/plane/utils/live_events.py`).
2. The hub in the live server receives them (`apps/live/src/events/hub.ts`), groups them, and sends a frame to the
   sockets subscribed to that project.
3. The web client receives the frame (`apps/web/lib/live-events/client.ts`).
4. `apply.ts` fetches the work items again through the normal API and updates the MobX stores.

## Why ids only

An event never holds content. The browser reads the data through the API, which applies the usual permissions. A bug in
the hub can then reveal that something changed, not what it says.

## Rules that keep it safe

- Publishing never raises and uses a 1 s Redis timeout. A Redis failure must not break a save.
- The hub checks access with the user's own session cookie, and checks it again regularly. Guests get no events.
- When too much changes at once, the event says "refetch everything" (`"*"`, or a full refresh frame) instead of a
  long list.
- `settle` asks for a second refetch after a short delay. Deletes use it, because a read can race the write.
- The user's own edits in progress win over a live read that started before them.

## When you change it

- The frame contract is at the top of `client.ts`. It must match `hub.ts`.
- A new event kind goes in three places: the publisher, `EVENT_KINDS` in `hub.ts`, and `TLiveKind` in `client.ts`.
- A new view that changes work items must publish, in both `plane/app` and `plane/api`.

Tests: `test_live_events*.py` in `apps/api/plane/tests`, `apps/live/tests/events`, `apps/web/tests/live-events`.

See [[architecture]] for the services.
