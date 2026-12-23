/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/**
 * Random boards with changes by the user and by colleagues, slow and failing requests, scrolling, and connections
 * that come and go. Once everything has settled, every list must hold the first rows of the server's list, and all of
 * them after scrolling to the end. LIVE_BOARDS and LIVE_SEED run more boards, or one again.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TIssue } from "@plane/types";
import { ME, PROJECT, groupsOf, makeBoard, makeIssue, nonEmpty } from "./apply-harness";

vi.mock("@/lib/store-context", () => {
  const rootStore = { projectRoot: { project: { getProjectIdentifierById: () => "P" } } };
  return { store: rootStore, rootStore, StoreContext: {} };
});
const connection = vi.hoisted(() => ({ state: "connected" }));
vi.mock("@/lib/live-events/client", () => ({
  getLiveEventsClient: () => ({ getConnectionStatus: () => ({ state: connection.state }) }),
}));

const BOARDS = Number(process.env.LIVE_BOARDS ?? 80);
const FIRST_SEED = Number(process.env.LIVE_SEED ?? 1);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const DISPLAYS = [
  { group_by: "state" },
  { group_by: null },
  { group_by: "labels" },
  { group_by: "assignees" },
  { group_by: "state", sub_group_by: "priority" },
  { group_by: "state", sub_group_by: "labels" },
  { group_by: "labels", sub_group_by: "assignees" },
  { group_by: "state", sub_issue: false },
];

/** "live": connected all the time; "drops": it comes and goes; "late": it starts at the end */
type TMode = "live" | "drops" | "late";

const runBoard = async (seed: number, mode: TMode) => {
  let state = (seed * 7919) % 2147483647;
  const random = (max: number) => (state = (state * 48271) % 2147483647) % max;
  const chance = (percent: number) => random(100) < percent;
  const pick = <T>(values: readonly T[]): T => values[random(values.length)];
  const latency = pick([0, 300, 900]);
  const delay = () => new Promise<void>((resolve) => setTimeout(resolve, latency ? random(latency) : 0));

  let orders = 0;
  const newOrder = () => random(1_000_000) + ++orders / 1000;
  const fields = (): Partial<TIssue> => ({
    state_id: pick(["todo", "todo", "doing", "done"]),
    priority: pick(["none", "high"]),
    target_date: pick([null, "2026-02-01", "2026-02-02"]),
    created_at: new Date(Date.UTC(2025, 0, 1) + ++orders * 1000).toISOString(),
    label_ids: pick([[], ["A"], ["B"], ["A", "B"]]),
    assignee_ids: pick([[], ["u1"], ["u1", "u2"]]),
    sort_order: newOrder(),
    parent_id: chance(20) ? "parent" : null,
  });
  const change = (): Partial<TIssue> => {
    if (chance(20)) return { name: `name ${random(1000)}` };
    const values = fields();
    const key = pick(Object.keys(values).filter((name) => name !== "created_at") as (keyof TIssue)[]);
    return { [key]: values[key] };
  };

  connection.state = mode === "late" ? "idle" : "connected";
  const display = { ...pick(DISPLAYS), order_by: pick(["sort_order", "sort_order", "-priority", "target_date"]) };
  let next = random(40);
  const issues = Array.from({ length: next }, (_, index) => makeIssue(`t${index}`, fields()));
  const board = makeBoard({ display, issues, filter: chance(25) ? { priority__in: "high" } : undefined });
  const { server, store } = board;

  // a change is announced some time after it was made, or never while the connection is down
  const announce = (id: string, verb: string, actor?: string) =>
    setTimeout(
      () => {
        if (connection.state !== "connected") return;
        board.emit(id, { verbs: [verb], ...(actor ? { actor_ids: [actor] } : {}) });
      },
      latency ? random(1000) : 0
    );
  // a next page that never answers cannot be asked for again
  const isNextPage = ([, , params, config]: unknown[]) =>
    !!(params as { per_page?: number }).per_page && !(config as { signal?: AbortSignal } | undefined)?.signal;
  // until its caller gives it up
  const hang = (config: unknown) =>
    new Promise<never>((_resolve, reject) => {
      const { signal } = (config ?? {}) as { signal?: AbortSignal };
      signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const slow =
    <A extends unknown[], R>(answer: (...args: A) => Promise<R>, failures: number, done?: (id: string) => void) =>
    async (...args: A): Promise<R> => {
      await delay();
      if (mode === "live" && chance(1) && !isNextPage(args)) return hang(args[3]);
      if (chance(failures)) throw { error: "Bad gateway" };
      const response = await answer(...args);
      done?.(args[2] as string);
      await delay();
      return response;
    };
  const { service } = server;
  const { getIssues, retrieveIssues, patchIssue, deleteIssue } = service;
  await board.load(pick([3, 5, 30]));
  getIssues.mockImplementation(slow(getIssues.getMockImplementation()!, 2));
  retrieveIssues.mockImplementation(slow(retrieveIssues.getMockImplementation()!, 2));
  patchIssue.mockImplementation(slow(patchIssue.getMockImplementation()!, 5, (id) => announce(id, "updated", ME)));
  deleteIssue.mockImplementation(slow(deleteIssue.getMockImplementation()!, 5, (id) => announce(id, "deleted", ME)));
  service.createIssue.mockImplementation(async (_slug, _project, data) => {
    await delay();
    const issue = makeIssue(`t${next++}`, { ...data, id: undefined, sort_order: newOrder() });
    issue.id = `t${next - 1}`;
    server.issues.set(issue.id, issue);
    announce(issue.id, "created", ME);
    await delay();
    return structuredClone(issue);
  });

  const { group_by: groupBy, sub_group_by: subGroupBy } = { sub_group_by: undefined, ...display } as {
    group_by: string | null;
    sub_group_by?: string;
  };
  const lists = () => {
    const paths = new Map<string, [string?, string?]>();
    if (!groupBy) paths.set("", []);
    else
      for (const issue of server.visible())
        for (const group of groupsOf(issue, groupBy))
          for (const lane of subGroupBy ? groupsOf(issue, subGroupBy) : [undefined])
            paths.set(`${group}_${lane}`, [group, lane]);
    // and those that are empty on the server
    for (const [group, ids] of Object.entries(store.groupedIssueIds ?? {})) {
      if (!groupBy) continue;
      if (Array.isArray(ids)) paths.set(`${group}_undefined`, [group]);
      else for (const lane of Object.keys(ids)) paths.set(`${group}_${lane}`, [group, lane]);
    }
    return [...paths.values()];
  };
  const onServer = ([group, lane]: [string?, string?]) =>
    server
      .visible()
      .filter((issue) => !group || groupsOf(issue, groupBy!).includes(group))
      .filter((issue) => !lane || groupsOf(issue, subGroupBy!).includes(lane))
      .map(({ id }) => id);
  // what the end of a list does when it scrolls into view
  const scroll = async ([group, lane]: [string?, string?]) => {
    if (store.getIssueLoader(group, lane) === "pagination") return;
    const hasNext = store.getPaginationData(group, lane)?.nextPageResults;
    const isMore = hasNext ?? board.ids(group, lane).length < (store.getGroupIssueCount(group, lane, false) ?? 0);
    if (isMore) await store.fetchNextIssues("ws", PROJECT, group, lane).catch(() => {});
  };

  const own = new Set<string>();
  const ignore = () => {};
  for (let step = 0; step < 25; step++) {
    const id = `t${random(Math.max(1, next))}`;
    const isThere = server.issues.has(id) && !server.issues.get(id)!.archived_at;
    const isKnown = !!board.issueMap.getIssueById(id);
    const action = random(100);
    if (action < 45 && mode !== "late") {
      if (isThere) {
        const isArchived = chance(8);
        server.set(id, isArchived ? { archived_at: "2026-01-02" } : change());
        announce(id, isArchived ? "archived" : "updated");
      }
    } else if (action < 53 && mode !== "late") {
      const created = `t${next++}`;
      server.set(created, fields());
      announce(created, "created");
    } else if (action < 60 && mode !== "late") {
      if (server.issues.delete(id)) announce(id, "deleted");
    } else if (action < 78) {
      if (isKnown) {
        own.add(id);
        void store.updateIssue("ws", PROJECT, id, change()).catch(ignore);
      }
    } else if (action < 81) {
      if (isKnown && isThere) void store.removeIssue("ws", PROJECT, id).catch(ignore);
    } else if (action < 84) {
      void store
        .quickAddIssue("ws", PROJECT, makeIssue(`temp${step}`, { ...fields(), label_ids: [], assignee_ids: [] }))
        .then((issue) => own.add(issue.id))
        .catch(ignore);
    } else if (action < 96) {
      const paths = lists();
      if (paths.length > 0) void scroll(pick(paths));
    } else if (mode === "drops") {
      const isDown = connection.state !== "connected";
      connection.state = isDown ? "connected" : pick(["reconnecting", "offline"]);
      if (isDown) board.resync();
    }
    await wait(pick([0, 50, 400, 1200, 6000]));
  }
  if (connection.state !== "connected") {
    // what is in flight is announced before the connection is back, so it is lost
    await wait(3000);
    connection.state = "connected";
    board.resync();
  }
  await wait(300_000);

  const compare = (when: string, isAll: boolean) => {
    const label = `seed ${seed}, ${mode}, ${JSON.stringify(display)}, ${when}`;
    for (const path of lists()) {
      const expected = onServer(path);
      let listed = board.ids(...path);
      if (!isAll) {
        // the user's own cards may stay at the end of the loaded rows, where the user put them
        while (listed.length > 0 && own.has(listed.at(-1)!) && expected[listed.length - 1] !== listed.at(-1))
          listed = listed.slice(0, -1);
        expected.length = Math.min(expected.length, listed.length);
      }
      expect(listed, `${label}, list ${path.join(" ")}`).toEqual(expected);
    }
    expect(nonEmpty(board.counts()), `${label}, counts`).toEqual(nonEmpty(board.serverCounts()));
  };
  compare("settled", false);
  for (const path of lists())
    for (let page = 0; page < 40; page++) {
      void scroll(path);
      await wait(2000);
    }
  await wait(30_000);
  compare("scrolled to the end", true);
  board.applier.dispose();
};

let clock = Date.UTC(2026, 0, 1);
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(["live", "drops", "late"] as const)(
  "%s: the lists and counts always end up like on the server",
  async (mode) => {
    const failures: string[] = [];
    for (let seed = FIRST_SEED; seed < FIRST_SEED + BOARDS; seed++) {
      vi.setSystemTime((clock += 24 * 60 * 60_000));
      await runBoard(seed, mode).catch((error: Error) => failures.push(error.message));
      vi.clearAllTimers();
    }
    expect(failures.slice(0, Number(process.env.LIVE_SHOW ?? 5)), `${failures.length} of ${BOARDS} boards`).toEqual([]);
  },
  600_000
);
