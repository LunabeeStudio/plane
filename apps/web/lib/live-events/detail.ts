/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/** The part of the live applier that refreshes an open work item: the peek, the full page and the intake pane. */

import { toJS } from "mobx";
import { cloneDeep, isEqual } from "lodash-es";
import type { TIssue } from "@plane/types";
// local imports
import { changeKey, hasCommentChange, isNotFoundError, shouldResetComments } from "./apply";
import type { ILiveApplierDeps } from "./apply";
import { localEdits } from "./local-edits";
import { unsavedInput } from "./unsaved-input";

export const PEEK_FETCH_THROTTLE_MS = 2000;

type TDetailHooks = {
  /** the intake item open in the intake pane */
  openIntakeIssueId: () => string | undefined;
  /** reads the work items again soon (the lists as well) */
  enqueue: (issueIds: string[], keys: string[]) => void;
  /** the same, after the user's edit has settled */
  deferLocal: (issueIds: string[], batch: Map<string, Set<string>>) => void;
  noteUnknownMetadata: (issues: (TIssue | undefined)[]) => void;
};

export class LiveDetail {
  private lastFetch = new Map<string, number>();
  private trailingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private stopListening: () => void;
  private disposed = false;
  private deps: ILiveApplierDeps;
  private hooks: TDetailHooks;

  constructor(deps: ILiveApplierDeps, hooks: TDetailHooks) {
    this.deps = deps;
    this.hooks = hooks;
    this.stopListening = unsavedInput.onReleased((id) => this.onInputReleased(id));
  }

  dispose() {
    this.disposed = true;
    this.stopListening();
    this.trailingTimers.forEach((timer) => clearTimeout(timer));
    this.trailingTimers.clear();
  }

  /** The work items open in a detail view: the peek, and the full-page detail route. */
  getOpenIssueIds(): string[] {
    const ids: string[] = [];
    const peek = this.deps.issueDetail.peekIssue;
    if (peek && peek.projectId === this.deps.projectId) ids.push(peek.issueId);
    const pageIssueId = this.deps.getPageIssueId?.();
    if (pageIssueId && !ids.includes(pageIssueId)) ids.push(pageIssueId);
    return ids;
  }

  async refreshOpenIssues(batch: Map<string, Set<string>>, deleted: Set<string>) {
    const refreshes: Promise<void>[] = [];
    for (const issueId of this.getOpenIssueIds()) {
      const kinds = batch.get(issueId);
      if (!kinds) continue;
      // the peek of a work item with an edit in flight is refreshed once it has settled
      if (localEdits.isInFlight(issueId)) {
        this.hooks.deferLocal([issueId], batch);
        continue;
      }
      if (deleted.has(issueId)) {
        // deleted: never fetchIssue on it
        this.closeOpenIssues([issueId]);
        continue;
      }
      refreshes.push(this.refreshIssueDetail(issueId, kinds));
    }
    await Promise.all(refreshes);
  }

  /**
   * The work items are gone or no longer visible: close the peek if it shows one of them, and say so once.
   * a full-page detail is not closed (it is a route); the toast tells the user.
   */
  closeOpenIssues(issueIds: string[]) {
    if (issueIds.length === 0) return;
    const peek = this.deps.issueDetail.peekIssue;
    if (peek && issueIds.includes(peek.issueId)) this.deps.issueDetail.setPeekIssue(undefined);
    this.deps.onIssueMissingFromPeek();
  }

  /** comments (on a comment event) and activity of the intake item open in the detail pane. */
  async refreshIntakeDetail(issueId: string, keys: Set<string> | undefined) {
    await this.refreshTimeline(issueId, keys ?? new Set<string>(), false);
  }

  private async refreshIssueDetail(issueId: string, kinds: Set<string>) {
    await this.refreshTimeline(issueId, kinds, this.throttledFetchIssue(issueId));
  }

  /** `fetchingIssue`: a fetchIssue is running, which brings the activity and the new comments itself. */
  private async refreshTimeline(issueId: string, kinds: Set<string>, fetchingIssue: boolean) {
    const { workspaceSlug, projectId, issueDetail } = this.deps;
    try {
      if (shouldResetComments(kinds)) await issueDetail.comment.refetchComments(workspaceSlug, projectId, issueId);
      else if (!fetchingIssue && hasCommentChange(kinds))
        await issueDetail.fetchComments(workspaceSlug, projectId, issueId, "mutate");
      if (this.disposed || fetchingIssue) return;
      await issueDetail.fetchActivities(workspaceSlug, projectId, issueId, "mutate");
    } catch (error) {
      console.error("live detail refresh failed", error);
    }
  }

  /** What fetchIssue replaces besides the work item itself. */
  private shownDetail(issueId: string) {
    const { link, attachment, reaction, subscription } = this.deps.issueDetail;
    return cloneDeep(
      toJS([
        link.getLinksByIssueId(issueId),
        attachment.getAttachmentsByIssueId(issueId),
        reaction.getReactionsByIssueId(issueId),
        subscription.getSubscriptionByIssueId(issueId),
      ])
    );
  }

  private fetchIssueDetail(issueId: string) {
    const { workspaceSlug, projectId, issueDetail } = this.deps;
    this.lastFetch.set(issueId, Date.now());
    const seq = localEdits.issueSeq(issueId);
    const shown = this.shownDetail(issueId);
    let isStale = false;
    // an answer the user's edits have overtaken is not written; the work item is read again after they settle
    const shouldApply = () => {
      if (this.disposed) return false;
      isStale =
        localEdits.isInFlight(issueId) ||
        localEdits.issueSeq(issueId) !== seq ||
        !isEqual(shown, this.shownDetail(issueId));
      return !isStale;
    };
    issueDetail
      .fetchIssue(workspaceSlug, projectId, issueId, shouldApply)
      .then(() => {
        if (this.disposed) return undefined;
        if (isStale) return this.hooks.deferLocal([issueId], new Map());
        // the refreshed detail may carry a label or state the stores do not know yet
        return this.hooks.noteUnknownMetadata([this.deps.issueMap.getIssueById(issueId)]);
      })
      .catch((error: unknown) => {
        // gone or no longer visible: close the peek, anything else is transient
        if (isNotFoundError(error) && this.getOpenIssueIds().includes(issueId)) this.closeOpenIssues([issueId]);
        else console.error("live detail fetch failed", error);
      });
  }

  /**
   * At most one fetchIssue per issue every PEEK_FETCH_THROTTLE_MS. Returns true when a fetch was started now;
   * otherwise a trailing fetch is scheduled and the caller refreshes comments and activities itself.
   */
  private throttledFetchIssue(issueId: string): boolean {
    const wait = (this.lastFetch.get(issueId) ?? -Infinity) + PEEK_FETCH_THROTTLE_MS - Date.now();
    if (wait <= 0) {
      this.fetchIssueDetail(issueId);
      return true;
    }
    if (!this.trailingTimers.has(issueId)) {
      const timer = setTimeout(() => {
        this.trailingTimers.delete(issueId);
        if (!this.getOpenIssueIds().includes(issueId)) return;
        this.fetchIssueDetail(issueId);
      }, wait);
      this.trailingTimers.set(issueId, timer);
    }
    return false;
  }

  /** The user's text is saved or given up: read what was skipped meanwhile. `id` is a work item or a comment. */
  private onInputReleased(id: string) {
    const intakeId = this.hooks.openIntakeIssueId();
    const openIds = [...this.getOpenIssueIds(), ...(intakeId ? [intakeId] : [])];
    if (openIds.includes(id)) this.hooks.enqueue([id], [changeKey("issue", "updated")]);
    const issueId = openIds.find((openId) => this.deps.issueDetail.comment.getCommentsByIssueId(openId)?.includes(id));
    if (issueId) void this.refreshTimeline(issueId, new Set([changeKey("comment", "updated")]), false);
  }
}
