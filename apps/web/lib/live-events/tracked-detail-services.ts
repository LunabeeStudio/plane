/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/** The services of an open work item, tracked as the ones of the lists are (see tracked-services.ts). */

import type { InboxIssueService } from "@/services/inbox";
import type { IssueCommentService, IssueService } from "@/services/issue";
import { NEW_ISSUE, track } from "./tracked-services";

/** the intake list: a submission counts under NEW_ISSUE until it is created */
export const trackIntakeListService = (service: InboxIssueService) =>
  track(service, { create: () => NEW_ISSUE, destroy: (_slug, _projectId, issueId) => issueId });

export const trackIntakeItemService = (service: InboxIssueService) =>
  track(service, {
    update: (_slug, _projectId, issueId) => issueId,
    updateIssue: (_slug, _projectId, issueId) => issueId,
  });

export const trackPatchService = (service: IssueService) =>
  track(service, { patchIssue: (_slug, _projectId, issueId) => issueId });

export const trackSubscriptionService = (service: IssueService) =>
  track(service, {
    subscribeToIssueNotifications: (_slug, _projectId, issueId) => issueId,
    unsubscribeFromIssueNotifications: (_slug, _projectId, issueId) => issueId,
  });

export const trackCommentService = (service: IssueCommentService) =>
  track(service, { patchIssueComment: (_slug, _projectId, _issueId, commentId) => commentId });
