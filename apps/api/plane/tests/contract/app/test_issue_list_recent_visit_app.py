# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Contract tests for the recent visit recorded by ``IssueListEndpoint``.

Live updates read work items by id in the background, when a colleague changes them. With ``skip_visit=true``
such a read must not move the project to the top of the user's recently visited projects.
"""

from unittest.mock import patch

import pytest
from rest_framework import status

from plane.db.models import Issue, Project, ProjectMember

LIST_URL = "/api/workspaces/{slug}/projects/{project_id}/issues/list/"


@pytest.fixture
def issue(db, workspace, create_user):
    project = Project.objects.create(name="Visited Project", identifier="VP", workspace=workspace)
    ProjectMember.objects.create(project=project, member=create_user, workspace=workspace, role=20)
    return Issue.objects.create(name="Work item", project=project, workspace=workspace)


@pytest.mark.contract
@pytest.mark.django_db
@pytest.mark.parametrize(
    "params, is_visit",
    [({}, True), ({"skip_visit": "false"}, True), ({"skip_visit": "true"}, False)],
)
def test_recent_visit(session_client, workspace, issue, params, is_visit):
    url = LIST_URL.format(slug=workspace.slug, project_id=issue.project_id)
    with patch("plane.app.views.issue.base.recent_visited_task.delay") as delay:
        response = session_client.get(url, {"issues": str(issue.id), **params})

    assert response.status_code == status.HTTP_200_OK
    assert [str(row["id"]) for row in response.data] == [str(issue.id)]
    assert delay.called is is_visit
