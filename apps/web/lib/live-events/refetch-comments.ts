/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { set, sortBy } from "lodash-es";
import { runInAction } from "mobx";
import type { IssueCommentService } from "@/services/issue";
import type { IIssueDetail } from "@/store/issue/issue-details/root.store";
import { startRead } from "./guarded-read";
import { unsavedInput } from "./unsaved-input";

/** Reads all comments of a work item again and replaces the shown ones in one step. */
export const refetchComments = async (
  { comment: store, commentReaction }: IIssueDetail,
  service: IssueCommentService,
  workspaceSlug: string,
  projectId: string,
  issueId: string
) => {
  const read = startRead();
  const idsBefore = new Set(store.getCommentsByIssueId(issueId));
  const comments = await service.getIssueComments(workspaceSlug, projectId, issueId, {});

  runInAction(() => {
    const currentIds = store.getCommentsByIssueId(issueId) ?? [];
    const fetchedIds = new Set(comments.map((comment) => comment.id));
    // without the comments the user deleted since the read started
    const fetched = comments.filter(({ id }) => currentIds.includes(id) || !idsBefore.has(id));
    // with the ones the user posted since then, and the one being edited even if it was deleted elsewhere
    const kept = currentIds.filter(
      (id) => !fetchedIds.has(id) && (!idsBefore.has(id) || unsavedInput.keepsRemoved(id))
    );
    fetched.forEach((comment) => {
      if (store.commentMap[comment.id] && read.isStale(comment.id)) return;
      commentReaction.applyCommentReactions(comment.id, comment.comment_reactions || []);
      set(store.commentMap, comment.id, comment);
    });
    set(
      store.comments,
      issueId,
      sortBy([...fetched.map(({ id }) => id), ...kept], (id) => new Date(store.commentMap[id]?.created_at).getTime())
    );
  });
};
