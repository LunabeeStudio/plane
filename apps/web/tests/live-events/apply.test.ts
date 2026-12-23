/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { observable, runInAction } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOCAL_EDIT_RETRY_MS,
  MAX_FAILED_RETRIES,
  decideStoreAction,
  hasMembershipChange,
  shownByPath,
} from "@/lib/live-events/apply";
import { LOCAL_QUIET_MS } from "@/lib/live-events/local-edits";
import { ME, PROJECT, makeBoard, makeIssue, makeIssues, nonEmpty } from "./apply-harness";

// breaks an import cycle through the root store
vi.mock("@/lib/store-context", () => {
  const rootStore = { projectRoot: { project: { getProjectIdentifierById: () => "P" } } };
  return { store: rootStore, rootStore, StoreContext: {} };
});

const FLUSH_MS = 400;
/** longer than a flush, RECOUNT_MIN_INTERVAL_MS and a refetch together */
const SETTLED_MS = 8000;
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let clock = Date.UTC(2026, 0, 1);
let boards: ReturnType<typeof makeBoard>[] = [];
const board = async (options: Parameters<typeof makeBoard>[0] = {}, perPage = 30) => {
  const created = makeBoard(options);
  boards.push(created);
  await created.load(perPage);
  created.server.listCalls.length = 0;
  return created;
};

beforeEach(() => {
  vi.useFakeTimers();
  // past the quiet time of the local edits of the previous test
  vi.setSystemTime((clock += 24 * 60 * 60_000));
});
afterEach(() => {
  boards.forEach(({ applier }) => applier.dispose());
  boards = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a work item on a page that is not loaded", () => {
  it("is not counted again when it is edited", async () => {
    const b = await board({ issues: makeIssues("t", 40) });
    b.server.set("t35", { name: "renamed" });
    for (let i = 0; i < 3; i++) {
      b.emit("t35");
      await wait(FLUSH_MS);
      expect(b.counts()).toMatchObject({ todo: 40, "All Issues": 40 });
    }
    await wait(SETTLED_MS);
    expect(b.counts()).toMatchObject({ todo: 40, "All Issues": 40 });
    expect(b.ids("todo")).toHaveLength(30);
  });

  it("is not subtracted more than once when it is archived", async () => {
    const b = await board({ issues: makeIssues("t", 40) });
    b.server.set("t35", { archived_at: "2026-01-02" });
    for (let i = 0; i < 3; i++) {
      b.emit("t35", { verbs: ["archived"] });
      await wait(FLUSH_MS);
      expect(b.counts().todo).toBeGreaterThanOrEqual(39);
    }
    await wait(SETTLED_MS);
    expect(b.counts()).toMatchObject({ todo: 39, "All Issues": 39 });
  });

  it("moves its count to its new group through a refetch", async () => {
    const b = await board({ issues: makeIssues("t", 40) });
    b.server.set("t35", { state_id: "done" });
    b.emit("t35");
    await wait(SETTLED_MS);
    expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
    expect(b.ids("done")).toEqual(["t35"]);
  });

  it("does not refetch again for an unchanged place, nor for a comment", async () => {
    const b = await board({ issues: makeIssues("t", 40) });
    b.emit("t35", { kinds: ["comment"], verbs: ["created"] });
    await wait(SETTLED_MS);
    expect(b.server.listCalls).toHaveLength(0);
    for (let i = 0; i < 5; i++) {
      b.emit("t35");
      await wait(SETTLED_MS);
    }
    expect(b.server.listCalls).toHaveLength(1);
  });

  it("refetches at most once per interval in a burst", async () => {
    const b = await board({ issues: makeIssues("t", 100) });
    for (let i = 0; i < 20; i++) {
      b.emit(`t${40 + i}`);
      await wait(500);
    }
    // 10 s of events
    expect(b.server.listCalls.length).toBeGreaterThanOrEqual(2);
    expect(b.server.listCalls.length).toBeLessThanOrEqual(3);
  });
});

describe("a fully loaded list", () => {
  it("takes a new work item exactly, without a refetch, however often the event repeats", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    b.server.set("n6", { state_id: "todo" });
    for (let i = 0; i < 3; i++) {
      b.emit("n6", { verbs: ["created"] });
      await wait(SETTLED_MS);
    }
    expect(b.ids("todo")).toEqual(["t1", "t2", "t3", "t4", "t5", "n6"]);
    expect(b.counts()).toMatchObject({ todo: 6, "All Issues": 6 });
    expect(b.server.listCalls).toHaveLength(0);
  });

  it("takes the first work item of an empty grouped board", async () => {
    const b = await board({ issues: [] });
    expect(b.store.groupedIssueIds).toBeUndefined();
    b.server.set("n1", {});
    b.emit("n1", { verbs: ["created"] });
    await wait(SETTLED_MS);
    expect(b.ids("todo")).toEqual(["n1"]);
    expect(b.counts()).toMatchObject({ todo: 1, "All Issues": 1 });
  });

  it("drops a deleted work item once", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    b.server.issues.delete("t2");
    for (let i = 0; i < 3; i++) {
      b.emit("t2", { verbs: ["deleted"] });
      await wait(FLUSH_MS);
    }
    expect(b.counts()).toMatchObject({ todo: 4, "All Issues": 4 });
    expect(b.ids("todo")).not.toContain("t2");
    expect(b.issueMap.getIssueById("t2")).toBeUndefined();
    expect(b.server.listCalls).toHaveLength(0);
  });

  it("moves a loaded work item between groups", async () => {
    const b = await board({ issues: [...makeIssues("t", 40), makeIssue("d50", { state_id: "done" })] });
    b.server.set("t3", { state_id: "done" });
    b.emit("t3");
    await wait(FLUSH_MS);
    expect(b.counts()).toMatchObject({ todo: 39, done: 2, "All Issues": 41 });
    expect(b.ids("done")).toEqual(["t3", "d50"]);
    expect(b.server.listCalls).toHaveLength(0);
  });

  it("reorders a loaded work item", async () => {
    const b = await board({ issues: makeIssues("t", 3) });
    b.server.set("t3", { sort_order: 0 });
    b.emit("t3");
    await wait(FLUSH_MS);
    expect(b.ids("todo")).toEqual(["t3", "t1", "t2"]);
  });
});

it("a new work item shows at once in a complete group, and the rest is recounted", async () => {
  const b = await board({ issues: makeIssues("t", 40) });
  b.server.set("n1", { state_id: "done" });
  b.emit("n1", { verbs: ["created"] });
  await wait(FLUSH_MS);
  expect(b.ids("done")).toEqual(["n1"]);
  expect(b.counts().done).toBe(1);
  await wait(SETTLED_MS);
  expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
});

it("corrects a card that is listed in another group than its last known state says", async () => {
  const b = await board({ issues: makeIssues("t", 3) });
  b.server.set("t1", { state_id: "done" });
  // the peek refreshed the work item, which does not regroup the list
  b.issueMap.updateIssue("t1", { state_id: "done" });
  b.emit("t1");
  await wait(SETTLED_MS);
  expect(b.ids("todo")).toEqual(["t2", "t3"]);
  expect(b.ids("done")).toEqual(["t1"]);
  expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
});

describe("sub work items hidden by the display filter", () => {
  const display = { sub_issue: false };
  it("never cause a refetch or a count change", async () => {
    const b = await board({ issues: [...makeIssues("t", 40), makeIssue("s1", { parent_id: "t1" })], display });
    for (let i = 0; i < 4; i++) {
      b.server.set("s1", { sort_order: i });
      b.emit("s1");
      await wait(SETTLED_MS);
    }
    expect(b.server.listCalls).toHaveLength(0);
    expect(b.counts()).toMatchObject({ todo: 40, "All Issues": 40 });
  });
  it("leave the list when a listed work item gets a parent", async () => {
    const b = await board({ issues: makeIssues("t", 3), display });
    b.server.set("t2", { parent_id: "t1" });
    b.emit("t2");
    await wait(FLUSH_MS);
    expect(b.ids("todo")).toEqual(["t1", "t3"]);
    expect(b.counts()).toMatchObject({ todo: 2, "All Issues": 2 });
  });
});

describe("groups with several values", () => {
  const display = { group_by: "labels" };
  const issues = [makeIssue("t1", { label_ids: ["a"] }), makeIssue("t2", { label_ids: ["a", "b"] }), makeIssue("t3")];
  it.each([
    ["adds a label", ["a", "b", "c"]],
    ["replaces both", ["c"]],
    ["replaces one by two", ["a", "c", "d"]],
    ["removes all", []],
  ])("%s", async (_name, label_ids) => {
    const b = await board({ issues, display });
    b.server.set("t2", { label_ids });
    b.emit("t2");
    await wait(FLUSH_MS);
    // the columns are right at once; the server's total of the board can only be read again
    const { "All Issues": total, ...columns } = b.serverCounts();
    expect(nonEmpty(b.counts())).toMatchObject(columns);
    await wait(SETTLED_MS);
    expect(nonEmpty(b.counts())).toEqual({ ...columns, "All Issues": total });
    expect(b.server.listCalls).toHaveLength(1);
  });
  it("does not count a label again that the grouped answer left out", async () => {
    const many = [...makeIssues("t", 40, { label_ids: ["b"] }), makeIssue("x99", { label_ids: ["a", "b"] })];
    const b = await board({ issues: many, display });
    // its card in "b" is on a page that is not loaded
    expect(b.issueMap.getIssueById("x99")?.label_ids).toEqual(["a"]);
    for (let i = 0; i < 4; i++) {
      b.server.set("x99", { name: `renamed ${i}` });
      b.emit("x99");
      await wait(FLUSH_MS);
      expect(b.counts()).toMatchObject({ a: 1, b: 41 });
      await wait(SETTLED_MS);
    }
    expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
    expect(b.server.listCalls).toHaveLength(1);
    b.emit("t1", { kinds: ["comment"], verbs: ["created"] });
    await wait(SETTLED_MS);
    expect(b.server.listCalls).toHaveLength(1);
  });
  it("counts a removed label where the work item is not loaded", async () => {
    const many = [...makeIssues("t", 35, { label_ids: ["b"] }), makeIssue("x99", { label_ids: ["a", "b"] })];
    const b = await board({ issues: many, display });
    expect(b.ids("b")).not.toContain("x99");
    b.server.set("x99", { label_ids: ["a"] });
    b.emit("x99");
    await wait(SETTLED_MS);
    expect(b.counts()).toMatchObject({ a: 1, b: 35, "All Issues": 36 });
  });
});

describe("swimlanes", () => {
  const display = { sub_group_by: "priority" };
  it("keep the column, lane and board counts exact", async () => {
    const issues = [...makeIssues("t", 4, { priority: "low" }), ...makeIssues("h", 4, { priority: "high" })];
    const b = await board({ issues, display }, 10);
    b.server.set("t1", { priority: "high" });
    b.server.set("t2", { state_id: "done" });
    b.server.set("n1", { priority: "urgent" });
    b.server.issues.delete("h1");
    b.emit(["t1", "t2", "n1", "h1"]);
    await wait(FLUSH_MS);
    expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
    expect(b.ids("todo", "urgent")).toEqual(["n1"]);
  });
  it("keep a column count when a label lane is added", async () => {
    const b = await board(
      { issues: makeIssues("t", 3, { label_ids: ["a"] }), display: { sub_group_by: "labels" } },
      10
    );
    b.server.set("t1", { label_ids: ["a", "b"] });
    b.emit("t1");
    await wait(FLUSH_MS);
    expect(b.counts()).toMatchObject({ todo: 3, todo_a: 3, todo_b: 1 });
  });
});

describe("cycle and module lists", () => {
  it("ignore the removal of work items that were never in them", async () => {
    const issues = [...makeIssues("c", 5, { cycle_id: "cy" }), ...makeIssues("o", 5)];
    const b = await board({ issues, route: { cycleId: "cy" } });
    b.server.issues.delete("o1");
    for (let i = 0; i < 3; i++) {
      b.emit("o1", { verbs: ["deleted"] });
      await wait(FLUSH_MS);
    }
    expect(b.counts()).toMatchObject({ todo: 5, "All Issues": 5 });
    await wait(SETTLED_MS);
    expect(b.server.listCalls).toHaveLength(0);
  });
  it.each(["cycle", "module"])("follow a work item out of a %s, loaded or not", async (kind) => {
    const inside = kind === "cycle" ? { cycle_id: "x" } : { module_ids: ["x"] };
    const route = kind === "cycle" ? { cycleId: "x" } : { moduleId: "x" };
    const b = await board({ issues: makeIssues("c", 40, inside), route });
    for (const id of ["c1", "c39"]) b.server.set(id, { cycle_id: null, module_ids: [] });
    b.emit(["c1", "c39"], { kinds: [kind], verbs: ["deleted"] });
    await wait(FLUSH_MS);
    expect(b.counts().todo).toBe(39);
    await wait(SETTLED_MS);
    expect(b.counts()).toMatchObject({ todo: 38, "All Issues": 38 });
  });
  it("do not refetch for edits of other work items", async () => {
    const issues = [...makeIssues("c", 40, { cycle_id: "cy" }), ...makeIssues("o", 5)];
    const b = await board({ issues, route: { cycleId: "cy" } });
    b.emit(["o1", "o2", "o3"]);
    await wait(SETTLED_MS);
    expect(b.server.listCalls).toHaveLength(0);
  });
});

it("a filtered list adds and removes by the filter", async () => {
  const b = await board({ issues: makeIssues("t", 4, { priority: "high" }), filter: { priority__in: "high,urgent" } });
  b.server.set("t1", { priority: "low" });
  b.server.set("n9", { priority: "urgent" });
  b.server.set("n8", { priority: "low" });
  b.emit(["t1", "n9", "n8"]);
  await wait(FLUSH_MS);
  expect(b.ids("todo")).toEqual(["t2", "t3", "t4", "n9"]);
  expect(b.counts()).toMatchObject({ todo: 4, "All Issues": 4 });
});

describe("the refetch", () => {
  it("keeps the loaded pages, and the usual page size afterwards", async () => {
    const b = await board({ issues: makeIssues("t", 95) });
    await b.store.fetchNextIssues("ws", PROJECT, "todo");
    expect(b.ids("todo")).toHaveLength(60);
    b.server.listCalls.length = 0;
    b.emit("t90");
    await wait(SETTLED_MS);
    expect(b.server.listCalls).toEqual([expect.objectContaining({ per_page: 60, page: 0 })]);
    expect(b.ids("todo")).toHaveLength(60);
    expect(b.store.paginationOptions?.perPageCount).toBe(30);
    await b.store.fetchNextIssues("ws", PROJECT, "todo");
    expect(b.ids("todo")).toHaveLength(90);
    expect(new Set(b.ids("todo")).size).toBe(90);
  });

  it("does not load one more page for each added work item", async () => {
    const b = await board({ issues: makeIssues("t", 95) });
    await b.store.createIssue("ws", PROJECT, makeIssue("n0"));
    expect(b.ids("todo")).toHaveLength(31);
    b.emit("t90");
    await wait(SETTLED_MS);
    expect(b.server.listCalls).toHaveLength(1);
    expect(b.ids("todo")).toHaveLength(31);
    await b.store.fetchNextIssues("ws", PROJECT, "todo");
    expect(b.ids("todo")).toEqual(
      b.server
        .visible()
        .slice(0, 60)
        .map(({ id }) => id)
    );
  });

  it.each([
    [40, 30],
    [44, 30],
    [140, 100],
    [14, 10],
  ])("never drops loaded rows: %i, %i per page", async (count, perPage) => {
    const b = await board({ issues: makeIssues("t", count) }, perPage);
    await b.store.fetchNextIssues("ws", PROJECT, "todo");
    expect(b.ids("todo")).toHaveLength(count);
    b.resync();
    await wait(SETTLED_MS);
    expect(b.ids("todo")).toHaveLength(count);
  });

  it.each([
    ["is in flight when it starts", 500, 3000],
    ["starts and finishes during it", 1200, 100],
    ["finishes after it", 1200, 3000],
  ])("keeps a next page that %s", async (_name, startsAt, pageTime) => {
    const b = await board({ issues: makeIssues("t", 90) });
    const answer = b.server.service.getIssues.getMockImplementation()!;
    b.server.service.getIssues.mockImplementation(async (slug, project, params) => {
      const response = await answer(slug, project, params);
      await new Promise((resolve) => setTimeout(resolve, params.groupId ? pageTime : 2000));
      return response;
    });
    b.resync();
    await wait(startsAt);
    const page = b.store.fetchNextIssues("ws", PROJECT, "todo");
    b.server.set("t1", { state_id: "done" });
    let most = 0;
    for (let i = 0; i < 150; i++) {
      await wait(100);
      // t1 leaves the list, nothing else does
      expect(b.ids("todo").length).toBeGreaterThanOrEqual(most - 1);
      most = Math.max(most, b.ids("todo").length);
    }
    await page;
    expect(most).toBe(60);
    b.emit("t1");
    await wait(SETTLED_MS);
    expect(b.ids("done")).toEqual(["t1"]);
  });

  it("is dropped when the user edits meanwhile, and tried again", async () => {
    const b = await board({ issues: makeIssues("t", 40) });
    b.server.hold();
    b.resync();
    await wait(1100);
    expect(b.server.listCalls).toHaveLength(1);
    await b.store.updateIssue("ws", PROJECT, "t1", { state_id: "done" });
    b.server.release();
    await wait(0);
    // the answer still has t1 in "todo"
    expect(b.ids("done")).toEqual(["t1"]);
    await wait(LOCAL_QUIET_MS + SETTLED_MS);
    expect(b.server.listCalls.length).toBeGreaterThan(1);
    expect(b.ids("done")).toEqual(["t1"]);
    expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
  });

  it("does not overwrite a change that arrives while it runs", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    b.server.hold();
    b.resync();
    await wait(1100);
    b.server.set("t1", { state_id: "done" });
    b.emit("t1");
    await wait(FLUSH_MS);
    b.server.release();
    await wait(FLUSH_MS);
    expect(b.ids("done")).toEqual(["t1"]);
    expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
  });

  it("is not aborted by the next one", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    b.server.hold();
    b.resync();
    await wait(1100);
    b.resync();
    await wait(3000);
    expect(b.server.listCalls).toHaveLength(1);
    b.server.release();
    await wait(3000);
    expect(b.server.listCalls).toHaveLength(2);
  });
});

describe("the user's own edits", () => {
  it("are not overwritten by a live read while they are in flight", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    let answer = () => {};
    b.server.service.patchIssue.mockImplementationOnce(async (_slug, _project, id, data) => {
      await new Promise<void>((resolve) => (answer = resolve));
      b.server.set(id, data);
    });
    const edit = b.store.updateIssue("ws", PROJECT, "t1", { state_id: "done" });
    b.server.set("t1", { name: "renamed elsewhere" });
    b.emit("t1");
    await wait(LOCAL_EDIT_RETRY_MS);
    expect(b.ids("done")).toEqual(["t1"]);
    answer();
    await edit;
    await wait(SETTLED_MS);
    expect(b.ids("done")).toEqual(["t1"]);
    expect(b.issueMap.getIssueById("t1")?.name).toBe("renamed elsewhere");
    expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
  });

  it("change nothing when they come back as events", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    await b.store.updateIssue("ws", PROJECT, "t1", { state_id: "done" });
    await b.store.createIssue("ws", PROJECT, makeIssue("n1"));
    await b.store.removeIssue("ws", PROJECT, "t2");
    b.emit(["t1", "n1", "t2"], { actor_ids: [ME] });
    await wait(SETTLED_MS);
    expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
    expect(b.server.listCalls).toHaveLength(0);
  });

  it("count a new work item once when its event is faster than the create request", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    let answer = () => {};
    b.server.service.createIssue.mockImplementationOnce(async (_slug, _project, data) => {
      const issue = makeIssue("n1", data);
      b.server.issues.set("n1", issue);
      await new Promise<void>((resolve) => (answer = resolve));
      return issue;
    });
    const create = b.store.createIssue("ws", PROJECT, { name: "new" });
    b.emit("n1", { verbs: ["created"], actor_ids: [ME] });
    await wait(SETTLED_MS);
    answer();
    await create;
    expect(b.counts()).toMatchObject({ todo: 6, "All Issues": 6 });
  });

  it("a slow quick add is still counted after a refresh", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    b.server.service.createIssue.mockImplementationOnce(async (_slug, _project, data) => {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const issue = makeIssue("n6", { ...data, id: "n6" });
      b.server.issues.set("n6", issue);
      return structuredClone(issue);
    });
    const add = b.store.quickAddIssue("ws", PROJECT, makeIssue("temp0"));
    await wait(100);
    b.resync();
    await wait(4000 + SETTLED_MS);
    await add;
    expect(b.ids("todo")).toHaveLength(6);
    expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
  });
});

describe("failures and answers out of order", () => {
  const refuse = async () => {
    throw { error: "Bad gateway" };
  };
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("an older answer does not replace a newer one", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    const answer = b.server.service.retrieveIssues.getMockImplementation()!;
    b.server.service.retrieveIssues.mockImplementationOnce(async (...args) => {
      const response = await answer(...args);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return response;
    });
    b.server.set("t1", { state_id: "doing" });
    b.emit("t1");
    await wait(FLUSH_MS);
    b.server.set("t1", { state_id: "done" });
    b.emit("t1");
    await wait(SETTLED_MS);
    expect(b.ids("done")).toEqual(["t1"]);
    expect(b.issueMap.getIssueById("t1")?.state_id).toBe("done");
    expect(nonEmpty(b.counts())).toEqual(b.serverCounts());
  });

  it("an item read that is older than a refresh of the list is made again", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    const answer = b.server.service.retrieveIssues.getMockImplementation()!;
    b.server.service.retrieveIssues.mockImplementationOnce(async (...args) => {
      const response = await answer(...args);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return response;
    });
    b.emit("t1");
    await wait(FLUSH_MS);
    // its event was missed, so there is a resync
    b.server.set("t1", { state_id: "done" });
    b.resync();
    await wait(SETTLED_MS);
    expect(b.ids("done")).toEqual(["t1"]);
  });

  it("a refresh that fails is tried again", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    b.server.set("t1", { state_id: "done" });
    b.server.service.getIssues.mockImplementationOnce(refuse).mockImplementationOnce(refuse);
    b.resync();
    await wait(4 * SETTLED_MS);
    expect(b.ids("done")).toEqual(["t1"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("so is the refresh that replaces a failed item read", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    b.server.set("t1", { state_id: "done" });
    b.server.service.retrieveIssues.mockImplementationOnce(refuse);
    b.server.service.getIssues.mockImplementationOnce(refuse);
    b.emit("t1");
    await wait(4 * SETTLED_MS);
    expect(b.ids("done")).toEqual(["t1"]);
  });

  it("the retries slow down, end, and stop with the applier", async () => {
    const minute = 60_000;
    const b = await board({ issues: makeIssues("t", 5) });
    b.server.service.getIssues.mockClear();
    b.server.service.getIssues.mockImplementation(refuse);
    b.resync();
    await wait(minute);
    expect(b.server.service.getIssues.mock.calls.length).toBeLessThanOrEqual(6);
    await wait(30 * minute);
    expect(b.server.service.getIssues).toHaveBeenCalledTimes(1 + MAX_FAILED_RETRIES);
    b.resync();
    await wait(3000);
    b.applier.dispose();
    const calls = b.server.service.getIssues.mock.calls.length;
    expect(calls).toBeGreaterThan(1 + MAX_FAILED_RETRIES);
    await wait(30 * minute);
    expect(b.server.service.getIssues).toHaveBeenCalledTimes(calls);
  });

  it("a resync does not wait for the end of a long retry delay", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    const answer = b.server.service.getIssues.getMockImplementation()!;
    b.server.service.getIssues.mockImplementation(refuse);
    b.resync();
    await wait(60_000);
    b.server.service.getIssues.mockImplementation(answer);
    b.server.set("t1", { state_id: "done" });
    b.resync();
    await wait(1500);
    expect(b.ids("done")).toEqual(["t1"]);
  });
});

it("a card moves although the issue map has its new order already", async () => {
  const b = await board({ issues: makeIssues("t", 5) });
  b.server.set("t1", { sort_order: 99 });
  // what an open peek does
  b.issueMap.addIssue([structuredClone(b.server.issues.get("t1")!)]);
  b.emit("t1");
  await wait(FLUSH_MS);
  expect(b.ids("todo")).toEqual(["t2", "t3", "t4", "t5", "t1"]);
});

describe("a list that cannot be patched", () => {
  it("is refreshed at most once per interval, without reading the work items", async () => {
    const b = await board({ issues: makeIssues("t", 5), route: { archived: true } });
    for (let i = 0; i < 60; i++) {
      b.emit("t1");
      await wait(1000);
    }
    expect(b.server.listCalls.length).toBeGreaterThanOrEqual(10);
    expect(b.server.listCalls.length).toBeLessThanOrEqual(13);
    expect(b.server.retrieveCalls).toHaveLength(0);
  });
  it("still reads the work items an open detail may show", async () => {
    const b = await board({ issues: makeIssues("t", 5), route: { archived: true } });
    Object.assign(b.deps, { getPageIssueId: () => "t3" });
    b.emit(["t1", "unknown"]);
    await wait(FLUSH_MS);
    expect(b.server.retrieveCalls).toEqual([["t1"]]);
  });
});

describe("a page without a list", () => {
  it("reads neither work items nor lists, but the definitions", async () => {
    const b = await board({ issues: makeIssues("t", 5), route: { shows: "definitions" } });
    const refreshProjectMetadata = vi.fn(async () => {});
    Object.assign(b.deps, { refreshProjectMetadata });
    b.emit("t1");
    b.resync();
    await wait(SETTLED_MS);
    expect(b.server.retrieveCalls).toHaveLength(0);
    expect(b.server.listCalls).toHaveLength(0);
    expect(refreshProjectMetadata).toHaveBeenCalledTimes(1);
  });
  it("without definitions either, reads them once the user leaves it", async () => {
    const b = await board({ issues: makeIssues("t", 5) });
    const refreshProjectMetadata = vi.fn(async () => {});
    const shows = observable.box("nothing");
    Object.assign(b.deps, { refreshProjectMetadata, getRoute: () => ({ shows: shows.get() }) });
    b.resync();
    await wait(SETTLED_MS);
    b.resync();
    await wait(SETTLED_MS);
    expect(refreshProjectMetadata).not.toHaveBeenCalled();
    runInAction(() => shows.set("list"));
    expect(refreshProjectMetadata).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["/ws/projects/p/issues/", "list"],
    ["/ws/projects/p/cycles/c", "list"],
    ["/ws/projects/p/archives/issues", "list"],
    ["/ws/projects/p/cycles/", "definitions"],
    ["/ws/projects/p/archives/modules/", "definitions"],
    ["/ws/projects/p/issues/i", "definitions"],
    ["/ws/browse/P-1/", "definitions"],
    ["/ws/projects/p/pages/", "nothing"],
    ["/ws/projects/p/pages/x", "nothing"],
  ])("%s shows: %s", (path, shown) => {
    expect(shownByPath(path)).toBe(shown);
  });
});

describe("before the list has loaded", () => {
  it("a resync runs once the list is there", async () => {
    const b = makeBoard({ issues: makeIssues("t", 5) });
    boards.push(b);
    b.server.hold();
    const load = b.load();
    b.resync();
    await wait(5000);
    // missed: no event for it
    b.server.set("t1", { state_id: "done" });
    b.server.release();
    await load;
    expect(b.ids("done")).toEqual([]);
    await wait(SETTLED_MS);
    expect(b.ids("done")).toEqual(["t1"]);
    expect(b.server.listCalls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("an event is applied to the list that answers with an older state", async () => {
    const b = makeBoard({ issues: makeIssues("t", 5) });
    boards.push(b);
    b.server.hold();
    const load = b.load();
    b.server.set("t1", { state_id: "done" });
    b.emit("t1");
    await wait(5000);
    expect(vi.getTimerCount()).toBe(0);
    b.server.release();
    await load;
    await wait(SETTLED_MS);
    expect(b.ids("done")).toEqual(["t1"]);
    expect(b.server.listCalls).toHaveLength(1);
  });

  it("nothing runs after dispose, or for a list the user has left", async () => {
    for (const leave of [
      (b: ReturnType<typeof makeBoard>) => b.applier.dispose(),
      (b: ReturnType<typeof makeBoard>) => {
        const other = makeBoard({ issues: makeIssues("o", 2) });
        boards.push(other);
        Object.assign(b.deps, { cycleIssues: other.store });
        b.route.cycleId = "cy";
      },
    ]) {
      const b = makeBoard({ issues: makeIssues("t", 5) });
      boards.push(b);
      b.server.hold();
      const load = b.load();
      b.resync();
      await wait(3000);
      leave(b);
      b.server.release();
      await load;
      await wait(SETTLED_MS);
      expect(b.server.listCalls).toHaveLength(1);
    }
  });
});

it("random changes always end with the counts of the server", async () => {
  // a small deterministic generator, so a failure can be reproduced
  let seed = 7;
  const random = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
  const pick = <T>(values: T[]): T => values[random(values.length)];
  const displays = [
    {},
    { group_by: null },
    { group_by: "labels" },
    { sub_group_by: "priority" },
    { sub_group_by: "labels" },
    { sub_issue: false },
  ];
  for (const display of displays) {
    const b = await board({ issues: makeIssues("t", 45), display }, 10);
    for (let step = 0; step < 60; step++) {
      const id = `t${1 + random(60)}`;
      const exists = b.server.issues.has(id);
      if (exists && random(6) === 0) {
        b.server.issues.delete(id);
        b.emit(id, { verbs: ["deleted"] });
      } else {
        b.server.set(id, {
          state_id: pick(["todo", "doing", "done"]),
          priority: pick(["low", "high", "none"]),
          label_ids: pick([[], ["a"], ["a", "b"], ["b", "c"]]),
          sort_order: random(100),
        });
        b.emit(id, { verbs: [exists ? "updated" : "created"] });
      }
      await wait(random(1500));
    }
    await wait(2 * SETTLED_MS);
    expect(nonEmpty(b.counts()), JSON.stringify(display)).toEqual(b.serverCounts());
  }
});

describe("decisions", () => {
  const decide = (issue: Partial<Parameters<typeof decideStoreAction>[0]["issue"]>, inList: boolean) =>
    decideStoreAction({
      scope: { kind: "cycle", cycleId: "cy" },
      projectId: PROJECT,
      issue: makeIssue("t1", issue),
      inList,
    });
  it("follow the scope of the list", () => {
    expect(decide({ cycle_id: "cy" }, false)).toBe("add");
    expect(decide({ cycle_id: "cy" }, true)).toBe("update");
    expect(decide({}, true)).toBe("remove");
    expect(decide({}, false)).toBe("none");
  });
  it("tell the changes that can move a work item", () => {
    expect(hasMembershipChange(["comment:created", "link:created"])).toBe(false);
    expect(hasMembershipChange(["comment:created", "module:created"])).toBe(true);
  });
});

it("a live read is not a visit of the project", async () => {
  const b = await board({ issues: makeIssues("t", 2) });
  b.emit("t1");
  await wait(FLUSH_MS);
  expect(b.server.service.retrieveIssues).toHaveBeenCalledWith("ws", PROJECT, ["t1"], { skip_visit: true });
});
