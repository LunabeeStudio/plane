/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/**
 * The live side of a work item list store: changes applied to its lists and counts, and refetches in place.
 * It is kept out of BaseIssuesStore, which upstream changes often. The store calls patch and the methods that
 * start with "on" or "take"; the live applier calls the rest through `store.live`.
 *
 * A list with more pages always holds the first rows of the server's list, without a gap: the next page is asked for
 * by the number of loaded rows. A card that ends up last in such a list may belong further down, after rows that are
 * not loaded. If a colleague moved it, it leaves the list (its page brings it back). If the user moved it, it stays
 * where the user put it, but it is not counted as a loaded row until a page brings it.
 */

import { clone, concat, get, isEqual, pull, set, uniq, update, omit } from "lodash-es";
import { runInAction, toJS } from "mobx";
// plane imports
import { ALL_ISSUES } from "@plane/constants";
import type { IssuePaginationOptions, TGroupedIssues, TIssue } from "@plane/types";
// store
import { EIssueGroupedAction } from "@/store/issue/helpers/base-issues.store";
import type { BaseIssuesStore } from "@/store/issue/helpers/base-issues.store";
import { getGroupKey } from "@/store/issue/helpers/base-issues-utils";
// local imports
import { isLiveInUse, issueSyncQueue } from "./issue-sync-queue";
import { LOCAL_QUIET_MS, REQUEST_LIMIT_MS, localEdits, withLimit } from "./local-edits";

/** the most work items per group the list endpoints return in one page */
const MAX_PER_PAGE = 1000;

/** the properties with several values, by which a work item is in several groups */
const LIST_VALUE_KEYS = new Set<keyof TIssue | undefined>(["label_ids", "assignee_ids", "module_ids"]);

/** the orders the client sorts by exactly like the server; the others depend on names, or the server ignores them */
const EXACT_ORDER_KEYS = new Set<keyof TIssue | undefined>([
  "sort_order",
  "created_at",
  "updated_at",
  "priority",
  "start_date",
  "target_date",
]);

/** fields that never change the lists */
const TEXT_KEYS = ["name", "description_html"];

/** an event may come this long after its change, so a page loaded that long before it may not hold the change */
const PAGE_RACE_MS = 5000;

/** a failed edit that the queue has reverted already; `cause` is the error of the request */
export class RevertedError extends Error {
  constructor(cause: unknown) {
    super("The edit was reverted", { cause });
  }
}

/** what applyChange tells: whether the lists and counts are right now, or have to be read again */
export type TApplied =
  | "exact"
  /** they may be right: read them again once for this place of the work item */
  | "check"
  | "wrong";

type TPath = string[];

const toKey = ([groupId, subGroupId]: TPath) => getGroupKey(groupId, subGroupId);
const hasPath = (paths: TPath[], path: TPath) => paths.some((other) => toKey(other) === toKey(path));
const hasGroup = (paths: TPath[], groupId: string) => paths.some((path) => path[0] === groupId);

/** a live refetch: the local edit counter when it started, and the pagination options to keep afterwards */
type TRefetch = {
  startSeq: number;
  stale: boolean;
  superseded: boolean;
  paginationOptions: IssuePaginationOptions | undefined;
};

export class LiveList {
  private store: BaseIssuesStore;
  // the refetch armed for the next clear(), and the one whose response is awaited
  private armed: TRefetch | undefined;
  private active: TRefetch | undefined;
  private pending: Promise<unknown> | undefined;
  // the user's own cards that are perhaps not among the first rows
  private ownLoose = new Set<string>();
  // the cards moved by the changes that are being applied (see trim)
  private moved = new Set<string>();
  // next pages: when the running ones started, when the last one came, when live changes were last applied
  private pageStarts = new Map<string, { at: number; seq: number }>();
  private lastPageAt = -Infinity;
  private lastChangeAt = -Infinity;
  /** set by the live applier: reads the lists again soon. Returns false when the list is not one it can refresh. */
  requestRefresh: (() => boolean) | undefined;

  constructor(store: BaseIssuesStore) {
    this.store = store;
  }

  // ---- refetch in place ----

  /**
   * a live refetch (full refresh after an overflow, a "*" event or a resync).
   *
   * `run` is the store's fetchIssuesWithExistingPagination. Unlike a plain call, the board stays on screen
   * while the request runs (the first clear() only aborts older requests), and the response is dropped ("stale")
   * when the user edited the board or loaded a next page meanwhile, or an edit is still in flight. It does not
   * start at all while an edit or a next page is in flight, or within LOCAL_QUIET_MS of the last edit ("busy").
   * In both cases the caller retries later.
   *
   * The lists are fetched from their first page, so the page size is raised to what is already loaded: the user
   * keeps the pages loaded by scrolling, and the scroll position with them.
   */
  async refetch(run: () => Promise<unknown>): Promise<"applied" | "stale" | "busy"> {
    const { store } = this;
    if (this.isPageLoading() || localEdits.anyInFlight() || localEdits.msSinceLastEdit() < LOCAL_QUIET_MS)
      return "busy";
    const { paginationOptions } = store;
    const token: TRefetch = { startSeq: localEdits.seq(), stale: false, superseded: false, paginationOptions };
    this.armed = token;
    // `run` reads the options synchronously, and its reactions run once they are restored
    const request = runInAction(() => {
      if (paginationOptions) store.paginationOptions = this.withLoadedRows(paginationOptions);
      try {
        return run();
      } finally {
        store.paginationOptions = paginationOptions;
      }
    });
    const pending = withLimit(request);
    // fetchIssues calls clear() synchronously; if it did not (no pagination options yet), disarm
    if (this.armed === token) this.armed = undefined;
    this.pending = pending;
    try {
      await pending;
    } catch (error) {
      // no answer: abort it, so that none comes later
      if (this.active === token) store.controller.abort();
      // aborted by a newer load of the list, which brings newer data
      if (!token.superseded) throw error;
    } finally {
      if (this.active === token) this.active = undefined;
      if (this.pending === pending) this.pending = undefined;
    }
    return token.stale ? "stale" : "applied";
  }

  /**
   * Resolves once no refetch is running. A newer read applied before the refetch's answer arrives would be
   * overwritten by that older snapshot, so the live applier waits for it.
   */
  async settled(): Promise<void> {
    try {
      await this.pending;
    } catch {
      // reported by the caller of refetch
    }
  }

  /** Called by clear(). True for the clear at the start of a refetch, which keeps the lists on screen. */
  takesOverClear(): boolean {
    // any other fetch supersedes a running refetch (its request is aborted)
    if (this.active) this.active.superseded = true;
    this.active = this.armed;
    this.armed = undefined;
    return !!this.active;
  }

  /**
   * Called with the answer of every first page load: the refetch it belongs to, if any. The answer is a snapshot
   * from when the request was sent, so it is stale when the user has changed the board since.
   */
  takeAnswer(): TRefetch | undefined {
    const refetch = this.active;
    this.active = undefined;
    if (refetch && (refetch.startSeq !== localEdits.seq() || localEdits.anyInFlight())) refetch.stale = true;
    if (refetch?.stale) this.store.setLoader(undefined);
    else this.ownLoose.clear();
    return refetch;
  }

  // ---- next pages ----

  private isPageLoading(): boolean {
    return [...this.pageStarts].some(
      ([key, { at }]) => this.store.loader[key] === "pagination" && Date.now() - at < REQUEST_LIMIT_MS
    );
  }

  /** Called when a next page is requested. Returns how many rows at the end of the list are not to be counted. */
  onPageStart(groupId?: string, subGroupId?: string): number {
    this.pageStarts.set(getGroupKey(groupId, subGroupId), { at: Date.now(), seq: localEdits.seq() });
    const issueIds = this.store.getIssueIds(groupId, subGroupId) ?? [];
    let count = 0;
    while (count < issueIds.length && this.ownLoose.has(issueIds[issueIds.length - 1 - count])) count++;
    return count;
  }

  /**
   * Called when a next page is added. The answer of a running refetch would not hold it. The page itself may not fit
   * the loaded rows, or hold an old state, when something changed while it was loading or shortly before.
   *
   * Returns false when the page brought no new row: the loaded rows have a gap then, and the visible loader would ask
   * for the same page again at once, which also keeps the refetch that repairs the list waiting. No more pages are
   * asked for until that refetch has run.
   */
  onNextPage(issues: TIssue[], groupId?: string, subGroupId?: string): boolean {
    if (this.active) this.active.stale = true;
    const listed = new Set(this.store.getIssueIds(groupId, subGroupId));
    const isNew = ({ id }: TIssue) => !listed.has(id) || this.ownLoose.has(id);
    const canGoOn = !isLiveInUse() || issues.some(isNew) || !this.requestRefresh?.();
    issues.forEach(({ id }) => this.ownLoose.delete(id));
    const key = getGroupKey(groupId, subGroupId);
    const start = this.pageStarts.get(key);
    this.pageStarts.delete(key);
    this.lastPageAt = Date.now();
    if (!start) return canGoOn;
    const isLate = Date.now() - start.at >= REQUEST_LIMIT_MS;
    const isEdited = localEdits.anyInFlight() || localEdits.seq() !== start.seq;
    if (isLate || isEdited || this.lastChangeAt >= start.at - PAGE_RACE_MS) this.requestRefresh?.();
    return canGoOn;
  }

  /** Called when live changes that can move work items are applied; the first event came at `since`. */
  noteChanges(since: number) {
    this.lastChangeAt = Date.now();
    if (this.lastPageAt >= since - PAGE_RACE_MS) this.requestRefresh?.();
  }

  // ---- the user's own edits ----

  /** Sends an edit. While live updates are in use, one at a time per work item, and the queue reverts a failed one. */
  async patch(workspaceSlug: string, projectId: string, issueId: string, data: Partial<TIssue>, before?: TIssue) {
    const send = (payload: Partial<TIssue>) =>
      this.store.issueService.patchIssue(workspaceSlug, projectId, issueId, payload);
    if (!issueSyncQueue.shouldQueue(issueId)) {
      await issueSyncQueue.sendDirect(issueId, () => send(data));
      return;
    }
    const rollback = (revert: Partial<TIssue>) => this.rollback(issueId, revert);
    try {
      await issueSyncQueue.enqueue({ issueId, data, confirmedBase: before, send, rollback });
    } catch (error) {
      // the before state of the caller may never have reached the server
      throw new RevertedError(error);
    }
  }

  /** Called before every change of the lists by the user. */
  onLocalChange(issueId: string, updates: unknown[], issue: TIssue | undefined, before: TIssue | undefined) {
    localEdits.touch(issueId);
    if (!isLiveInUse()) return;
    if (updates.length > 0) this.ownLoose.add(issueId);
    const isUncertain = updates.length > 0 && (this.hasListValueGroups() || !this.hasExactOrder());
    // A work item that is not listed may be counted (a page that is not loaded) or not (a hidden sub work item, one
    // that a colleague has archived). The store does not tell these apart, and its counts may be wrong now.
    const isUnlisted = !!before && !this.isListed(issueId) && !isEqual(omit(issue, TEXT_KEYS), omit(before, TEXT_KEYS));
    // the refresh waits until the edits have settled
    if (isUncertain || isUnlisted) this.requestRefresh?.();
  }

  /** The pagination options with a page as large as the longest loaded list, if that is more than one page. */
  private withLoadedRows(options: IssuePaginationOptions): IssuePaginationOptions {
    const longest = Math.max(0, ...this.getLoadedLists().map(({ issueIds }) => issueIds.length));
    const perPageCount = Math.max(options.perPageCount, Math.min(longest, MAX_PER_PAGE));
    return { ...options, perPageCount };
  }

  // ---- lists and counts ----

  /** Every loaded list of the current grouping, with its path in groupedIssueIds. */
  private getLoadedLists(): { path: TPath; issueIds: string[] }[] {
    const lists: { path: TPath; issueIds: string[] }[] = [];
    for (const [groupId, group] of Object.entries(this.store.groupedIssueIds ?? {})) {
      if (Array.isArray(group)) lists.push({ path: [groupId], issueIds: group });
      else
        for (const [subGroupId, issueIds] of Object.entries((group ?? {}) as TGroupedIssues))
          lists.push({ path: [groupId, subGroupId], issueIds });
    }
    return lists;
  }

  private getListedPaths(issueId: string): TPath[] {
    return this.getLoadedLists()
      .filter(({ issueIds }) => issueIds.includes(issueId))
      .map(({ path }) => path);
  }

  isListed(issueId: string): boolean {
    return this.getListedPaths(issueId).length > 0;
  }

  /** The lists the work item belongs to under the current grouping. */
  private getIssuePaths(issue: TIssue): TPath[] {
    return this.store.getUpdateDetails(issue, undefined, EIssueGroupedAction.ADD).map(({ path }) => path);
  }

  /** True when the list holds every work item the server counted in it. */
  private isListComplete(path: TPath): boolean {
    const { groupedIssueCount, groupedIssueIds } = this.store;
    const [groupId, subGroupId] = path;
    const total = groupedIssueCount[ALL_ISSUES];
    if (total === undefined) return false;
    // with swimlanes the server drops work items of a group it does not know, so a missing group may not be empty
    if (subGroupId && total !== 0 && groupedIssueCount[groupId] === undefined) return false;
    const issueIds: unknown = get(groupedIssueIds, path);
    // the server leaves empty lists out of its answer
    const count = groupedIssueCount[toKey(path)] ?? 0;
    return count === (Array.isArray(issueIds) ? issueIds.length : 0);
  }

  /** True when every work item the server counted is loaded: one that is not listed is certainly not counted. */
  isFullyLoaded(): boolean {
    return (
      this.store.groupedIssueCount[ALL_ISSUES] !== undefined &&
      this.getLoadedLists().every(({ path }) => this.isListComplete(path))
    );
  }

  /** True when a work item can be in several groups (labels, assignees, modules). */
  hasListValueGroups(): boolean {
    return LIST_VALUE_KEYS.has(this.store.issueGroupKey) || LIST_VALUE_KEYS.has(this.store.issueSubGroupKey);
  }

  private hasExactOrder(): boolean {
    return EXACT_ORDER_KEYS.has(this.store.orderByKey);
  }

  /**
   * Whether the display options let the work item be in this list: sub work items can be hidden, and the calendar
   * holds a range of dates.
   */
  isListable(issue: TIssue): boolean {
    const { issueFilterStore, paginationOptions } = this.store;
    if (issue.parent_id && issueFilterStore.issueFilters?.displayFilters?.sub_issue === false) return false;
    const { after, before } = paginationOptions ?? {};
    if (!after || !before) return true;
    const date = issue.target_date?.slice(0, 10);
    return !!date && date >= after && date <= before;
  }

  /** Changes when the work item moves to another list, or (roughly) to another position in its list. */
  getSignature(issue: TIssue): string {
    const { orderByKey } = this.store;
    return JSON.stringify([this.getIssuePaths(issue), orderByKey ? issue[orderByKey] : undefined]);
  }

  /**
   * Applies a change read from the server to the lists: no `after` removes the work item, otherwise it goes to the
   * lists it belongs to. `before` is its last known state. `canMove` tells that the change may be one of groups.
   *
   * The counts come from the server and include work items on pages that are not loaded, so a count changes only
   * when it is certain that the work item was, or was not, part of it. Otherwise the caller refetches the list.
   * Call trim() after the last change of a batch.
   */
  applyChange(issueId: string, before: TIssue | undefined, after: TIssue | undefined, canMove: boolean): TApplied {
    const { store } = this;
    const listed = this.getListedPaths(issueId);
    const isListed = listed.length > 0;
    const isComplete = this.isFullyLoaded();
    const hasListValues = this.hasListValueGroups();
    const target = after ? this.getIssuePaths(after) : [];
    let previous: TPath[] = [];
    let next = target;
    let isCertain = isComplete;
    if (isListed) {
      // the last known state tells every list it was counted in, also the ones where it is not loaded, unless it
      // disagrees with where the work item is listed
      const known = before ? this.getIssuePaths(before) : [];
      isCertain = listed.every((path) => hasPath(known, path));
      previous = isCertain ? known : listed;
      if (hasListValues && !isComplete) {
        // the server's grouped answer names only the groups whose loaded page holds the work item, so `before` may
        // lack a group: one that seems new may be counted already, and one that is gone may still be counted
        next = target.filter((path) => hasPath(previous, path) || this.isListComplete(path));
        if (canMove || next.length < target.length) isCertain = false;
      }
    } else {
      // not listed: certainly not counted only where everything is loaded
      next = target.filter((path) => this.isListComplete(path));
      if (next.length < target.length) isCertain = false;
    }

    const added = next.filter((path) => !hasPath(previous, path));
    const removed = previous.filter((path) => !hasPath(next, path));
    // with groups by several values, the server's total of the board is neither the number of work items nor the
    // number of cards (it depends on their positions), so it can only be read again
    if (hasListValues && added.length + removed.length > 0) isCertain = false;

    const changes = new Map<string, number>();
    added.forEach((path) => changes.set(toKey(path), 1));
    removed.forEach((path) => changes.set(toKey(path), -1));
    // the total of a swimlane group: the work item counts once, whatever the number of its lists in the group
    const now = isListed ? target : next;
    for (const [groupId, subGroupId] of [...added, ...removed]) {
      if (!subGroupId) continue;
      const change = Number(hasGroup(now, groupId)) - Number(hasGroup(previous, groupId));
      const isGroupComplete = this.getLoadedLists().every(
        ({ path }) => path[0] !== groupId || this.isListComplete(path)
      );
      if (isListed || isGroupComplete) changes.set(groupId, change);
    }
    // the total of the board; already set above when the list is not grouped
    if (store.issueGroupKey && (isListed || isComplete))
      changes.set(ALL_ISSUES, Number(now.length > 0) - Number(previous.length > 0));

    const incomplete = next.filter((path) => !this.isListComplete(path));
    const { orderByKey } = store;
    let isMoved =
      added.length > 0 ||
      (!!before && !!after && !!orderByKey && !isEqual(toJS(before[orderByKey]), toJS(after[orderByKey])));
    runInAction(() => {
      for (const path of removed)
        update(store, ["groupedIssueIds", ...path], (issueIds: string[] = []) => pull(issueIds, issueId));
      for (const path of added)
        update(store, ["groupedIssueIds", ...path], (issueIds: string[] = []) =>
          store.issuesSortWithOrderBy(uniq(concat(issueIds, issueId)), store.orderBy)
        );
      // always sorted again: the issue map, and so `before`, may have the new order already (an open peek)
      for (const path of listed.filter((item) => hasPath(next, item))) {
        const issueIds = get(store.groupedIssueIds, path) as string[];
        const sorted = store.issuesSortWithOrderBy(issueIds, store.orderBy);
        if (isEqual([...sorted], [...issueIds])) continue;
        set(store, ["groupedIssueIds", ...path], sorted);
        if (!this.ownLoose.has(issueId)) isMoved = true;
      }
      for (const [key, change] of changes)
        if (change !== 0) set(store.groupedIssueCount, [key], (store.groupedIssueCount[key] ?? 0) + change);
    });
    if (isMoved) {
      this.ownLoose.delete(issueId);
      this.moved.add(issueId);
      if (incomplete.length > 0 && !this.hasExactOrder()) isCertain = false;
      // the server's total of the board (see above) depends on the positions too
      if (hasListValues) isCertain = false;
    }
    if (!isCertain) return hasListValues && after ? "check" : "wrong";
    // the last card may have moved down without a trace here, when an open peek has stored its new order already
    const isLast = (path: TPath) => (get(store.groupedIssueIds, path) as string[] | undefined)?.at(-1) === issueId;
    const mayHaveMoved = canMove && isListed && !isMoved && !this.ownLoose.has(issueId);
    return mayHaveMoved && incomplete.some(isLast) ? "check" : "exact";
  }

  /** Takes the cards that were moved to the end of a list with more pages out of it; they stay counted. */
  trim() {
    runInAction(() => {
      for (const { path, issueIds } of this.getLoadedLists()) {
        if (this.isListComplete(path)) continue;
        const dropped = new Set<string>();
        for (const id of [...issueIds].reverse()) {
          if (this.ownLoose.has(id)) continue;
          if (!this.moved.has(id)) break;
          dropped.add(id);
        }
        if (dropped.size > 0)
          set(
            this.store,
            ["groupedIssueIds", ...path],
            issueIds.filter((id) => !dropped.has(id))
          );
      }
    });
    this.moved.clear();
  }

  /** Puts fields of a work item back (the last confirmed server state after a failed PATCH) and regroups it. */
  rollback(issueId: string, revert: Partial<TIssue>) {
    const { issues } = this.store.rootIssueStore;
    const current = clone(issues.getIssueById(issueId));
    if (!current) return;
    runInAction(() => {
      issues.updateIssue(issueId, revert);
      this.store.updateIssueList({ ...current, ...revert } as TIssue, current);
    });
  }
}
