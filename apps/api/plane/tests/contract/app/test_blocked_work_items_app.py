# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""``is_blocked`` on the work items the web app reads, and the live events that keep it fresh."""

import pytest
from django.utils import timezone

from plane.db.models import Cycle, CycleIssue, Issue, IssueRelation, Module, ModuleIssue, Project, ProjectMember, State

pytestmark = [pytest.mark.contract, pytest.mark.django_db]


@pytest.fixture
def base(workspace, live_project):
    return f"/api/workspaces/{workspace.slug}/projects/{live_project.id}"


@pytest.fixture
def block(live_project):
    def make(blocked, blocker, relation_type="blocked_by"):
        return IssueRelation.objects.create(
            issue=blocked, related_issue=blocker, relation_type=relation_type, project=live_project
        )

    return make


def ok(response):
    assert response.status_code < 300, getattr(response, "data", response)
    return response


def blocked_names(session_client, url, params=None):
    results = ok(session_client.get(url, params or {})).json()["results"]
    if isinstance(results, dict):
        results = [issue for group in results.values() for issue in group["results"]]
    return {issue["name"] for issue in results if issue["is_blocked"]}


class TestIsBlocked:
    def test_only_the_blocked_side_is_blocked(self, session_client, base, make_issue, block):
        block(make_issue("Blocked"), make_issue("Blocker"))

        assert blocked_names(session_client, f"{base}/issues/") == {"Blocked"}

    @pytest.mark.parametrize("group", ["completed", "cancelled"])
    def test_a_closed_blocker_does_not_block(self, session_client, base, make_issue, block, live_project, group):
        state, _ = State.objects.get_or_create(
            group=group, project=live_project, defaults={"name": group, "color": "#000000"}
        )
        blocked, blocker = make_issue("Blocked"), make_issue("Blocker")
        block(blocked, blocker)
        Issue.objects.filter(pk=blocker.pk).update(state=state)
        assert blocked_names(session_client, f"{base}/issues/") == set()

        # one open blocker is enough
        block(blocked, make_issue("Open blocker"))
        assert blocked_names(session_client, f"{base}/issues/") == {"Blocked"}

    @pytest.mark.parametrize("field", ["deleted_at", "archived_at"])
    def test_a_deleted_or_archived_blocker_does_not_block(self, session_client, base, make_issue, block, field):
        blocker = make_issue("Blocker")
        block(make_issue("Blocked"), blocker)
        Issue.objects.filter(pk=blocker.pk).update(**{field: timezone.now()})

        assert blocked_names(session_client, f"{base}/issues/") == set()

    def test_a_deleted_relation_does_not_block(self, session_client, base, make_issue, block):
        relation = block(make_issue("Blocked"), make_issue("Blocker"))
        IssueRelation.objects.filter(pk=relation.pk).delete()

        assert blocked_names(session_client, f"{base}/issues/") == set()

    @pytest.mark.parametrize("relation_type", ["relates_to", "duplicate", "start_before", "finish_before"])
    def test_other_relations_do_not_block(self, session_client, base, make_issue, block, relation_type):
        block(make_issue("A"), make_issue("B"), relation_type)

        assert blocked_names(session_client, f"{base}/issues/") == set()

    def test_every_read_of_the_web_app_has_it(
        self, session_client, base, workspace, live_project, create_user, make_issue, block
    ):
        parent = make_issue("Parent")
        blocked = make_issue("Blocked", parent=parent)
        block(blocked, make_issue("Blocker"))
        # BaseModel.save overwrites created_by, and the profile list needs it
        Issue.objects.filter(pk=blocked.pk).update(created_by=create_user)
        cycle = Cycle.objects.create(name="Cycle", project=live_project, owned_by=create_user)
        CycleIssue.objects.create(cycle=cycle, issue=blocked, project=live_project)
        module = Module.objects.create(name="Module", project=live_project)
        ModuleIssue.objects.create(module=module, issue=blocked, project=live_project)
        root = f"/api/workspaces/{workspace.slug}"

        for url in (
            f"{base}/issues/",
            f"{base}/issues-detail/",
            f"{base}/cycles/{cycle.id}/cycle-issues/",
            f"{base}/modules/{module.id}/issues/",
            f"{root}/issues/",
            f"{root}/user-issues/{create_user.id}/",
        ):
            assert blocked_names(session_client, url) == {"Blocked"}, url
        for params in ({"group_by": "priority"}, {"group_by": "state_id", "sub_group_by": "priority"}):
            response = ok(session_client.get(f"{base}/issues/", params))
            assert '"is_blocked":true' in response.content.decode().replace(" ", ""), params

        [listed] = ok(session_client.get(f"{base}/issues/list/", {"issues": str(blocked.id)})).json()
        assert listed["is_blocked"] is True
        [sub_issue] = ok(session_client.get(f"{base}/issues/{parent.id}/sub-issues/")).json()["sub_issues"]
        assert sub_issue["is_blocked"] is True
        assert ok(session_client.get(f"{base}/issues/{blocked.id}/")).json()["is_blocked"] is True
        by_identifier = f"{root}/work-items/{live_project.identifier}-{blocked.sequence_id}/"
        assert ok(session_client.get(by_identifier)).json()["is_blocked"] is True


class TestLiveEvents:
    def test_closing_a_blocker_names_the_blocked_work_item(
        self, session_client, base, live_events, live_states, make_issue, block
    ):
        blocked, blocker = make_issue("Blocked"), make_issue("Blocker")
        block(blocked, blocker)

        ok(
            session_client.patch(
                f"{base}/issues/{blocker.id}/", {"state_id": str(live_states["completed"].id)}, format="json"
            )
        )

        assert live_events.ids("issue_relation", "updated") == {str(blocked.id)}

    def test_other_edits_of_a_blocker_do_not(self, session_client, base, live_events, make_issue, block):
        blocker = make_issue("Blocker")
        block(make_issue("Blocked"), blocker)

        ok(session_client.patch(f"{base}/issues/{blocker.id}/", {"priority": "high"}, format="json"))

        assert live_events.named("issue_relation", "updated") == []

    def test_deleting_a_blocker_names_the_blocked_work_item(self, session_client, base, live_events, make_issue, block):
        blocked, blocker = make_issue("Blocked"), make_issue("Blocker")
        block(blocked, blocker)

        ok(session_client.delete(f"{base}/issues/{blocker.id}/"))

        assert str(blocked.id) in live_events.ids("issue_relation", "updated")

    def test_a_blocked_work_item_of_another_project_is_sent_to_that_project(
        self, session_client, base, live_events, workspace, create_user, live_states, make_issue, block
    ):
        other = Project.objects.create(name="Other", identifier="OTHER", workspace=workspace, created_by=create_user)
        ProjectMember.objects.create(project=other, member=create_user, role=20, is_active=True)
        blocked = Issue.objects.create(name="Blocked", project=other)
        blocker = make_issue("Blocker")
        block(blocked, blocker)

        ok(
            session_client.patch(
                f"{base}/issues/{blocker.id}/", {"state_id": str(live_states["completed"].id)}, format="json"
            )
        )

        [event] = live_events.named("issue_relation", "updated")
        assert (event["project_id"], event["issue_ids"]) == (str(other.id), [str(blocked.id)])
