# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Contract tests for ``github_pr_url``, which the web app shows as a chip on work items."""

import pytest
from rest_framework import status

from plane.db.models import Issue, IssueLink, Project, ProjectMember, State

PR = "https://github.com/acme/app/pull/12"
OTHER_PR = "https://github.com/acme/api/pull/3"
WORKSPACE = "/api/workspaces/{slug}/"
PROJECT = WORKSPACE + "projects/{project_id}/"


@pytest.fixture
def issue(db, workspace, create_user):
    project = Project.objects.create(name="PR Project", identifier="PRP", workspace=workspace)
    ProjectMember.objects.create(project=project, member=create_user, workspace=workspace, role=20)
    State.objects.create(name="Todo", group="unstarted", default=True, project=project, workspace=workspace)
    return Issue.objects.create(name="Work item", project=project, workspace=workspace)


def add_links(issue, *urls):
    return [
        IssueLink.objects.create(issue=issue, project=issue.project, workspace=issue.workspace, url=url) for url in urls
    ]


def read(client, template, issue, **params):
    url = template.format(slug=issue.workspace.slug, project_id=issue.project_id)
    response = client.get(url, params)
    assert response.status_code == status.HTTP_200_OK
    rows = response.data if isinstance(response.data, list) else response.data.get("results", response.data)
    if isinstance(rows, dict):
        rows = [row for group in rows.values() for row in group["results"]]
    (row,) = rows
    return row


@pytest.mark.contract
@pytest.mark.django_db
class TestIssueGithubPrUrl:
    @pytest.mark.parametrize(
        "urls, expected",
        [
            ([], None),
            ([PR], PR),
            ([PR + "/files"], PR + "/files"),
            (["https://example.com", PR], PR),
            ([PR, OTHER_PR], None),
            (["https://github.com/acme/app/issues/12"], None),
            (["https://github.com.evil.example/acme/app/pull/12"], None),
            (["https://example.com/?u=" + PR], None),
        ],
    )
    def test_only_a_single_pull_request(self, session_client, issue, urls, expected):
        add_links(issue, *urls)
        assert read(session_client, PROJECT + "issues/", issue)["github_pr_url"] == expected

    @pytest.mark.parametrize(
        "template, params",
        [
            (PROJECT + "issues/", {"group_by": "state_id"}),
            (PROJECT + "issues/", {"group_by": "priority", "sub_group_by": "state_id"}),
            (PROJECT + "issues-detail/", {}),
            (WORKSPACE + "issues/", {}),
        ],
    )
    def test_every_list_has_it(self, session_client, issue, template, params):
        add_links(issue, PR)
        if "sub_group_by" in params:
            url = template.format(slug=issue.workspace.slug, project_id=issue.project_id)
            response = session_client.get(url, params)
            assert response.status_code == status.HTTP_200_OK
            groups = response.data["results"].values()
            rows = [row for group in groups for sub in group["results"].values() for row in sub["results"]]
            assert [row["github_pr_url"] for row in rows] == [PR]
        else:
            assert read(session_client, template, issue, **params)["github_pr_url"] == PR

    @pytest.mark.parametrize("params", [{}, {"fields": "id,github_pr_url"}])
    def test_read_by_id(self, session_client, issue, params):
        add_links(issue, PR)
        url = (PROJECT + "issues/list/").format(slug=issue.workspace.slug, project_id=issue.project_id)
        response = session_client.get(url, {"issues": str(issue.id), **params})
        assert response.status_code == status.HTTP_200_OK
        assert [row["github_pr_url"] for row in response.data] == [PR]

    def test_deleted_link_is_ignored(self, session_client, issue):
        _, deleted = add_links(issue, PR, OTHER_PR)
        deleted.delete()
        assert read(session_client, PROJECT + "issues/", issue)["github_pr_url"] == PR
