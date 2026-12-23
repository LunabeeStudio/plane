/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { vi } from "vitest";
import type { IssuePaginationOptions, TIssue, TIssuesResponse } from "@plane/types";
import { LiveWorkItemsApplier } from "@/lib/live-events/apply";
import type { ILiveApplierDeps, TLiveRoute } from "@/lib/live-events/apply";
import type { TLiveItem } from "@/lib/live-events/client";
import { compileFilter } from "@/lib/live-events/filter-match";
import { trackIssueService } from "@/lib/live-events/tracked-services";
import type { IssueService } from "@/services/issue";
import { IssueStore } from "@/store/issue/issue.store";
import { ProjectIssues } from "@/store/issue/project";

export const PROJECT = "project-1";
export const ME = "user-me";
export const OTHER = "user-other";

type TDisplay = { group_by?: string | null; sub_group_by?: string | null; order_by?: string; sub_issue?: boolean };
type TParams = { per_page: number; page: number; groupId?: string; subGroupId?: string };

const GROUP_FIELDS: Record<string, keyof TIssue> = {
  state: "state_id",
  priority: "priority",
  labels: "label_ids",
  assignees: "assignee_ids",
};

export const groupsOf = (issue: TIssue, groupBy: string): string[] => {
  const value = issue[GROUP_FIELDS[groupBy]] as string | string[] | null;
  if (Array.isArray(value)) return value.length > 0 ? value : ["None"];
  return [value ?? "None"];
};

export const makeIssue = (id: string, data: Partial<TIssue> = {}): TIssue =>
  ({
    id,
    project_id: PROJECT,
    name: id,
    state_id: "todo",
    priority: "none",
    sort_order: Number(id.replace(/\D/g, "")) || 0,
    label_ids: [],
    assignee_ids: [],
    module_ids: [],
    cycle_id: null,
    parent_id: null,
    archived_at: null,
    created_by: OTHER,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...data,
  }) as TIssue;

const PRIORITIES = ["urgent", "high", "medium", "low", "none"];

const LIST_FIELDS = ["label_ids", "assignee_ids", "module_ids"] as const;
const hasListValues = (groupBy?: string | null) =>
  !!groupBy && LIST_FIELDS.some((field) => field === GROUP_FIELDS[groupBy]);

/**
 * The total of a grouped answer. With groups by several values the API counts the distinct pairs of a work item and
 * its position in a group, which is neither the number of work items nor of cards.
 */
const countBoard = (issues: TIssue[], { group_by: groupBy, sub_group_by: subGroupBy }: TDisplay): number => {
  if (!groupBy || !(hasListValues(groupBy) || hasListValues(subGroupBy))) return issues.length;
  const sizes = new Map<string, number>();
  const pairs = new Set<string>();
  for (const issue of issues)
    for (const group of groupsOf(issue, groupBy))
      for (const lane of subGroupBy ? groupsOf(issue, subGroupBy) : [""]) {
        const position = (sizes.get(`${group}_${lane}`) ?? 0) + 1;
        sizes.set(`${group}_${lane}`, position);
        pairs.add(`${issue.id} ${position}`);
      }
  return pairs.size;
};

/** The API sets the property a grouped answer is grouped by to the groups whose loaded page holds the work item. */
const truncate = (results: Record<string, unknown>, groupBy: string, subGroupBy?: string | null) => {
  type TLane = { results: TIssue[] | Record<string, TLane> };
  const cards: { issue: TIssue; group: string; lane?: string }[] = [];
  for (const [group, { results: inGroup }] of Object.entries(results as Record<string, TLane>)) {
    if (Array.isArray(inGroup)) inGroup.forEach((issue) => cards.push({ issue, group }));
    else
      for (const [lane, { results: inLane }] of Object.entries(inGroup))
        (inLane as TIssue[]).forEach((issue) => cards.push({ issue, group, lane }));
  }
  for (const [by, key] of [
    [groupBy, "group"],
    [subGroupBy, "lane"],
  ] as const) {
    if (!by || !hasListValues(by)) continue;
    const seen = new Map<string, Set<string>>();
    for (const card of cards) seen.set(card.issue.id, (seen.get(card.issue.id) ?? new Set()).add(card[key]!));
    for (const { issue } of cards)
      Object.assign(issue, { [GROUP_FIELDS[by]]: [...seen.get(issue.id)!].filter((group) => group !== "None") });
  }
};

/** `count` work items p1..pN in a state */
export const makeIssues = (prefix: string, count: number, data: Partial<TIssue> = {}): TIssue[] =>
  Array.from({ length: count }, (_, index) => makeIssue(`${prefix}${index + 1}`, data));

/** The list and per-item endpoints, over an in-memory table. Shapes follow plane/utils/paginator.py. */
export class FakeServer {
  issues = new Map<string, TIssue>();
  listCalls: TParams[] = [];
  retrieveCalls: string[][] = [];
  /** when set, list answers (read when the request arrives) are held until release() */
  private gates: (() => void)[] | undefined;

  constructor(
    issues: TIssue[],
    private display: TDisplay,
    private scope: (issue: TIssue) => boolean = () => true
  ) {
    issues.forEach((issue) => this.issues.set(issue.id, issue));
  }

  set(id: string, data: Partial<TIssue>) {
    this.issues.set(id, { ...(this.issues.get(id) ?? makeIssue(id)), ...data });
  }

  hold() {
    this.gates = [];
  }
  release() {
    this.gates?.forEach((open) => open());
    this.gates = undefined;
  }

  /** like order_issue_queryset and the paginators: empty values last, and the newest first among equal ones */
  private compare(a: TIssue, b: TIssue): number {
    const orderBy = this.display.order_by;
    if (orderBy === "-priority") return PRIORITIES.indexOf(a.priority!) - PRIORITIES.indexOf(b.priority!);
    if (orderBy === "target_date") return (a.target_date ?? "9999").localeCompare(b.target_date ?? "9999");
    return a.sort_order - b.sort_order;
  }

  visible(): TIssue[] {
    return [...this.issues.values()]
      .filter((issue) => !issue.archived_at && this.scope(issue))
      .filter((issue) => this.display.sub_issue !== false || !issue.parent_id)
      .sort((a, b) => this.compare(a, b) || Date.parse(b.created_at) - Date.parse(a.created_at));
  }

  private respond(params: TParams): TIssuesResponse {
    const { group_by: groupBy, sub_group_by: subGroupBy } = this.display;
    const { per_page: size, page } = params;
    const visible = this.visible();
    const slice = (issues: TIssue[]) => structuredClone(issues.slice(page * size, (page + 1) * size));
    const base = { prev_cursor: "", next_cursor: "", total_count: countBoard(visible, this.display) };
    const flat = (issues: TIssue[]) =>
      ({
        ...base,
        total_count: issues.length,
        next_page_results: issues.length > (page + 1) * size,
        results: slice(issues),
      }) as unknown as TIssuesResponse;

    if (!groupBy) return flat(visible);
    if (params.groupId)
      return flat(
        visible.filter(
          (issue) =>
            groupsOf(issue, groupBy).includes(params.groupId!) &&
            (!params.subGroupId || groupsOf(issue, subGroupBy!).includes(params.subGroupId))
        )
      );
    if (visible.length === 0) return { ...base, next_page_results: false, results: {} } as unknown as TIssuesResponse;

    const results: Record<string, unknown> = {};
    for (const group of new Set(["todo", "doing", "done", ...visible.flatMap((issue) => groupsOf(issue, groupBy))])) {
      const inGroup = visible.filter((issue) => groupsOf(issue, groupBy).includes(group));
      if (!subGroupBy) {
        results[group] = { results: slice(inGroup), total_results: inGroup.length };
        continue;
      }
      const lanes: Record<string, unknown> = {};
      for (const lane of new Set(inGroup.flatMap((issue) => groupsOf(issue, subGroupBy)))) {
        const inLane = inGroup.filter((issue) => groupsOf(issue, subGroupBy).includes(lane));
        lanes[lane] = { results: slice(inLane), total_results: inLane.length };
      }
      results[group] = { results: lanes, total_results: inGroup.length };
    }
    truncate(results, groupBy, subGroupBy);
    return { ...base, next_page_results: false, results } as unknown as TIssuesResponse;
  }

  service = {
    getIssues: vi.fn(async (_slug: string, _projectId: string, params: TParams, _config?: { signal: AbortSignal }) => {
      this.listCalls.push(params);
      const response = this.respond(params);
      if (this.gates) await new Promise<void>((resolve) => this.gates!.push(resolve));
      return response;
    }),
    retrieveIssues: vi.fn(
      async (_slug: string, _projectId: string, ids: string[], _options?: { skip_visit?: boolean }) => {
        this.retrieveCalls.push(ids);
        return structuredClone(
          ids.flatMap((id) => {
            const issue = this.issues.get(id);
            return issue && !issue.archived_at ? [issue] : [];
          })
        );
      }
    ),
    patchIssue: vi.fn(async (_slug: string, _projectId: string, id: string, data: Partial<TIssue>) => {
      if (!this.issues.has(id) || this.issues.get(id)?.archived_at) throw { error: "Issue not found" };
      this.set(id, data);
    }),
    deleteIssue: vi.fn(async (_slug: string, _projectId: string, id: string) => {
      this.issues.delete(id);
    }),
    createIssue: vi.fn(async (_slug: string, _projectId: string, data: Partial<TIssue>) => {
      const issue = makeIssue(data.id ?? "created", data);
      this.issues.set(issue.id, issue);
      return structuredClone(issue);
    }),
  };
}

type TStoreOptions = { display?: TDisplay; issues?: TIssue[]; layout?: string; filter?: unknown; route?: TLiveRoute };

/** A real project list store (kanban by state unless told otherwise) with a live applier, over a fake server. */
export const makeBoard = (options: TStoreOptions = {}) => {
  const display: TDisplay = { group_by: "state", sub_issue: true, order_by: "sort_order", ...options.display };
  const route: TLiveRoute = { ...options.route };
  const matches = options.filter ? compileFilter(options.filter, () => undefined) : undefined;
  const server = new FakeServer(
    options.issues ?? [],
    display,
    (issue) =>
      (!route.cycleId || issue.cycle_id === route.cycleId) &&
      (!route.moduleId || issue.module_ids!.includes(route.moduleId)) &&
      (!matches || matches(issue))
  );
  const issueMap = new IssueStore();
  const filterStore = {
    issueFilters: { displayFilters: { layout: options.layout ?? "kanban", ...display }, richFilters: options.filter },
    getFilterParams: (
      pagination: IssuePaginationOptions,
      _projectId: string,
      cursor: string | undefined,
      groupId: string | undefined,
      subGroupId: string | undefined
    ) => ({
      per_page: pagination.perPageCount,
      page: cursor ? Number(cursor.split(":")[1]) : 0,
      groupId,
      subGroupId,
    }),
  };
  const rootIssueStore = {
    issues: issueMap,
    stateMap: {},
    issueDetail: { relation: { extractRelationsFromIssues: () => {} } },
    rootStore: {
      router: { projectId: PROJECT },
      state: { stateMap: {} },
      projectRoot: { project: { fetchProjectDetails: () => {} } },
    },
  };
  type TArgs = ConstructorParameters<typeof ProjectIssues>;
  const store = new ProjectIssues(rootIssueStore as unknown as TArgs[0], filterStore as unknown as TArgs[1]);
  // tracked like the store's own service
  Object.assign(store, { issueService: trackIssueService({ ...server.service } as unknown as IssueService) });

  const issueDetail = { peekIssue: undefined as unknown, setPeekIssue: () => {}, fetchIssue: async () => {} };
  const deps = {
    workspaceSlug: "ws",
    projectId: PROJECT,
    getRoute: () => route,
    getCurrentUserId: () => ME,
    issueMap,
    projectIssues: store,
    cycleIssues: store,
    moduleIssues: store,
    viewIssues: store,
    archivedIssues: store,
    projectInbox: { inboxIssues: {}, inboxIssueIds: [] },
    getStateGroup: () => undefined,
    getFilterExpression: () => options.filter,
    issueDetail,
    onIssueMissingFromPeek: () => {},
    refreshProjectMetadata: async () => {},
  } as unknown as ILiveApplierDeps;
  const applier = new LiveWorkItemsApplier(deps);
  Object.assign(applier, { issueService: server.service });

  const load = (perPageCount = 30) =>
    store.fetchIssues("ws", PROJECT, "init-loader", { canGroup: true, perPageCount } as IssuePaginationOptions);

  return {
    server,
    store,
    issueMap,
    applier,
    deps,
    route,
    load,
    ids: (groupId?: string, subGroupId?: string) => [...(store.getIssueIds(groupId, subGroupId) ?? [])],
    counts: () => ({ ...store.groupedIssueCount }),
    /** the counts a user who loads the page now would see */
    serverCounts: () => countOnServer(server, display),
    emit: (ids: string | string[], change: Partial<Omit<TLiveItem, "issue_id">> = {}) =>
      applier.handle({
        type: "events",
        project_id: PROJECT,
        items: [ids].flat().map((issue_id) => ({
          issue_id,
          kinds: ["issue"],
          verbs: ["updated"],
          actor_ids: [OTHER],
          ...change,
        })),
      }),
    resync: () => applier.handle({ type: "resync", project_id: PROJECT }),
  };
};

const countOnServer = (server: FakeServer, display: TDisplay): Record<string, number> => {
  const visible = server.visible();
  const counts: Record<string, number> = { "All Issues": countBoard(visible, display) };
  const bump = (key: string) => (counts[key] = (counts[key] ?? 0) + 1);
  for (const issue of visible) {
    if (!display.group_by) continue;
    for (const group of groupsOf(issue, display.group_by)) {
      bump(group);
      if (display.sub_group_by) for (const lane of groupsOf(issue, display.sub_group_by)) bump(`${group}_${lane}`);
    }
  }
  return counts;
};

/** counts without the empty groups, to compare a store with the server */
export const nonEmpty = (counts: Record<string, number>) =>
  Object.fromEntries(Object.entries(counts).filter(([, count]) => count !== 0));
