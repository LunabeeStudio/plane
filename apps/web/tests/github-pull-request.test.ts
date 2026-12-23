/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { describe, expect, it } from "vitest";
import { getGithubPrUrl } from "@/lib/github-pull-request";

const PR = "https://github.com/acme/app/pull/12";

describe("getGithubPrUrl", () => {
  it.each([PR, `${PR}/files`, `${PR}?w=1`, `${PR}#discussion_r1`, "https://www.GitHub.com/acme/app/pull/12"])(
    "finds %s",
    (url) => expect(getGithubPrUrl([{ url: "https://example.com" }, { url }])).toBe(url)
  );

  it.each([
    "https://github.com/acme/app",
    "https://github.com/acme/app/issues/12",
    "https://github.com/acme/app/pulls",
    "https://github.com/acme/app/pull/12abc",
    "https://github.com.evil.example/acme/app/pull/12",
    "https://example.com/?u=https://github.com/acme/app/pull/12",
    "javascript:https://github.com/acme/app/pull/12",
  ])("ignores %s", (url) => expect(getGithubPrUrl([{ url }])).toBeNull());

  it("is null without links, or with several pull requests", () => {
    expect(getGithubPrUrl([])).toBeNull();
    expect(getGithubPrUrl([undefined])).toBeNull();
    expect(getGithubPrUrl([{ url: PR }, { url: "https://github.com/acme/api/pull/3" }])).toBeNull();
  });
});
