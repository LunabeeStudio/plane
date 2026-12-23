/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { localEdits } from "@/lib/live-events/local-edits";
import { PROJECT, makeBoard, makeIssues } from "./apply-harness";

vi.mock("@/lib/store-context", () => {
  const rootStore = { projectRoot: { project: { getProjectIdentifierById: () => "P" } } };
  return { store: rootStore, rootStore, StoreContext: {} };
});

describe("localEdits", () => {
  it("counts overlapping edits, and ends each one once", () => {
    const before = localEdits.issueSeq("a");
    const first = localEdits.begin("a");
    const second = localEdits.begin("a");
    first();
    first();
    expect(localEdits.isInFlight("a")).toBe(true);
    second();
    expect(localEdits.isInFlight("a")).toBe(false);
    expect(localEdits.issueSeq("a")).toBeGreaterThan(before);
  });

  it("does not count the changes of the live applier", () => {
    const before = localEdits.seq();
    expect(() =>
      localEdits.remote(() => {
        localEdits.touch("a");
        throw new Error("x");
      })
    ).toThrow("x");
    expect(localEdits.seq()).toBe(before);
    localEdits.touch("a");
    expect(localEdits.seq()).toBe(before + 1);
  });

  it("during() passes the result and the error through", async () => {
    const request = localEdits.during(["a", "b"], Promise.resolve(3));
    expect(localEdits.isInFlight("a") && localEdits.isInFlight("b")).toBe(true);
    await expect(request).resolves.toBe(3);
    await expect(localEdits.during("a", Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(localEdits.anyInFlight()).toBe(false);
  });
});

describe("every path of the store ends its edit", () => {
  let board: ReturnType<typeof makeBoard>;
  beforeEach(async () => {
    board = makeBoard({ issues: makeIssues("t", 3) });
    await board.load();
  });
  const ok = async () => ({});
  const fail = async () => {
    throw new Error("refused");
  };

  describe.each([
    ["success", ok],
    ["failure", fail],
  ])("%s", (_name, answer) => {
    const services = () => {
      const service = new Proxy({}, { get: () => answer });
      Object.assign(board.store, {
        issueService: service,
        moduleService: service,
        issueArchiveService: service,
        cycleService: service,
      });
    };
    type TStore = ReturnType<typeof makeBoard>["store"];
    it.each<[string, (store: TStore) => Promise<unknown>]>([
      ["updateIssue", (s) => s.updateIssue("ws", PROJECT, "t1", { name: "x" })],
      ["updateIssue of an unknown work item", (s) => s.updateIssue("ws", PROJECT, "nope", { name: "x" })],
      ["updateIssue without a request", (s) => s.issueUpdate("ws", PROJECT, "t1", { name: "x" }, false)],
      ["removeIssue", (s) => s.removeIssue("ws", PROJECT, "t1")],
      ["archiveIssue", (s) => s.archiveIssue("ws", PROJECT, "t1")],
      ["removeBulkIssues", (s) => s.removeBulkIssues("ws", PROJECT, ["t1", "t2"])],
      ["updateIssueDates", (s) => s.updateIssueDates("ws", [{ id: "t1", start_date: "2026-01-01" }], PROJECT)],
      ["addCycleToIssue", (s) => s.addCycleToIssue("ws", PROJECT, "cy", "t1")],
      ["addIssueToCycle", (s) => s.addIssueToCycle("ws", PROJECT, "cy", ["t1"], false)],
      ["removeIssueFromCycle", (s) => s.removeIssueFromCycle("ws", PROJECT, "cy", "t1")],
      ["changeModulesInIssue", (s) => s.changeModulesInIssue("ws", PROJECT, "t1", ["m"], [])],
      ["addIssuesToModule", (s) => s.addIssuesToModule("ws", PROJECT, "m", ["t1"], false)],
      ["removeIssuesFromModule", (s) => s.removeIssuesFromModule("ws", PROJECT, "m", ["t1"])],
    ])("%s", async (_path, run) => {
      services();
      await run(board.store).catch(() => undefined);
      expect(localEdits.anyInFlight()).toBe(false);
    });
  });
});
