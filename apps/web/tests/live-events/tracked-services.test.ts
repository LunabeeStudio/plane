/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { afterEach, expect, it, vi } from "vitest";
import { localEdits } from "@/lib/live-events/local-edits";
import { trackArchiveService, trackIssueService, trackModuleService } from "@/lib/live-events/tracked-services";
import { IssueArchiveService, IssueService } from "@/services/issue";
import { ModuleService } from "@/services/module.service";

afterEach(() => vi.restoreAllMocks());

const ids = ["a", "b"];
const issues = { issues: ids };
const issue_ids = { issue_ids: ids };
it.each([
  ["issue", "createIssue", [{ id: "a" }], ["a"]],
  ["issue", "createIssue", [{ name: "no id yet" }], []],
  ["issue", "deleteIssue", ["a"], ["a"]],
  ["issue", "bulkDeleteIssues", [issue_ids], ids],
  ["issue", "bulkArchiveIssues", [issue_ids], ids],
  ["issue", "bulkOperations", [issue_ids], ids],
  ["issue", "updateIssueDates", [[{ id: "a" }, { id: "b" }]], ids],
  ["issue", "addIssueToCycle", ["cycle", issues], ids],
  ["issue", "removeIssueFromCycle", ["cycle", "a"], ["a"]],
  ["archive", "archiveIssue", ["a"], ["a"]],
  ["module", "addIssuesToModule", ["module", issues], ids],
  ["module", "removeIssuesFromModuleBulk", ["module", ids], ids],
  ["module", "addModulesToIssue", ["a", { modules: ["module"] }], ["a"]],
])("%s service, %s: an edit until the request settles", async (kind, method, args, edited) => {
  const service = { issue: new IssueService(), archive: new IssueArchiveService(), module: new ModuleService() }[kind]!;
  const answers: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] = [];
  const request = vi.fn(() => new Promise((resolve, reject) => answers.push({ resolve, reject })));
  Object.assign(service, { [method]: request });
  if (kind === "issue") trackIssueService(service as IssueService);
  if (kind === "archive") trackArchiveService(service as IssueArchiveService);
  if (kind === "module") trackModuleService(service as ModuleService);
  const call = () =>
    (service as unknown as Record<string, (...params: unknown[]) => Promise<unknown>>)[method]("ws", "p", ...args);

  const done = call();
  expect(request).toHaveBeenCalledWith("ws", "p", ...args);
  expect(localEdits.anyInFlight()).toBe(true);
  for (const id of edited) expect(localEdits.isInFlight(id)).toBe(true);
  answers[0].resolve("answer");
  expect(await done).toBe("answer");
  expect(localEdits.anyInFlight()).toBe(false);

  const failing = call();
  answers[1].reject(new Error("refused"));
  await expect(failing).rejects.toThrow("refused");
  expect(localEdits.anyInFlight()).toBe(false);
});
