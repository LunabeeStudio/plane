/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { describe, expect, it } from "vitest";
import type { TIssue } from "@plane/types";
import { compileFilter } from "@/lib/live-events/filter-match";

// expected results follow apps/api/plane/utils/filters/filterset.py (and filter_backend.py for the tree)
const issue = {
  id: "i1",
  state_id: "S1",
  project_id: "p1",
  cycle_id: "c1",
  created_by: "u1",
  priority: "high",
  assignee_ids: ["u1", "u2"],
  label_ids: ["l1", "l2"],
  module_ids: [],
  start_date: "2026-03-10",
  target_date: null,
} as unknown as TIssue;
const groups: Record<string, string> = { S1: "started" };
const matches = (filter: unknown, item: TIssue = issue) => compileFilter(filter, (id) => groups[id])?.(item);

describe("conditions", () => {
  it.each([
    [{ state_id__exact: "s1" }, true],
    [{ state_id__in: "s2,s3" }, false],
    [{ state_group__in: "backlog,started" }, true],
    [{ state_group__exact: "completed" }, false],
    [{ priority__in: "urgent, high" }, true],
    [{ project_id__in: "p2" }, false],
    [{ cycle_id__in: "c1,c2" }, true],
    [{ created_by_id__in: "u2" }, false],
    [{ assignee_id__exact: "u2" }, true],
    [{ assignee_id__in: "u3,u2" }, true],
    [{ label_id__in: "l3" }, false],
    [{ module_id__in: "m1" }, false],
    [{ start_date__exact: "2026-03-10" }, true],
    [{ start_date__range: "2026-03-10,2026-03-12" }, true],
    [{ start_date__range: "2026-03-01,2026-03-10" }, true],
    [{ start_date__range: "2026-03-11,2026-03-12" }, false],
    [{ target_date__range: "2026-01-01,2026-12-31" }, false],
  ])("%j is %s", (filter, expected) => expect(matches(filter)).toBe(expected));
});

describe("groups", () => {
  it("need every condition, at any depth", () => {
    expect(matches({ and: [{ priority__in: "high" }, { and: [{ state_id__in: "s1" }] }] })).toBe(true);
    expect(matches({ and: [{ priority__in: "high" }, { state_id__in: "s2" }] })).toBe(false);
  });
  it("need one value that meets all the conditions on the same relation, which the server joins once", () => {
    expect(matches({ and: [{ label_id__exact: "l1" }, { label_id__exact: "l2" }] })).toBe(false);
    expect(matches({ and: [{ label_id__in: "l1,l3" }, { label_id__in: "l2,l1" }] })).toBe(true);
    expect(matches({ and: [{ label_id__in: "l1" }, { assignee_id__in: "u2" }] })).toBe(true);
  });
  it("match everything when empty", () => expect(matches({})).toBe(true));
});

describe("filters the client cannot evaluate", () => {
  it.each([
    [{ or: [{ priority__in: "high" }] }],
    [{ not: { priority__in: "high" } }],
    [{ and: [{ priority__in: "high" }, { subscriber_id__in: "u1" }] }],
    [{ mention_id__in: "u1" }],
    [{ created_at__exact: "2026-01-01" }],
    [{ updated_at__range: "2026-01-01,2026-01-02" }],
    [{ start_date__range: "2026-01-01" }],
    [{ start_date__exact: "1_weeks;after;fromnow" }],
    [{ priority__contains: "h" }],
    [{ label_id__contains: "l1" }],
    [{ priority__in: "" }],
    [{ priority__in: ["high"] }],
    [{ priority: "high" }],
    [{ priority__in: "high", state_id__in: "s1" }],
    ["priority"],
    [null],
  ])("%j", (filter) => expect(compileFilter(filter, () => undefined)).toBeUndefined());
});
