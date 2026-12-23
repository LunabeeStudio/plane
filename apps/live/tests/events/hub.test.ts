/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createHub,
  FakeSocket,
  GUEST,
  httpError,
  issueId,
  MEMBER,
  ORIGIN,
  PROJECT_A,
  PROJECT_B,
  settle,
} from "./helpers";

vi.mock("@/env", () => ({ env: {} }));

const COALESCE_MS = 250;
const SETTLE_MS = 2000;
const REVALIDATE_MS = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function subscribed(overrides: Parameters<typeof createHub>[0] = {}) {
  const context = createHub(overrides);
  await context.hub.start();
  const ws = context.connect();
  ws.subscribe(PROJECT_A);
  await settle();
  expect(ws.ofType("subscribed")).toEqual([{ type: "subscribed", project_ids: [PROJECT_A], denied: [] }]);
  return { ...context, ws };
}

describe("EventsHub access control", () => {
  it("grants members and denies guests and non-members", async () => {
    const { hub, auth, subscriber, connect } = createHub();
    const stranger = "44444444-4444-4444-8444-444444444444";
    auth.projectRoles.mockResolvedValue({ [PROJECT_A]: MEMBER, [PROJECT_B]: GUEST });
    await hub.start();
    const ws = connect();
    ws.subscribe(PROJECT_A, PROJECT_B, stranger);
    await settle();
    expect(ws.ofType("subscribed")).toEqual([
      { type: "subscribed", project_ids: [PROJECT_A], denied: [PROJECT_B, stranger] },
    ]);

    for (const id of [PROJECT_A, PROJECT_B, stranger]) subscriber.publish({ project_id: id, issue_ids: [issueId(1)] });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(ws.ofType("events").map((frame) => frame.project_id)).toEqual([PROJECT_A]);
  });

  it("denies every project of a workspace the user cannot access", async () => {
    const { hub, auth, connect } = createHub();
    auth.projectRoles.mockRejectedValue(httpError(403));
    await hub.start();
    const ws = connect();
    ws.subscribe(PROJECT_A);
    await settle();
    expect(ws.ofType("subscribed")).toEqual([{ type: "subscribed", project_ids: [], denied: [PROJECT_A] }]);
    expect(ws.closeCode).toBeUndefined();
  });

  it("revokes a project and stops its events once the membership is gone", async () => {
    const { ws, auth, subscriber } = await subscribed();
    auth.projectRoles.mockResolvedValue({ [PROJECT_B]: MEMBER });
    await vi.advanceTimersByTimeAsync(REVALIDATE_MS);
    expect(ws.ofType("revoked")).toEqual([{ type: "revoked", project_ids: [PROJECT_A] }]);

    subscriber.publish({ project_id: PROJECT_A, issue_ids: [issueId(1)] });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(ws.ofType("events")).toEqual([]);
  });

  it("closes 4401 when the session dies", async () => {
    const { ws, auth } = await subscribed();
    auth.currentUser.mockRejectedValue(httpError(401));
    await vi.advanceTimersByTimeAsync(REVALIDATE_MS);
    expect(ws.closeCode).toBe(4401);
  });

  it("closes 1013 when access cannot be rechecked for too long", async () => {
    const { ws, auth } = await subscribed({ revalidateMaxFailures: 2 });
    auth.currentUser.mockRejectedValue(httpError(502));
    await vi.advanceTimersByTimeAsync(REVALIDATE_MS / 2);
    expect(ws.closeCode).toBeUndefined();
    await vi.advanceTimersByTimeAsync(REVALIDATE_MS);
    expect(ws.closeCode).toBe(1013);
  });

  it("rejects a connection without a session cookie", async () => {
    const { hub, auth, connect } = createHub();
    await hub.start();
    expect(connect({ cookie: undefined }).closeCode).toBe(4401);
    expect(connect({ cookie: "csrftoken=x" }).closeCode).toBe(4401);
    expect(auth.currentUser).not.toHaveBeenCalled();
  });

  it("closes 4401 for an invalid session, and 1013 when the API is down", async () => {
    const { hub, auth, connect } = createHub();
    await hub.start();
    auth.currentUser.mockRejectedValueOnce(httpError(401));
    const invalid = connect();
    await settle();
    expect(invalid.closeCode).toBe(4401);

    auth.currentUser.mockRejectedValueOnce(httpError());
    const outage = connect({ cookie: "session-id=bob" });
    await settle();
    expect(outage.closeCode).toBe(1013);
  });

  it.each([
    ["another site", "https://evil.example.com"],
    ["another scheme", ORIGIN.replace("https", "http")],
    ["null", "null"],
    ["missing", undefined],
  ])("closes 4403 for a wrong origin: %s", async (_name, origin) => {
    const { hub, auth, connect } = createHub();
    await hub.start();
    expect(connect({ origin }).closeCode).toBe(4403);
    expect(auth.currentUser).not.toHaveBeenCalled();
  });

  it("does not deny a new project from a roles lookup that was already in flight", async () => {
    const { hub, auth, connect } = createHub();
    await hub.start();
    let answerOld: (roles: Record<string, number>) => void = () => {};
    auth.projectRoles.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    const first = connect();
    first.subscribe(PROJECT_A);
    await settle();

    // the project is created after that lookup was sent, then opened in a second tab
    const second = connect();
    second.subscribe(PROJECT_B);
    await settle();
    answerOld({ [PROJECT_A]: MEMBER });
    await settle();
    expect(first.ofType("subscribed")).toEqual([{ type: "subscribed", project_ids: [PROJECT_A], denied: [] }]);
    expect(second.ofType("subscribed")).toEqual([{ type: "subscribed", project_ids: [PROJECT_B], denied: [] }]);
    expect(auth.projectRoles).toHaveBeenCalledTimes(2);
  });

  it("warns about a refused origin once a minute, without trusting its content", async () => {
    const { hub, log, connect } = createHub();
    await hub.start();
    const warnings = () => log.warn.mock.calls.map(([text]) => text).filter((text) => text.includes("refused origin"));
    connect({ origin: "https://evil.example.com\nforged line" });
    connect({ origin: "https://evil.example.com" });
    expect(warnings()).toHaveLength(1);
    const [message] = warnings();
    expect(message).toContain(ORIGIN);
    expect(message).toContain("WEB_URL");
    expect(message).not.toContain("\n");
    await vi.advanceTimersByTimeAsync(60_000);
    connect({ origin: "https://evil.example.com" });
    expect(warnings()).toHaveLength(2);
  });

  it("closes 4404 when live events are disabled", async () => {
    const { hub, subscriber, connect } = createHub({ enabled: false });
    await hub.start();
    expect(connect().closeCode).toBe(4404);
    expect(subscriber.psubscribe).not.toHaveBeenCalled();
  });

  it("looks roles up again before denying a project from the cache", async () => {
    const { ws, auth, connect } = await subscribed();
    const created = "55555555-5555-4555-8555-555555555555";
    connect().subscribe(PROJECT_A);
    await settle();
    expect(auth.projectRoles).toHaveBeenCalledTimes(1);

    auth.projectRoles.mockResolvedValue({ [PROJECT_A]: MEMBER, [created]: MEMBER });
    ws.subscribe(created);
    await settle();
    expect(ws.ofType("subscribed").at(-1)).toEqual({ type: "subscribed", project_ids: [created], denied: [] });
  });
});

describe("EventsHub fan-out", () => {
  it("sends events only to the subscribers of the project", async () => {
    const { ws, subscriber, connect } = await subscribed();
    const other = connect({ cookie: "session-id=bob" });
    other.subscribe(PROJECT_B);
    await settle();
    subscriber.publish({ project_id: PROJECT_A, issue_ids: [issueId(1)] });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(ws.ofType("events")).toHaveLength(1);
    expect(other.ofType("events")).toEqual([]);

    ws.say({ type: "unsubscribe", project_ids: [PROJECT_A] });
    await settle();
    subscriber.publish({ project_id: PROJECT_A, issue_ids: [issueId(1)] });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(ws.ofType("events")).toHaveLength(1);
  });

  it("drops invalid messages and a project id that does not match the channel", async () => {
    const { hub, ws, subscriber } = await subscribed();
    const valid = { project_id: PROJECT_A, issue_ids: [issueId(1)] };
    subscriber.publish(valid, PROJECT_B);
    subscriber.publish({ ...valid, project_id: PROJECT_B }, PROJECT_A);
    subscriber.publishRaw("{not json", PROJECT_A);
    subscriber.publish({ ...valid, v: 2 });
    subscriber.publish({ ...valid, kind: "password" });
    subscriber.publish({ ...valid, issue_ids: ["not-a-uuid"] });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(ws.ofType("events")).toEqual([]);
    expect(hub.stats().invalid.redisDropped).toBe(6);
  });

  it("merges the events of a window per work item", async () => {
    const { ws, subscriber } = await subscribed();
    const [alice, bob] = [issueId(98), issueId(99)];
    subscriber.publish({ project_id: PROJECT_A, issue_ids: [issueId(1)], actor_id: alice });
    subscriber.publish({
      project_id: PROJECT_A,
      issue_ids: [issueId(1)],
      actor_id: bob,
      kind: "comment",
      verb: "created",
    });
    subscriber.publish({ project_id: PROJECT_A, issue_ids: [issueId(2)] });
    await vi.advanceTimersByTimeAsync(COALESCE_MS - 1);
    expect(ws.ofType("events")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.ofType("events")).toEqual([
      {
        type: "events",
        project_id: PROJECT_A,
        items: [
          { issue_id: issueId(1), kinds: ["issue", "comment"], verbs: ["updated", "created"], actor_ids: [alice, bob] },
          { issue_id: issueId(2), kinds: ["issue"], verbs: ["updated"], actor_ids: [] },
        ],
      },
    ]);
  });

  it.each([
    ["a project-wide event", {}, ["*"]],
    ["more items than a frame holds", { maxItemsPerFrame: 2 }, [[issueId(1), issueId(2)], [issueId(3)]]],
    ["a burst far over the rate limit", { projectRatePerSec: 1 }, Array.from({ length: 11 }, () => [issueId(1)])],
  ])("sends one full refresh for %s", async (_name, overrides, published) => {
    const { ws, subscriber } = await subscribed(overrides);
    for (const issue_ids of published) subscriber.publish({ project_id: PROJECT_A, issue_ids });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(ws.ofType("events")).toEqual([{ type: "events", project_id: PROJECT_A, items: [], full_refresh: true }]);
  });

  it("sends a settle event a second time, once", async () => {
    const { ws, subscriber } = await subscribed();
    subscriber.publish({ project_id: PROJECT_A, issue_ids: [issueId(1)], settle: true });
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    expect(ws.ofType("events")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(ws.ofType("events")).toHaveLength(2);
    expect(ws.ofType("events")[1]).toEqual(ws.ofType("events")[0]);
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 3);
    expect(ws.ofType("events")).toHaveLength(2);
  });
});

describe("EventsHub Redis connection", () => {
  it("broadcasts a resync on reconnect, not on the first connection", async () => {
    const { ws, subscriber } = await subscribed();
    subscriber.emit("ready");
    expect(ws.ofType("resync")).toEqual([]);
    subscriber.emit("ready");
    expect(ws.ofType("resync")).toHaveLength(1);
  });

  it("subscribes again when the first attempt failed", async () => {
    const { hub, subscriber, connect } = createHub();
    subscriber.psubscribe.mockRejectedValueOnce(new Error("Redis went away"));
    await expect(hub.start()).rejects.toThrow("Redis went away");
    const ws = connect();
    await settle();
    subscriber.emit("ready");
    await settle();
    expect(subscriber.psubscribe).toHaveBeenCalledTimes(2);
    expect(ws.ofType("resync")).toHaveLength(1);
    subscriber.emit("ready");
    expect(subscriber.psubscribe).toHaveBeenCalledTimes(2);
    expect(ws.ofType("resync")).toHaveLength(2);
  });
});

describe("EventsHub limits", () => {
  it("closes 4429 over the message rate", async () => {
    const { ws } = await subscribed({ maxInboundPerSec: 3 });
    ws.say({ type: "pong" });
    ws.say({ type: "pong" });
    expect(ws.closeCode).toBeUndefined();
    ws.say({ type: "pong" });
    expect(ws.closeCode).toBe(4429);
  });

  it("closes 4413 for a message over the size limit and 4400 for an invalid one", async () => {
    const { ws, connect } = await subscribed();
    ws.say(" ".repeat(4097));
    expect(ws.closeCode).toBe(4413);
    const invalid = connect();
    invalid.say({ type: "publish" });
    expect(invalid.closeCode).toBe(4400);
  });

  it("closes 4429 over the sockets of one user, and frees the slot on close", async () => {
    const { ws, connect } = await subscribed({ maxSocketsPerUser: 1 });
    const second = connect();
    const bob = connect({ cookie: "session-id=bob" });
    await settle();
    expect(second.closeCode).toBe(4429);
    expect(bob.closeCode).toBeUndefined();
    ws.close(1000);
    const third = connect();
    await settle();
    expect(third.closeCode).toBeUndefined();
  });
});

describe("EventsHub.stop", () => {
  it("closes open sockets with 1001 and refuses the ones that arrive later", async () => {
    const { hub, ws, subscriber, connect } = await subscribed();
    const stopping = hub.stop();
    const late = connect();
    await stopping;
    expect(ws.closeCode).toBe(1001);
    expect(late.closeCode).toBe(1013);
    expect(subscriber.quit).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("destroys a socket whose peer never answers the close", async () => {
    const { hub, connect } = createHub();
    await hub.start();
    const silent = new FakeSocket();
    silent.answersClose = false;
    connect({}, silent);
    await hub.stop();
    expect(silent.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(silent.terminated).toBe(true);
  });

  it("does not wait for a start or a Redis that never answers", async () => {
    const { hub, subscriber, connect } = createHub();
    subscriber.psubscribe.mockReturnValue(new Promise(() => {}));
    subscriber.quit.mockReturnValue(new Promise(() => {}));
    void hub.start();
    const ws = connect();
    let stopped = false;
    void hub.stop().then(() => (stopped = true));
    expect(ws.closeCode).toBe(1001);
    await vi.advanceTimersByTimeAsync(2000);
    expect(stopped).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
