/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RootStore } from "@/store/root.store";

vi.mock("@/lib/store-context", () => ({ store: {}, rootStore: {}, StoreContext: {} }));

import { COARSE_DEBOUNCE_MS } from "@/lib/live-events/apply";
import { refreshViewMetadata, shareRequest } from "@/lib/live-events/use-live-workspace-view";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const REQUEST_MS = 3000;
const request = () => vi.fn(() => new Promise<void>((resolve) => setTimeout(resolve, REQUEST_MS)));

describe("shareRequest", () => {
  it("sends one request for the resync of every project of the view", async () => {
    const run = request();
    const onStale = vi.fn();
    const shared = shareRequest(run, onStale);
    const all = Promise.all(Array.from({ length: 50 }, () => shared()));
    await vi.advanceTimersByTimeAsync(REQUEST_MS);
    await all;
    expect(run).toHaveBeenCalledTimes(1);
    expect(onStale).not.toHaveBeenCalled();
    void shared();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("asks for one more read when a caller joined a request that may predate its event", async () => {
    const run = request();
    const onStale = vi.fn();
    const shared = shareRequest(run, onStale);
    void shared();
    await vi.advanceTimersByTimeAsync(COARSE_DEBOUNCE_MS);
    void shared();
    void shared();
    expect(onStale).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(REQUEST_MS);
    expect(run).toHaveBeenCalledTimes(1);
    expect(onStale).toHaveBeenCalledTimes(1);
  });
});

describe("refreshViewMetadata", () => {
  it("reads labels and estimates only for the projects that show some", async () => {
    const issues: Record<string, unknown> = {
      a: { project_id: "p1", label_ids: ["l"], estimate_point: null },
      b: { project_id: "p1", label_ids: ["l"], estimate_point: null },
      c: { project_id: "p2", label_ids: [], estimate_point: "e" },
      d: { project_id: "p3", label_ids: [], estimate_point: null },
      peek: { project_id: "p4", label_ids: ["l"], estimate_point: null },
    };
    const state = vi.fn(async () => []);
    const cycle = vi.fn(async () => []);
    const module = vi.fn(async () => []);
    const labels = vi.fn(async () => []);
    const estimates = vi.fn(async () => []);
    const root = {
      issue: {
        workspaceIssues: { groupedIssueIds: { "All Issues": ["a", "b", "c", "d"] } },
        issues: { getIssueById: (id: string) => issues[id] },
        issueDetail: { peekIssue: { issueId: "peek" } },
      },
      state: { fetchWorkspaceStates: state },
      cycle: { fetchWorkspaceCycles: cycle },
      module: { fetchWorkspaceModules: module },
      label: { fetchProjectLabels: labels },
      projectEstimate: { getProjectEstimates: estimates, estimateIdsByProjectId: () => [], estimates: {} },
    } as unknown as RootStore;

    await refreshViewMetadata(root, "acme");
    for (const shared of [state, cycle, module]) expect(shared.mock.calls).toEqual([["acme"]]);
    expect(labels.mock.calls).toEqual([
      ["acme", "p1"],
      ["acme", "p4"],
    ]);
    expect(estimates.mock.calls).toEqual([["acme", "p2", "mutation-loader"]]);
  });
});
