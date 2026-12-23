/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/** Lists with more pages, and requests without an answer, while live updates are in use. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ME, PROJECT, makeBoard, makeIssue, makeIssues, nonEmpty } from "./apply-harness";

vi.mock("@/lib/store-context", () => {
  const rootStore = { projectRoot: { project: { getProjectIdentifierById: () => "P" } } };
  return { store: rootStore, rootStore, StoreContext: {} };
});
const connection = vi.hoisted(() => ({ state: "connected" }));
vi.mock("@/lib/live-events/client", () => ({
  getLiveEventsClient: () => ({ getConnectionStatus: () => ({ state: connection.state }) }),
}));

const SETTLED_MS = 20_000;
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const never = () => new Promise<never>(() => {});

type TBoard = ReturnType<typeof makeBoard>;
let boards: TBoard[] = [];
const board = async (options: Parameters<typeof makeBoard>[0]) => {
  const created = makeBoard(options);
  boards.push(created);
  await created.load(30);
  created.server.listCalls.length = 0;
  return created;
};
const next = (b: TBoard) => b.store.fetchNextIssues("ws", PROJECT, "todo");
const scrollToEnd = async (b: TBoard) => {
  for (let page = 0; page < 5; page++) {
    const hasNext = b.store.getPaginationData("todo", undefined)?.nextPageResults;
    if (hasNext ?? b.ids("todo").length < b.counts().todo) await next(b);
    await wait(SETTLED_MS);
  }
};
const onServer = (b: TBoard) =>
  b.server
    .visible()
    .filter((issue) => issue.state_id === "todo")
    .map(({ id }) => id);
const expectSame = (b: TBoard) => {
  expect(b.ids("todo")).toEqual(onServer(b));
  expect(nonEmpty(b.counts())).toEqual(nonEmpty(b.serverCounts()));
};

let clock = Date.UTC(2026, 0, 1);
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime((clock += 24 * 60 * 60_000));
  vi.spyOn(console, "error").mockImplementation(() => {});
  connection.state = "connected";
});
afterEach(() => {
  boards.forEach(({ applier }) => applier.dispose());
  boards = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a card that moves below the loaded rows", () => {
  it("moved by a colleague: leaves them, stays counted, and its page brings it back", async () => {
    const b = await board({ issues: makeIssues("t", 70) });
    b.server.set("t5", { sort_order: 50.5 });
    b.emit("t5");
    await wait(SETTLED_MS);
    expect(b.ids("todo")).toHaveLength(29);
    expect(b.ids("todo")).not.toContain("t5");
    expect(b.counts().todo).toBe(70);
    expect(b.server.listCalls).toHaveLength(0);
    await scrollToEnd(b);
    expectSame(b);
  });

  it("the same when an open peek has stored its new order already", async () => {
    const b = await board({ issues: makeIssues("t", 70) });
    b.server.set("t30", { sort_order: 50.5 });
    b.issueMap.updateIssue("t30", { sort_order: 50.5 });
    b.emit("t30");
    await wait(SETTLED_MS);
    await scrollToEnd(b);
    expectSame(b);
  });

  it("moved by the user: stays on screen without a refetch, and nothing is skipped", async () => {
    const b = await board({ issues: makeIssues("t", 70) });
    for (const id of ["t5", "t6", "t7"]) {
      await b.store.updateIssue("ws", PROJECT, id, { sort_order: 50 + Number(id.slice(1)) / 100 });
      b.emit(id, { actor_ids: [ME] });
      await wait(SETTLED_MS);
    }
    expect(b.ids("todo").slice(-3)).toEqual(["t5", "t6", "t7"]);
    expect(b.server.listCalls).toHaveLength(0);
    await scrollToEnd(b);
    expectSame(b);
  });

  it("without live updates, an own move asks for the same page and refetches nothing, as before", async () => {
    connection.state = "idle";
    const b = await board({ issues: makeIssues("t", 70) });
    await b.store.updateIssue("ws", PROJECT, "t5", { sort_order: 50.5 });
    await wait(SETTLED_MS);
    await next(b);
    await wait(SETTLED_MS);
    expect(b.server.listCalls).toEqual([expect.objectContaining({ page: 1, per_page: 30 })]);
    expect(b.ids("todo")).toHaveLength(59);
  });
});

describe("a change around a next page", () => {
  it("a card deleted just before the page is requested", async () => {
    const b = await board({ issues: makeIssues("t", 70) });
    b.server.issues.delete("t5");
    b.emit("t5", { verbs: ["deleted"] });
    await wait(100);
    await next(b);
    await wait(SETTLED_MS);
    await scrollToEnd(b);
    expectSame(b);
  });

  it("a listed card deleted while the page that holds it is read again", async () => {
    const b = await board({ issues: makeIssues("t", 100) });
    await next(b);
    b.server.issues.delete("t3");
    b.emit("t3", { verbs: ["deleted"] });
    await wait(SETTLED_MS);
    b.server.hold();
    const page = next(b);
    await wait(10);
    b.server.issues.delete("t40");
    b.emit("t40", { verbs: ["deleted"] });
    await wait(500);
    b.server.release();
    await page;
    await wait(SETTLED_MS);
    expect(b.ids("todo")).not.toContain("t40");
    await scrollToEnd(b);
    expectSame(b);
  });

  it("does not ask for the same page in a loop when the loaded rows have a gap", async () => {
    const b = await board({ issues: makeIssues("t", 75) });
    // a loaded card moves down and another is deleted; the user scrolls before the events are applied
    b.server.set("t7", { sort_order: 45.5 });
    b.server.issues.delete("t13");
    b.emit("t7");
    b.emit("t13", { verbs: ["deleted"] });
    // like the visible loader: asks for the next page as soon as it may
    for (let ms = 0; ms < SETTLED_MS; ms += 50) {
      const hasNext = b.store.getPaginationData("todo", undefined)?.nextPageResults;
      const isLoading = b.store.getIssueLoader("todo") === "pagination";
      if (!isLoading && (hasNext ?? b.ids("todo").length < b.counts().todo)) void next(b);
      await wait(50);
    }
    expect(b.server.listCalls.length).toBeLessThan(8);
    expectSame(b);
  });

  it("a page alone causes no refetch", async () => {
    const b = await board({ issues: makeIssues("t", 70) });
    await scrollToEnd(b);
    expect(b.server.listCalls).toHaveLength(2);
    expectSame(b);
  });
});

describe("a board that hides sub work items", () => {
  const display = { sub_issue: false };
  it("a card that the user gives a parent leaves it once saved", async () => {
    const b = await board({ issues: makeIssues("t", 3), display });
    await b.store.updateIssue("ws", PROJECT, "t2", { parent_id: "t1" });
    b.emit("t2", { actor_ids: [ME] });
    await wait(SETTLED_MS);
    expectSame(b);
  });

  it("a card that is not loaded is not counted any more once the user gives it a parent", async () => {
    const b = await board({ issues: makeIssues("t", 40), display });
    // known from elsewhere, like an open peek
    b.issueMap.addIssue([makeIssue("t35")]);
    await b.store.updateIssue("ws", PROJECT, "t35", { parent_id: "t1" });
    b.emit("t35", { actor_ids: [ME] });
    await wait(SETTLED_MS);
    expect(b.counts()).toMatchObject({ todo: 39, "All Issues": 39 });
  });

  it("a sub work item added by the user does not change the counts", async () => {
    const b = await board({ issues: makeIssues("t", 3), display });
    await b.store.quickAddIssue("ws", PROJECT, makeIssue("temp", { parent_id: "t1" }));
    await wait(SETTLED_MS);
    expectSame(b);
  });
});

describe("a request without an answer", () => {
  // long enough for the limit, and for a refresh after it
  const LIMIT_MS = 90_000;

  it("an edit: the board follows again, also when the server takes the edit late", async () => {
    const b = await board({ issues: makeIssues("t", 3) });
    let answer = () => {};
    b.server.service.patchIssue.mockImplementationOnce(
      (_slug, _project, id, data) =>
        new Promise<void>((resolve) => {
          answer = () => {
            b.server.set(id, data);
            resolve();
          };
        })
    );
    const edit = b.store.updateIssue("ws", PROJECT, "t1", { state_id: "doing" }).catch(() => "failed");
    b.server.set("t3", { state_id: "done" });
    b.resync();
    await wait(LIMIT_MS);
    // the edit counts as failed, and the refresh has run
    expect(await edit).toBe("failed");
    expect(b.ids("todo")).toEqual(["t1", "t2"]);
    expect(b.ids("done")).toEqual(["t3"]);
    answer();
    b.emit("t1", { actor_ids: [ME] });
    await wait(SETTLED_MS);
    expect(b.ids("doing")).toEqual(["t1"]);
    expectSame(b);
  });

  it("a refresh of the list: it is aborted and tried again", async () => {
    const b = await board({ issues: makeIssues("t", 3) });
    let signal: AbortSignal | undefined;
    b.server.service.getIssues.mockImplementationOnce((_slug, _project, _params, config) => {
      signal = config?.signal;
      return never();
    });
    b.resync();
    await wait(5000);
    b.server.set("t1", { state_id: "doing" });
    b.emit("t1");
    await wait(LIMIT_MS);
    expect(signal?.aborted).toBe(true);
    expect(b.ids("doing")).toEqual(["t1"]);
    expectSame(b);
  });

  it("a read of a work item: the list is refreshed instead", async () => {
    const b = await board({ issues: makeIssues("t", 3) });
    b.server.service.retrieveIssues.mockImplementationOnce(never);
    b.server.set("t1", { state_id: "doing" });
    b.emit("t1");
    await wait(LIMIT_MS);
    expectSame(b);
  });

  it("a next page: a refresh of the list runs", async () => {
    const b = await board({ issues: makeIssues("t", 70) });
    b.server.service.getIssues.mockImplementationOnce(never);
    void next(b);
    b.server.set("t1", { state_id: "doing" });
    b.resync();
    await wait(LIMIT_MS);
    expect(b.ids("doing")).toEqual(["t1"]);
  });

  it("the definitions of the project: later refreshes still run", async () => {
    const b = await board({ issues: makeIssues("t", 3) });
    Object.assign(b.deps, { refreshProjectMetadata: never });
    b.resync();
    await wait(SETTLED_MS);
    b.server.set("t1", { state_id: "doing" });
    b.resync();
    await wait(SETTLED_MS);
    expectSame(b);
  });
});
