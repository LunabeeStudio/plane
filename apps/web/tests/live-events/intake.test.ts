/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TInboxIssue } from "@plane/types";
import { EInboxIssueCurrentTab } from "@plane/types";
import { ProjectInboxStore } from "@/store/inbox/project-inbox.store";
import type { CoreRootStore } from "@/store/root.store";
import { PROJECT, makeBoard } from "./apply-harness";

// breaks an import cycle through the root store
vi.mock("@/lib/store-context", () => {
  const rootStore = { projectRoot: { project: { getProjectIdentifierById: () => "P" } } };
  return { store: rootStore, rootStore, StoreContext: {} };
});
vi.mock("@/lib/live-events/client", () => ({
  getLiveEventsClient: () => ({ getConnectionStatus: () => ({ state: "connected" }) }),
}));

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const SETTLED_MS = 10_000;
const LIST_MS = 1100;
const OPEN = EInboxIssueCurrentTab.OPEN;
const CREATED = { kinds: ["intake"], verbs: ["created"] };

const makeRow = (id: string, status = -2) =>
  ({ id: `in-${id}`, status, issue: { id, name: id } }) as unknown as TInboxIssue;
const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `i${from + i}`);

let clock = Date.UTC(2029, 0, 1);
let cleanup = () => {};
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime((clock += 24 * 60 * 60_000));
});
afterEach(async () => {
  await wait(SETTLED_MS); // the edits in flight are shared by all tests
  cleanup();
  vi.useRealTimers();
});

/** The intake page with `pages` loaded pages of 25 items, and item i15 open. */
const openIntake = async (pages = 2) => {
  const table = { rows: names(0, 25).map((id) => makeRow(id)), delay: 0, isFailing: false, listCalls: 0 };
  const service = {
    list: async (_slug: string, _projectId: string, query: { cursor: string; per_page: number; status: string }) => {
      table.listCalls++;
      const page = Number(query.cursor.split(":")[1]);
      const size = query.per_page;
      const rows = table.rows.filter(({ status }) => query.status.split(",").includes(String(status)));
      const answer = {
        results: structuredClone(rows.slice(size * page, size * (page + 1))),
        total_results: rows.length,
        next_cursor: `${size}:${page + 1}:0`,
        next_page_results: rows.length > size * (page + 1),
      };
      const isFailing = table.isFailing;
      await new Promise((resolve) => setTimeout(resolve, table.delay));
      if (isFailing) throw { error: "502" };
      return answer;
    },
    retrieve: async (_slug: string, _projectId: string, id: string) => {
      if (table.isFailing) throw { error: "502" };
      const row = table.rows.find(({ issue }) => issue.id === id);
      if (!row) throw { error: "The required object does not exist." };
      return structuredClone(row);
    },
  };
  const detail = { fetchActivities: async () => {} };
  const root = { issue: { issueDetail: detail }, projectRoot: { project: { projectMap: {} } }, router: {} };
  const inbox = new ProjectInboxStore(root as unknown as CoreRootStore);
  Object.assign(inbox.inboxIssueService, service);
  const load = async (loading: Promise<void>) => {
    await Promise.all([loading, wait(10)]);
  };
  await load(inbox.fetchInboxIssues("ws", PROJECT, undefined, OPEN));
  for (let page = 1; page < pages; page++) {
    // oxlint-disable-next-line no-await-in-loop
    await load(inbox.fetchInboxPaginationIssues("ws", PROJECT));
  }
  const board = makeBoard({ issues: [] });
  cleanup = () => board.applier.dispose();
  Object.assign(board.deps, { projectInbox: inbox });
  Object.assign(board.route, { intake: true, intakeIssueId: "i15", shows: "definitions" });
  Object.assign(Reflect.get(board.applier, "intake"), { inboxIssueService: service });
  // edits of an item reach the table
  const edit = (id: string, name: string, ms = 0) => {
    const item = inbox.inboxIssues[id];
    Object.assign(Reflect.get(item, "inboxIssueService"), {
      patch: async (_url: string, data: { issue: object }) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        Object.assign(table.rows.find(({ issue }) => issue.id === id)!.issue, data.issue);
        return {};
      },
    });
    return item.updateIssue({ name });
  };
  return { ...board, inbox, table, load, edit, ids: () => [...inbox.inboxIssueIds] };
};

describe("a live refresh of the intake list", () => {
  it("keeps the loaded pages and the open item, and the next page follows them", async () => {
    const p = await openIntake();
    p.table.rows.unshift(makeRow("new"));
    p.emit("new", CREATED);
    await wait(SETTLED_MS);
    expect(p.ids()).toEqual(["new", ...names(0, 19)]);
    expect(p.inbox.getIsIssueAvailable("i15")).toBe(true);
    await p.load(p.inbox.fetchInboxPaginationIssues("ws", PROJECT));
    expect(p.ids()).toEqual(["new", ...names(0, 25)]);
  });

  it("keeps the open item listed when the answer does not have it", async () => {
    const p = await openIntake();
    p.table.rows.find(({ issue }) => issue.id === "i15")!.status = 1;
    p.resync();
    await wait(SETTLED_MS);
    expect(p.inbox.getIsIssueAvailable("i15")).toBe(true);
    expect(p.inbox.inboxIssues.i15.status).toBe(1);
  });

  it("removes an item that left the list, and an open one that was deleted", async () => {
    const p = await openIntake();
    p.table.rows = p.table.rows.filter(({ issue }) => !["i3", "i15"].includes(issue.id!));
    p.resync();
    await wait(SETTLED_MS);
    expect(p.ids()).not.toContain("i3");
    expect(p.ids()).not.toContain("i15");
  });

  it("never shows an error or a loader, and is tried again after a failure", async () => {
    const p = await openIntake();
    p.table.isFailing = true;
    p.table.rows.unshift(makeRow("new"));
    p.resync();
    for (let i = 0; i < 40; i++) {
      // oxlint-disable-next-line no-await-in-loop
      await wait(50);
      expect(p.inbox.error).toBeUndefined();
      expect(p.inbox.loader).toBeUndefined();
    }
    p.table.isFailing = false;
    await wait(30_000);
    expect(p.ids()).toContain("new");
  });

  it("goes on after a read that never answers", async () => {
    const p = await openIntake();
    const service = Reflect.get(Reflect.get(p.applier, "intake"), "inboxIssueService") as { list: unknown };
    const list = service.list;
    const hanging = vi.fn(() => new Promise(() => {}));
    service.list = hanging;
    p.table.rows.unshift(makeRow("new"));
    p.emit("new", CREATED);
    await wait(2 * LIST_MS);
    expect(hanging).toHaveBeenCalledTimes(1);
    service.list = list;
    await wait(70_000);
    expect(p.inbox.inboxIssueIds).toContain("new");
  });

  it("does not write over an edit made meanwhile", async () => {
    const p = await openIntake();
    p.table.delay = 1000;
    p.resync();
    await wait(LIST_MS);
    void p.edit("i3", "mine", 1500);
    for (let i = 0; i < 40; i++) {
      // oxlint-disable-next-line no-await-in-loop
      await wait(200);
      expect(p.inbox.inboxIssues.i3.issue.name).toBe("mine");
    }
  });

  it("drops the answer when the tab changed meanwhile", async () => {
    const p = await openIntake();
    p.table.rows.push(makeRow("closed", -1));
    p.table.delay = 1000;
    p.resync();
    await wait(LIST_MS);
    p.table.delay = 0;
    p.inbox.handleCurrentTab("ws", PROJECT, EInboxIssueCurrentTab.CLOSED);
    p.route.intakeIssueId = undefined;
    await wait(SETTLED_MS);
    expect(p.ids()).toEqual(["closed"]);
  });

  it("keeps a page the user loaded meanwhile", async () => {
    const p = await openIntake();
    p.table.delay = 1000;
    p.resync();
    await wait(LIST_MS);
    p.table.delay = 0;
    await p.load(p.inbox.fetchInboxPaginationIssues("ws", PROJECT));
    await wait(SETTLED_MS);
    expect(p.ids()).toEqual(names(0, 25));
  });
});

describe("a live refresh of an intake item", () => {
  it("is tried again after a failure", async () => {
    const p = await openIntake();
    p.table.isFailing = true;
    p.table.rows[3].issue.name = "theirs";
    p.emit("i3");
    await wait(2000);
    p.table.isFailing = false;
    await wait(30_000);
    expect(p.inbox.inboxIssues.i3.issue.name).toBe("theirs");
  });
});
