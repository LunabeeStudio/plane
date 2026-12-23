/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TIssue } from "@plane/types";
import { issueSyncQueue } from "@/lib/live-events/issue-sync-queue";
import { localEdits } from "@/lib/live-events/local-edits";
import { PROJECT, makeBoard, makeIssues } from "./apply-harness";

vi.mock("@/lib/store-context", () => {
  const rootStore = { projectRoot: { project: { getProjectIdentifierById: () => "P" } } };
  return { store: rootStore, rootStore, StoreContext: {} };
});
const connection = vi.hoisted(() => ({ state: "idle" }));
vi.mock("@/lib/live-events/client", () => ({
  getLiveEventsClient: () => ({ getConnectionStatus: () => ({ state: connection.state }) }),
}));

type TRequest = { data: Partial<TIssue>; resolve: () => void; reject: (error: Error) => void };
let requests: TRequest[];
let board: ReturnType<typeof makeBoard>;
const tick = () => new Promise<void>((resolve) => setTimeout(resolve));
const edit = (data: Partial<TIssue>) => {
  const result = { error: undefined as unknown, done: false };
  void board.store
    .updateIssue("ws", PROJECT, "t1", data)
    .catch((error: unknown) => (result.error = error))
    .finally(() => (result.done = true));
  return result;
};
const state = () => board.issueMap.getIssueById("t1")?.state_id;

beforeEach(async () => {
  connection.state = "connected";
  requests = [];
  board = makeBoard({ issues: makeIssues("t", 3) });
  board.server.service.patchIssue.mockImplementation(
    (_slug, _project, _id, data) => new Promise<void>((resolve, reject) => requests.push({ data, resolve, reject }))
  );
  await board.load();
});

describe("without live updates", () => {
  it.each(["idle", "connecting", "offline"])("%s: every edit sends its own request at once", async (value) => {
    connection.state = value;
    const first = edit({ state_id: "doing" });
    const second = edit({ state_id: "done" });
    expect(requests.map(({ data }) => data)).toEqual([{ state_id: "doing" }, { state_id: "done" }]);
    requests.forEach(({ resolve }) => resolve());
    await tick();
    expect(first.done && second.done).toBe(true);
    expect(board.ids("done")).toEqual(["t1"]);
    expect(localEdits.anyInFlight()).toBe(false);
  });

  it("a failed edit goes back to its own state before", async () => {
    connection.state = "idle";
    const first = edit({ state_id: "doing" });
    const second = edit({ state_id: "done" });
    requests[1].reject(new Error("refused"));
    await tick();
    expect(second.error).toEqual(new Error("refused"));
    expect(first.done).toBe(false);
    expect(state()).toBe("doing");
    expect(board.ids("doing")).toEqual(["t1"]);
    expect(board.counts()).toMatchObject({ todo: 2, doing: 1, done: 0, "All Issues": 3 });
    requests[0].resolve();
    await tick();
    expect(localEdits.anyInFlight()).toBe(false);
  });
});

describe("with live updates", () => {
  it.each(["connected", "reconnecting"])("%s: one request at a time, later edits merged", async (value) => {
    connection.state = value;
    const edits = [edit({ state_id: "doing" }), edit({ priority: "low" }), edit({ state_id: "done" })];
    expect(requests.map(({ data }) => data)).toEqual([{ state_id: "doing" }]);
    requests[0].resolve();
    await tick();
    expect(requests[1].data).toEqual({ state_id: "done", priority: "low" });
    expect(edits.map(({ done }) => done)).toEqual([true, false, false]);
    requests[1].resolve();
    await tick();
    expect(edits.every(({ done, error }) => done && !error)).toBe(true);
    expect(localEdits.anyInFlight()).toBe(false);
  });

  it("a failure goes back to the confirmed state once, and fails the edits that waited", async () => {
    const edits = [edit({ state_id: "doing" }), edit({ state_id: "done" })];
    requests[0].reject(new Error("refused"));
    await tick();
    expect(requests).toHaveLength(1);
    expect(edits.map(({ error }) => error)).toEqual([new Error("refused"), new Error("refused")]);
    expect(board.ids("todo")).toEqual(["t1", "t2", "t3"]);
    expect(board.counts()).toMatchObject({ todo: 3, doing: 0, done: 0, "All Issues": 3 });
    expect(localEdits.anyInFlight()).toBe(false);
  });

  it("a failure does not touch the other fields that waited: they are sent", async () => {
    const edits = [
      edit({ target_date: "not a date" }),
      edit({ priority: "high" }),
      edit({ target_date: "2026-01-02", state_id: "done" }),
    ];
    requests[0].reject(new Error("refused"));
    await tick();
    expect(requests[1].data).toEqual({ priority: "high", state_id: "done" });
    expect(board.issueMap.getIssueById("t1")).toMatchObject({ priority: "high", state_id: "done" });
    expect(board.issueMap.getIssueById("t1")?.target_date).toBeUndefined();
    // the last one is partly sent, so it is still in flight
    expect(edits.map(({ done }) => done)).toEqual([true, false, false]);
    requests[1].resolve();
    await tick();
    expect(edits.map(({ error }) => error)).toEqual([new Error("refused"), undefined, new Error("refused")]);
    expect(board.ids("done")).toEqual(["t1"]);
    expect(localEdits.anyInFlight()).toBe(false);
  });

  it("never merges a payload that skips the activity with one that does not", async () => {
    const skipped = { description_html: "<p>migrated</p>", skip_activity: "true" } as Partial<TIssue>;
    const edits = [edit({ name: "new" }), edit({ priority: "low" }), edit(skipped), edit({ priority: "high" })];
    requests[0].resolve();
    for (let sent = 1; sent < 4; sent++) {
      await tick();
      requests[sent].resolve();
    }
    await tick();
    expect(requests.map(({ data }) => data)).toEqual([
      { name: "new" },
      { priority: "low" },
      skipped,
      { priority: "high" },
    ]);
    expect(edits.every(({ done, error }) => done && !error)).toBe(true);
  });

  it("a failure of one payload also drops its fields from every later one", async () => {
    const skipped = { priority: "high", description_html: "<p>x</p>", skip_activity: "true" } as Partial<TIssue>;
    const edits = [edit({ priority: "low" }), edit(skipped), edit({ priority: "urgent" })];
    requests[0].reject(new Error("400"));
    await tick();
    expect(requests.map(({ data }) => data)).toEqual([
      { priority: "low" },
      { description_html: "<p>x</p>", skip_activity: "true" },
    ]);
    requests[1].resolve();
    await tick();
    expect(edits.every(({ done, error }) => done && !!error)).toBe(true);
    expect(board.issueMap.getIssueById("t1")?.priority).toBe("none");
  });

  it("a failure of a payload that skips the activity does not take the user's edit with it", async () => {
    const before = board.issueMap.getIssueById("t1")!.priority;
    const automatic = edit({
      description_html: "<p>ids</p>",
      priority: "low",
      skip_activity: "true",
    } as Partial<TIssue>);
    const typed = edit({ description_html: "<p>typed</p>" });
    requests[0].reject(new Error("502"));
    await tick();
    expect(automatic.error).toBeTruthy();
    expect(requests[1].data).toEqual({ description_html: "<p>typed</p>" });
    expect(board.issueMap.getIssueById("t1")).toMatchObject({ description_html: "<p>typed</p>", priority: before });
    requests[1].resolve();
    await tick();
    expect(typed).toEqual({ error: undefined, done: true });
  });

  it("a failure after a success keeps the success", async () => {
    edit({ state_id: "doing" });
    edit({ state_id: "done" });
    requests[0].resolve();
    await tick();
    requests[1].reject(new Error("refused"));
    await tick();
    expect(state()).toBe("doing");
  });
});

describe("the connection state changes during an edit", () => {
  it("queue to direct: the next edits stay in the queue until it is empty", async () => {
    edit({ state_id: "doing" });
    connection.state = "offline";
    edit({ state_id: "done" });
    expect(requests).toHaveLength(1);
    requests[0].resolve();
    await tick();
    requests[1].resolve();
    await tick();
    expect(issueSyncQueue.shouldQueue("t1")).toBe(false);
  });

  it("direct to queue: the next edits stay direct until the requests have settled", async () => {
    connection.state = "connecting";
    edit({ state_id: "doing" });
    connection.state = "connected";
    edit({ state_id: "done" });
    expect(requests).toHaveLength(2);
    requests[0].resolve();
    await tick();
    expect(issueSyncQueue.shouldQueue("t1")).toBe(false);
    expect(issueSyncQueue.shouldQueue("t2")).toBe(true);
    requests[1].reject(new Error("refused"));
    await tick();
    expect(issueSyncQueue.shouldQueue("t1")).toBe(true);
    expect(state()).toBe("doing");
  });
});
