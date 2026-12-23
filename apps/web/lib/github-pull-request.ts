/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/** Keep in step with GITHUB_PR_URL_REGEX in apps/api/plane/lunabee/pull_requests.py */
const GITHUB_PR_URL = /^https?:\/\/(www\.)?github\.com\/[^/]+\/[^/]+\/pull\/[0-9]+([/?#]|$)/i;

/** URL of the only GitHub pull request among the links of a work item, or null if there is none or several. */
export const getGithubPrUrl = (links: ({ url: string } | undefined)[]): string | null => {
  const urls = links.flatMap((link) => (link && GITHUB_PR_URL.test(link.url) ? [link.url] : []));
  return urls.length === 1 ? urls[0] : null;
};
