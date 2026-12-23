/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { useContext, useEffect, useRef, useState } from "react";
import { sortBy } from "lodash-es";
// hooks
import { useProject } from "@/hooks/store/use-project";
import { useUser } from "@/hooks/store/user";
import { StoreContext } from "@/lib/store-context";
import type { RootStore } from "@/store/root.store";
// local imports
import { COARSE_DEBOUNCE_MS, LiveWorkItemsApplier, listedIssueIds } from "./apply";
import { buildApplierDeps, useWorkItemUnavailableNotice } from "./applier-deps";
import { getLiveEventsClient } from "./client";
import type { TLiveEvent } from "./client";
import { refreshEstimateDefinitions } from "./metadata";

/**
 * at most this many projects are subscribed for a workspace view (the hub allows 100 per socket).
 * beyond it, the projects whose work items are in the view come first (pickWorkspaceViewProjects);
 * work items of projects left out still update on the next load.
 */
export const MAX_WORKSPACE_VIEW_PROJECTS = 50;

/** a change of the subscribed project set waits this long, so loading or paging a view does not churn */
export const PROJECT_SET_SETTLE_MS = 3000;

/**
 * the projects a workspace view subscribes to. Up to the cap, every joined project (sidebar order).
 * Beyond it, the joined projects whose work items are in the loaded view come first, then the rest in sidebar
 * order, so the projects the user is looking at are live.
 */
export const pickWorkspaceViewProjects = (joined: string[], present: Set<string>, max: number): string[] => {
  if (joined.length <= max) return joined;
  return [...joined.filter((id) => present.has(id)), ...joined.filter((id) => !present.has(id))].slice(0, max);
};

/**
 * One request at a time, shared by the per-project appliers of a view. A caller asks COARSE_DEBOUNCE_MS after
 * its event, so a request that has been running for longer may have been read before that event: the caller
 * still joins it, and `onStale` is called when it ends so that the view is read once more.
 */
export const shareRequest = (run: () => Promise<unknown>, onStale: () => void) => {
  let inflight: Promise<unknown> | undefined;
  let startedAt = 0;
  let stale = false;
  return () => {
    if (inflight) {
      if (performance.now() - startedAt >= COARSE_DEBOUNCE_MS) stale = true;
      return inflight;
    }
    startedAt = performance.now();
    stale = false;
    inflight = run().finally(() => {
      inflight = undefined;
      if (stale) onStale();
    });
    return inflight;
  };
};

/**
 * Refreshes the definitions a workspace view shows, after a resync of its projects. A refresh per project
 * would be 5 requests for each of up to MAX_WORKSPACE_VIEW_PROJECTS projects.
 *
 * States, cycles and modules have a workspace endpoint: one request each. The workspace endpoints of labels
 * and estimates are cached on the server for hours, and an edit does not always clear that cache, so these are
 * read per project, only for the projects whose labels or estimates are on screen (list or open peek).
 */
export const refreshViewMetadata = async (root: RootStore, workspaceSlug: string) => {
  const labelProjects = new Set<string>();
  const estimateProjects = new Set<string>();
  const ids = listedIssueIds(root.issue.workspaceIssues.groupedIssueIds);
  const peekId = root.issue.issueDetail.peekIssue?.issueId;
  if (peekId) ids.add(peekId);
  for (const id of ids) {
    const issue = root.issue.issues.getIssueById(id);
    if (!issue?.project_id) continue;
    if (issue.label_ids?.length) labelProjects.add(issue.project_id);
    if (issue.estimate_point) estimateProjects.add(issue.project_id);
  }
  await Promise.all([
    root.state.fetchWorkspaceStates(workspaceSlug),
    root.cycle.fetchWorkspaceCycles(workspaceSlug),
    root.module.fetchWorkspaceModules(workspaceSlug),
    ...[...labelProjects].map((projectId) => root.label.fetchProjectLabels(workspaceSlug, projectId)),
    ...[...estimateProjects].map((projectId) => refreshEstimateDefinitions(root, workspaceSlug, projectId)),
  ]);
};

/**
 * keeps a workspace view (all, assigned, created, subscribed, or a saved workspace view) live.
 *
 * The workspace views route is outside the project layout, so useLiveWorkItems is not mounted there. This
 * hook subscribes to the user's joined projects in one subscribe frame (subscribeMany) and runs one
 * LiveWorkItemsApplier per project: each one applies its project's events to the workspace issues store
 * (and to an open peek), with the view's filter evaluated per work item. The appliers share one
 * list refetch, so a full refresh or a coarse view over several projects costs one request. A resync reaches
 * every project at once: its definitions are shared as well (refreshViewMetadata).
 */
export const useLiveWorkspaceView = (workspaceSlug: string | undefined, globalViewId: string | undefined) => {
  const root = useContext(StoreContext);
  const { data: currentUser } = useUser();
  const { joinedProjectIds } = useProject();
  // translated, and stable across renders
  const notifyUnavailable = useWorkItemUnavailableNotice();

  // read by the appliers without recreating them when the view changes
  const latest = useRef({ globalViewId, userId: currentUser?.id });
  latest.current = { globalViewId, userId: currentUser?.id };
  const stores = useRef({ root, notifyUnavailable });
  stores.current = { root, notifyUnavailable };

  // beyond the cap, the projects present in the loaded view are subscribed first
  const present = new Set<string>();
  if (root && joinedProjectIds.length > MAX_WORKSPACE_VIEW_PROJECTS) {
    for (const id of listedIssueIds(root.issue.workspaceIssues.groupedIssueIds)) {
      const issueProjectId = root.issue.issues.getIssueById(id)?.project_id;
      if (issueProjectId) present.add(issueProjectId);
    }
  }
  // the subscription follows the set of projects only (sorted, so a reorder does not resubscribe); the first set
  // applies at once, later changes after PROJECT_SET_SETTLE_MS (the hub rate-limits subscribe frames per user)
  const candidateKey = sortBy(pickWorkspaceViewProjects(joinedProjectIds, present, MAX_WORKSPACE_VIEW_PROJECTS)).join(
    ","
  );
  const [projectKey, setProjectKey] = useState(candidateKey);
  useEffect(() => {
    if (candidateKey === projectKey) return;
    if (!projectKey) {
      setProjectKey(candidateKey);
      return;
    }
    const timer = setTimeout(() => setProjectKey(candidateKey), PROJECT_SET_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [candidateKey, projectKey]);

  useEffect(() => {
    const { root: rootStore, notifyUnavailable: notify } = stores.current;
    const projectIds = projectKey ? projectKey.split(",") : [];
    if (!workspaceSlug || !rootStore || projectIds.length === 0) return;
    const workspaceIssues = rootStore.issue.workspaceIssues;
    const workspaceFilter = rootStore.issue.workspaceIssuesFilter;

    // projects whose last project-wide event was a resync, not a definition change of their own
    const resynced = new Set<string>();
    const onEvent = (event: TLiveEvent) => {
      if (event.type === "resync") resynced.add(event.project_id);
      else if (event.type === "events" && event.full_refresh) resynced.delete(event.project_id);
      appliers.get(event.project_id)?.handle(event);
    };
    // one more full refresh after the usual debounce: any applier can run it, the requests are shared
    const refreshAgain = () => onEvent({ type: "resync", project_id: projectIds[0] });

    const refetchList = shareRequest(async () => {
      const viewId = latest.current.globalViewId;
      if (viewId) await workspaceIssues.fetchIssuesWithExistingPagination(workspaceSlug, viewId, "mutation");
    }, refreshAgain);
    let listRefetch: Promise<unknown> | undefined;
    const refetch = () => (listRefetch = refetchList());
    const refreshMetadata = shareRequest(async () => {
      // after the list: its new work items may bring labels of projects that were not on screen
      await listRefetch?.catch(() => undefined);
      await refreshViewMetadata(rootStore, workspaceSlug);
    }, refreshAgain);

    const appliers = new Map<string, LiveWorkItemsApplier>();
    for (const projectId of projectIds) {
      const deps = buildApplierDeps(rootStore, {
        workspaceSlug,
        projectId,
        getRoute: () => ({ globalViewId: latest.current.globalViewId }),
        getCurrentUserId: () => latest.current.userId,
        workspace: {
          issues: workspaceIssues,
          refetch,
          getRichFilters: () => workspaceFilter.getIssueFilters(latest.current.globalViewId)?.richFilters,
        },
        onIssueUnavailable: notify,
      });
      appliers.set(
        projectId,
        new LiveWorkItemsApplier({
          ...deps,
          refreshProjectMetadata: () => (resynced.has(projectId) ? refreshMetadata() : deps.refreshProjectMetadata()),
        })
      );
    }

    const unsubscribe = getLiveEventsClient().subscribeMany(workspaceSlug, projectIds, onEvent);
    return () => {
      unsubscribe();
      appliers.forEach((applier) => applier.dispose());
    };
  }, [workspaceSlug, projectKey]);
};
