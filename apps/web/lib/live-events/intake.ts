/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/** The intake (triage) list and the item open next to it. */

import { runInAction } from "mobx";
// plane imports
import type { TInboxIssue } from "@plane/types";
// services
import { InboxIssueService } from "@/services/inbox";
// local imports
import { isNotFoundError } from "./apply";
import type { ILiveApplierDeps } from "./apply";
import { FailedReads } from "./failed-reads";
import { startRead } from "./guarded-read";
import { localEdits, withLimit } from "./local-edits";
import { NEW_ISSUE } from "./tracked-services";

/** an intake list refresh (new intake items, full refreshes) waits this long, merged across a burst */
export const INTAKE_LIST_DEBOUNCE_MS = 1000;
/** the largest page the API returns */
const MAX_PAGE_SIZE = 1000;

const isIntakeKey = (key: string) => key.startsWith("intake:");

type TIntakeHooks = {
  /** reads the items again soon */
  enqueue: (issueIds: string[], keys: string[]) => void;
  /** the same, after the user's edit has settled */
  deferLocal: (issueIds: string[], batch: Map<string, Set<string>>) => void;
  /** comments and activity of the open item */
  refreshDetail: (issueId: string, keys: Set<string> | undefined) => Promise<void>;
};

export class LiveIntake {
  private inboxIssueService = new InboxIssueService();
  private listTimer: ReturnType<typeof setTimeout> | undefined;
  private isReadingList = false;
  private failedReads = new FailedReads();
  // the reads in the order they were sent: an answer must not replace the one of a later read
  private lastRead = 0;
  private itemReadAt = new Map<string, number>();
  private disposed = false;
  private deps: ILiveApplierDeps;
  private hooks: TIntakeHooks;

  constructor(deps: ILiveApplierDeps, hooks: TIntakeHooks) {
    this.deps = deps;
    this.hooks = hooks;
  }

  dispose() {
    this.disposed = true;
    if (this.listTimer) clearTimeout(this.listTimer);
    this.failedReads.dispose();
  }

  /** The intake store holds this project's list (it is loaded only while the intake route is or was open). */
  private isOnScreen(): boolean {
    return (
      !this.disposed &&
      !!this.deps.getRoute().intake &&
      this.deps.projectInbox.currentInboxProjectId === this.deps.projectId
    );
  }

  /** the intake item shown in the intake detail pane, while the intake route is on screen. */
  openIssueId(): string | undefined {
    if (!this.isOnScreen()) return undefined;
    return this.deps.getRoute().intakeIssueId || undefined;
  }

  /**
   * Known intake items are read one by one (status, snooze, duplicate, the work item fields) and merged into
   * the store, so they move between the open and closed tabs through the store's own filters. An event for
   * an intake item the list does not hold yet (a new submission) refreshes the list instead.
   */
  async refresh(batch: Map<string, Set<string>>) {
    if (!this.isOnScreen()) return;
    const known: string[] = [];
    for (const [id, keys] of batch) {
      if (this.deps.projectInbox.inboxIssues[id]) known.push(id);
      else if ([...keys].some(isIntakeKey)) this.scheduleList();
    }
    await Promise.all(known.map((id) => this.refreshItem(id, batch)));
  }

  private async refreshItem(id: string, batch: Map<string, Set<string>>) {
    const { workspaceSlug, projectId, projectInbox } = this.deps;
    const readAt = ++this.lastRead;
    const read = startRead();
    const keys = [...(batch.get(id) ?? [])];
    // the retry has to read the comments as well if this batch would have
    const readKey = `${id}:${keys.join()}`;
    try {
      const inboxIssue = await this.inboxIssueService.retrieve(workspaceSlug, projectId, id);
      this.failedReads.succeeded(readKey);
      if (!this.isOnScreen()) return;
      // the user edited it since the read started: read it again after the edit has settled
      if (read.isStale(id)) return this.hooks.deferLocal([id], batch);
      this.write([inboxIssue], readAt);
    } catch (error) {
      if (!this.isOnScreen()) return;
      if (!isNotFoundError(error)) {
        console.error("live intake item refresh failed", error);
        this.failedReads.failed(readKey, () => this.hooks.enqueue([id], keys));
        return;
      }
      // deleted, or no longer an intake item: it leaves the list
      runInAction(() => {
        projectInbox.inboxIssueIds = projectInbox.inboxIssueIds.filter((value) => value !== id);
        delete projectInbox.inboxIssues[id];
      });
      return;
    }
    // the open detail pane also shows the item's comments and activity, which the intake read does not carry; they
    // are refetched like an open peek's (no fetchIssue: the item, name and description included, comes from the
    // intake read above)
    if (id === this.openIssueId()) await this.hooks.refreshDetail(id, batch.get(id));
  }

  /** Writes the items for which no later read has answered yet. */
  private write(items: TInboxIssue[], readAt: number) {
    const { workspaceSlug, projectId, projectInbox } = this.deps;
    const newest = items.filter(({ issue }) => (this.itemReadAt.get(issue.id) ?? 0) < readAt);
    newest.forEach(({ issue }) => this.itemReadAt.set(issue.id, readAt));
    runInAction(() => projectInbox.createOrUpdateInboxIssue(newest, workspaceSlug, projectId));
  }

  scheduleList(delay = INTAKE_LIST_DEBOUNCE_MS) {
    if (this.listTimer || !this.isOnScreen()) return;
    this.listTimer = setTimeout(() => {
      this.listTimer = undefined;
      void this.refreshList();
    }, delay);
  }

  /**
   * Reads the loaded pages again, in the background. The store's own fetchInboxIssues is for the user's actions: it
   * goes back to the first page, and shows a loader or an error page.
   */
  private async refreshList() {
    if (!this.isOnScreen()) return;
    const { workspaceSlug, projectId, projectInbox: inbox } = this.deps;
    const isBusy = () =>
      (inbox.loader !== undefined && inbox.loader !== "issue-loading") || localEdits.isInFlight(NEW_ISSUE);
    if (this.isReadingList || isBusy()) return this.scheduleList();
    // the user's own load has failed: there is no list to refresh
    const pagination = inbox.inboxIssuePaginationInfo;
    if (!pagination) return;

    const idsBefore = [...inbox.inboxIssueIds];
    const pages = Math.max(1, Math.ceil(idsBefore.length / inbox.PER_PAGE_COUNT));
    const size = Math.min(pages * inbox.PER_PAGE_COUNT, MAX_PAGE_SIZE);
    const query = inbox.inboxIssueQueryParams(inbox.inboxFilters, inbox.inboxSorting, size, `${size}:0:0`);
    const readAt = ++this.lastRead;
    const read = startRead();
    this.isReadingList = true;
    try {
      const { results, ...info } = await withLimit(this.inboxIssueService.list(workspaceSlug, projectId, query));
      this.failedReads.succeeded("list");
      if (!this.isOnScreen()) return;
      // the user loaded a page, another tab or filter, or created or deleted an item meanwhile
      const isChanged =
        inbox.inboxIssuePaginationInfo !== pagination || inbox.inboxIssueIds.join() !== idsBefore.join();
      if (isBusy() || isChanged) return this.scheduleList();

      const items = results ?? [];
      // an item with a local edit keeps its state and its place, the open one stays listed so that its pane stays open
      const isKept = (id: string) => read.isStale(id) || id === this.openIssueId();
      const ids = items.map(({ issue }) => issue.id).filter((id) => !read.isStale(id) || idsBefore.includes(id));
      idsBefore.forEach((id, index) => {
        if (isKept(id) && !ids.includes(id)) ids.splice(index, 0, id);
      });
      runInAction(() => {
        this.write(
          items.filter(({ issue }) => !read.isStale(issue.id)),
          readAt
        );
        inbox.inboxIssueIds = ids;
        // the next page the user scrolls to has the usual size
        const next_cursor = `${inbox.PER_PAGE_COUNT}:${size / inbox.PER_PAGE_COUNT}:0`;
        inbox.inboxIssuePaginationInfo = { ...info, next_cursor };
      });
      if (items.some(({ issue }) => read.isStale(issue.id)) || idsBefore.some(read.isStale)) this.scheduleList();
    } catch (error) {
      console.error("live intake list refresh failed", error);
      if (this.isOnScreen()) this.failedReads.failed("list", () => this.scheduleList(0));
    } finally {
      this.isReadingList = false;
    }
  }
}
