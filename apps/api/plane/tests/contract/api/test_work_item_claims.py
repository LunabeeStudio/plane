# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""v1 work item claims (Lunabee fork): one holder per (work item, phase), a retry by the holder is idempotent,
`exclusive` makes it one holder per work item, any member can release."""

import threading

import pytest
from django.db import connection
from rest_framework import status
from rest_framework.test import APIClient

from plane.db.models import Issue
from plane.db.models.api import APIToken
from plane.lunabee.models import WorkItemClaim
from plane.tests.factories import ProjectFactory, ProjectMemberFactory, UserFactory, WorkspaceMemberFactory

ADMIN, MEMBER, GUEST = 20, 15, 5


@pytest.fixture
def project(db, workspace, create_user):
    project = ProjectFactory(workspace=workspace, identifier="CL")
    ProjectMemberFactory(project=project, member=create_user, role=ADMIN)
    return project


@pytest.fixture
def issue(project):
    return Issue.objects.create(name="Login", project=project, workspace=project.workspace)


def _client(workspace, project, role):
    user = UserFactory()
    WorkspaceMemberFactory(workspace=workspace, member=user, role=MEMBER if role != GUEST else GUEST)
    ProjectMemberFactory(project=project, member=user, role=role)
    client = APIClient()
    client.credentials(HTTP_X_API_KEY=APIToken.objects.create(user=user).token)
    return client


def _url(workspace, project, issue, phase=None):
    base = f"/api/v1/workspaces/{workspace.slug}/projects/{project.id}/work-items/{issue.id}/claims/"
    return base + (f"{phase}/" if phase else "")


def _claim(client, workspace, project, issue, phase="coding", agent="host:/repo", **extra):
    return client.post(_url(workspace, project, issue), {"phase": phase, "agent": agent, **extra}, format="json")


@pytest.mark.contract
class TestWorkItemClaims:
    @pytest.mark.django_db
    def test_claim_then_list(self, api_key_client, workspace, project, issue, create_user):
        response = _claim(api_key_client, workspace, project, issue, metadata={"assigned": "alice"})
        assert response.status_code == status.HTTP_201_CREATED
        body = response.json()
        assert body["phase"] == "coding"
        assert body["agent"] == "host:/repo"
        assert body["metadata"] == {"assigned": "alice"}
        assert body["work_item"] == str(issue.id)
        assert body["sequence_id"] == issue.sequence_id
        assert body["created_by"] == str(create_user.id)

        listed = api_key_client.get(_url(workspace, project, issue))
        assert [c["id"] for c in listed.json()] == [body["id"]]
        everything = api_key_client.get(f"/api/v1/workspaces/{workspace.slug}/projects/{project.id}/work-item-claims/")
        assert everything.status_code == status.HTTP_200_OK
        assert [c["id"] for c in everything.json()["results"]] == [body["id"]]

    @pytest.mark.django_db
    def test_second_agent_gets_409_with_the_holder(self, api_key_client, workspace, project, issue):
        first = _claim(api_key_client, workspace, project, issue, agent="a")
        second = _claim(api_key_client, workspace, project, issue, agent="b")
        assert second.status_code == status.HTTP_409_CONFLICT
        assert second.json()["claim"]["id"] == first.json()["id"]
        assert second.json()["claim"]["agent"] == "a"
        assert WorkItemClaim.objects.filter(issue=issue).count() == 1

    @pytest.mark.django_db
    def test_retry_by_the_holder_is_idempotent(self, api_key_client, workspace, project, issue):
        first = _claim(api_key_client, workspace, project, issue)
        again = _claim(api_key_client, workspace, project, issue)
        assert again.status_code == status.HTTP_200_OK
        assert again.json()["id"] == first.json()["id"]

    @pytest.mark.django_db
    def test_same_agent_name_from_another_account_is_taken(self, api_key_client, workspace, project, issue):
        _claim(api_key_client, workspace, project, issue)
        other = _claim(_client(workspace, project, MEMBER), workspace, project, issue)
        assert other.status_code == status.HTTP_409_CONFLICT

    @pytest.mark.django_db
    def test_phases_are_separate_unless_exclusive(self, api_key_client, workspace, project, issue):
        assert _claim(api_key_client, workspace, project, issue, phase="grilling", agent="a").status_code == 201
        refused = _claim(api_key_client, workspace, project, issue, phase="coding", agent="b", exclusive=True)
        assert refused.status_code == status.HTTP_409_CONFLICT
        assert refused.json()["claim"]["phase"] == "grilling"
        assert _claim(api_key_client, workspace, project, issue, phase="coding", agent="b").status_code == 201

    @pytest.mark.django_db
    def test_any_member_releases_and_the_phase_is_free_again(self, api_key_client, workspace, project, issue):
        _claim(api_key_client, workspace, project, issue, agent="a")
        member = _client(workspace, project, MEMBER)
        assert member.delete(_url(workspace, project, issue, "coding")).status_code == status.HTTP_204_NO_CONTENT
        assert member.delete(_url(workspace, project, issue, "coding")).status_code == status.HTTP_404_NOT_FOUND
        assert WorkItemClaim.all_objects.filter(issue=issue).count() == 0  # hard delete, the constraint is free
        assert _claim(member, workspace, project, issue, agent="b").status_code == status.HTTP_201_CREATED

    @pytest.mark.django_db
    def test_guest_cannot_claim(self, workspace, project, issue):
        guest = _client(workspace, project, GUEST)
        assert _claim(guest, workspace, project, issue).status_code == status.HTTP_403_FORBIDDEN

    @pytest.mark.django_db
    @pytest.mark.parametrize("payload", [{"phase": "Coding!", "agent": "a"}, {"phase": "coding"}, {"agent": "a"}])
    def test_invalid_payload_is_400(self, api_key_client, workspace, project, issue, payload):
        response = api_key_client.post(_url(workspace, project, issue), payload, format="json")
        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert not WorkItemClaim.objects.exists()

    @pytest.mark.django_db
    def test_work_item_of_another_project_is_404(self, api_key_client, workspace, project, create_user):
        other = ProjectFactory(workspace=workspace, identifier="OT")
        ProjectMemberFactory(project=other, member=create_user, role=ADMIN)
        foreign = Issue.objects.create(name="Foreign", project=other, workspace=workspace)
        assert _claim(api_key_client, workspace, project, foreign).status_code == status.HTTP_404_NOT_FOUND
        assert not WorkItemClaim.objects.exists()


@pytest.mark.contract
@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("exclusive", [False, True])
def test_concurrent_claimers_have_one_winner(api_token, workspace, project, issue, exclusive):
    """Racers on one phase, or with `exclusive` on different phases: the row lock lets exactly one through."""
    racers = 8
    barrier = threading.Barrier(racers)
    codes = []

    def race(n):
        client = APIClient()
        client.credentials(HTTP_X_API_KEY=api_token.token)
        phase = f"phase-{n}" if exclusive else "coding"
        barrier.wait()
        try:
            codes.append(
                _claim(
                    client, workspace, project, issue, phase=phase, agent=f"agent-{n}", exclusive=exclusive
                ).status_code
            )
        finally:
            connection.close()

    threads = [threading.Thread(target=race, args=(n,)) for n in range(racers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(codes) == [201] + [409] * (racers - 1)
    assert WorkItemClaim.objects.filter(issue=issue).count() == 1
