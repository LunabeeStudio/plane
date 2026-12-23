/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/**
 * The services of a work item list, with every request that changes work items counted as a local edit until it
 * settles (see local-edits.ts). patchIssue is left out: issueUpdate counts the edit itself, from the optimistic
 * update on.
 */

import type { TIssue } from "@plane/types";
import type { IssueService, IssueArchiveService } from "@/services/issue";
import type { ModuleService } from "@/services/module.service";
import { localEdits } from "./local-edits";

/** Which work items a call of a method changes. */
type TChanges<T> = {
  [K in keyof T]?: T[K] extends (...args: infer A) => Promise<unknown> ? (...args: A) => string | string[] : never;
};

export const track = <T extends object>(service: T, changes: TChanges<T>): T => {
  for (const name of Object.keys(changes) as (keyof T)[]) {
    const request = service[name] as (...args: unknown[]) => Promise<unknown>;
    const changedBy = changes[name] as (...args: unknown[]) => string | string[];
    service[name] = ((...args: unknown[]) =>
      localEdits.during(changedBy(...args), request.apply(service, args))) as T[keyof T];
  }
  return service;
};

/** a work item that is being created: its id is not known yet, except the temporary one of a quick add */
export const NEW_ISSUE = "new-work-item";

export const trackIssueService = (service: IssueService) =>
  track(service, {
    createIssue: (_slug, _projectId, data: Partial<TIssue>) => data.id ?? NEW_ISSUE,
    deleteIssue: (_slug, _projectId, issueId) => issueId,
    bulkDeleteIssues: (_slug, _projectId, data) => data.issue_ids,
    bulkArchiveIssues: (_slug, _projectId, data) => data.issue_ids,
    bulkOperations: (_slug, _projectId, data) => data.issue_ids,
    updateIssueDates: (_slug, _projectId, updates) => updates.map(({ id }) => id),
    addIssueToCycle: (_slug, _projectId, _cycleId, data) => data.issues,
    removeIssueFromCycle: (_slug, _projectId, _cycleId, issueId) => issueId,
  });

export const trackArchiveService = (service: IssueArchiveService) =>
  track(service, { archiveIssue: (_slug, _projectId, issueId) => issueId });

export const trackModuleService = (service: ModuleService) =>
  track(service, {
    addIssuesToModule: (_slug, _projectId, _moduleId, data) => data.issues,
    removeIssuesFromModuleBulk: (_slug, _projectId, _moduleId, issueIds) => issueIds,
    addModulesToIssue: (_slug, _projectId, issueId) => issueId,
  });
