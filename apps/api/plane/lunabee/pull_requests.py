# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""The GitHub pull request of a work item, taken from its links."""

from django.db.models import Count, Min, OuterRef, Subquery

from plane.db.models import IssueLink

# Keep in step with GITHUB_PR_URL in apps/web/lib/github-pull-request.ts
GITHUB_PR_URL_REGEX = r"^https?://(www\.)?github\.com/[^/]+/[^/]+/pull/[0-9]+([/?#]|$)"


def github_pr_url_subquery() -> Subquery:
    """URL of the work item's GitHub pull request link, or None unless it has exactly one."""
    return Subquery(
        IssueLink.objects.filter(issue_id=OuterRef("pk"), url__iregex=GITHUB_PR_URL_REGEX)
        .order_by()
        .values("issue_id")
        .annotate(link_total=Count("id"), pr_url=Min("url"))
        .filter(link_total=1)
        .values("pr_url")
    )
