# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Web app API mutations publish an ids-only live event once the change can be read back."""

import json
import time

import pytest

from plane.db.models import (
    Cycle,
    CycleIssue,
    DraftIssue,
    Estimate,
    FileAsset,
    Intake,
    IntakeIssue,
    Issue,
    IssueActivity,
    IssueRelation,
    Label,
    Module,
    ModuleIssue,
    ProjectMember,
    State,
    WorkspaceMember,
)
from plane.settings.redis import redis_instance

pytestmark = [pytest.mark.contract, pytest.mark.django_db]


@pytest.fixture
def base(workspace, live_project):
    return f"/api/workspaces/{workspace.slug}/projects/{live_project.id}"


def ok(response):
    assert response.status_code < 300, getattr(response, "data", response)
    return response


def assert_metadata(live_events, kind, verb, settle=False):
    [event] = live_events.named(kind, verb)
    assert event["issue_ids"] == "*"
    assert event["settle"] is settle


class TestWorkItems:
    def test_create(self, session_client, base, live_events, live_project, live_states, create_user):
        response = ok(session_client.post(f"{base}/issues/", {"name": "New"}, format="json"))

        [event] = live_events.named("issue", "created")
        assert event["project_id"] == str(live_project.id)
        assert event["issue_ids"] == [str(response.data["id"])]
        assert event["actor_id"] == str(create_user.id)

    @pytest.mark.parametrize("field", ["state_id", "priority", "sort_order", "label_ids", "assignee_ids"])
    def test_update(self, session_client, base, live_events, live_project, live_states, make_issue, create_user, field):
        issue = make_issue()
        label = Label.objects.create(name="Bug", project=live_project)
        value = {
            "state_id": str(live_states["completed"].id),
            "priority": "high",
            "sort_order": 12.5,
            "label_ids": [str(label.id)],
            "assignee_ids": [str(create_user.id)],
        }[field]

        ok(session_client.patch(f"{base}/issues/{issue.id}/", {field: value}, format="json"))

        assert str(issue.id) in live_events.ids("issue", "updated")

    def test_reparent_names_the_old_and_the_new_parent(self, session_client, base, live_events, make_issue):
        old, new = make_issue("Old parent"), make_issue("New parent")
        child = make_issue("Child", parent=old)

        ok(session_client.patch(f"{base}/issues/{child.id}/", {"parent_id": str(new.id)}, format="json"))

        assert live_events.ids("issue", "updated") == {str(child.id), str(old.id), str(new.id)}

    def test_create_with_parent_names_the_parent(self, session_client, base, live_events, make_issue):
        parent = make_issue("Parent")

        response = ok(
            session_client.post(f"{base}/issues/", {"name": "Child", "parent_id": str(parent.id)}, format="json")
        )

        assert live_events.ids("issue", "created") == {str(response.data["id"]), str(parent.id)}

    def test_delete_names_the_parent(self, session_client, base, live_events, make_issue):
        parent = make_issue("Parent")
        child = make_issue("Child", parent=parent)

        ok(session_client.delete(f"{base}/issues/{child.id}/"))

        assert live_events.ids("issue", "deleted") == {str(child.id), str(parent.id)}

    def test_delete_names_the_sub_issues_deleted_with_it(self, session_client, base, live_events, make_issue):
        parent = make_issue("Parent")
        child = make_issue("Child", parent=parent)
        grandchild = make_issue("Grandchild", parent=child)

        ok(session_client.delete(f"{base}/issues/{parent.id}/"))

        assert not Issue.objects.filter(pk__in=[child.id, grandchild.id]).exists()
        assert {str(parent.id), str(child.id), str(grandchild.id)} <= live_events.ids("issue", "deleted")

    def test_delete_by_a_member_names_the_sub_issues_it_detaches(
        self, session_client, base, live_events, make_issue, create_user, live_project
    ):
        ProjectMember.objects.filter(project=live_project, member=create_user).update(role=15)
        WorkspaceMember.objects.filter(workspace=live_project.workspace, member=create_user).update(role=15)
        parent = make_issue("Parent")
        child = make_issue("Someone else's child", parent=parent)
        Issue.objects.filter(pk=parent.id).update(created_by=create_user)
        Issue.objects.filter(pk=child.id).update(created_by=None)

        ok(session_client.delete(f"{base}/issues/{parent.id}/"))

        assert Issue.objects.get(pk=child.id).parent_id is None
        assert live_events.ids("issue", "updated") == {str(child.id)}
        assert str(child.id) not in live_events.ids("issue", "deleted")

    def test_bulk_delete(self, session_client, base, live_events, make_issue):
        parent = make_issue("Parent")
        first, second = make_issue("A", parent=parent), make_issue("B")

        ok(
            session_client.delete(
                f"{base}/bulk-delete-issues/", {"issue_ids": [str(first.id), str(second.id)]}, format="json"
            )
        )

        assert live_events.ids("issue", "deleted") == {str(first.id), str(second.id)}
        assert live_events.ids("issue", "updated") == {str(parent.id)}

    def test_archive_is_published_after_the_write(self, session_client, base, live_events, make_issue):
        issue = make_issue(state="completed")
        live_events.probe = lambda: Issue.objects.get(pk=issue.id).archived_at is not None

        ok(session_client.post(f"{base}/issues/{issue.id}/archive/"))

        assert str(issue.id) in live_events.events[-1]["issue_ids"]
        assert live_events.seen[-1] is True

    def test_unarchive_is_published_after_the_write(self, session_client, base, live_events, make_issue):
        issue = make_issue(state="completed", archived_at="2026-01-01")
        live_events.probe = lambda: Issue.objects.get(pk=issue.id).archived_at is None

        ok(session_client.delete(f"{base}/issues/{issue.id}/archive/"))

        assert str(issue.id) in live_events.events[-1]["issue_ids"]
        assert live_events.seen[-1] is True

    def test_bulk_archive_is_published_after_the_write(self, session_client, base, live_events, make_issue):
        issues = [make_issue(state="completed"), make_issue(state="completed")]
        ids = {str(i.id) for i in issues}
        live_events.probe = lambda: Issue.objects.filter(pk__in=ids, archived_at__isnull=False).count()

        ok(session_client.post(f"{base}/bulk-archive-issues/", {"issue_ids": sorted(ids)}, format="json"))

        assert set(live_events.events[-1]["issue_ids"]) == ids
        assert live_events.seen[-1] == 2

    def test_bulk_dates_are_published_after_the_write(self, session_client, base, live_events, make_issue):
        issue = make_issue()
        live_events.probe = lambda: str(Issue.objects.get(pk=issue.id).target_date)
        updates = [{"id": str(issue.id), "start_date": "2026-01-01", "target_date": "2026-01-05"}]

        ok(session_client.post(f"{base}/issue-dates/", {"updates": updates}, format="json"))

        assert live_events.events[-1]["issue_ids"] == [str(issue.id)]
        assert live_events.seen[-1] == "2026-01-05"

    def test_confirmed_attachment_is_refetched_after_the_write(self, session_client, base, live_events, make_issue):
        issue = make_issue()
        asset = FileAsset.objects.create(
            attributes={"name": "a.png", "type": "image/png", "size": 1},
            asset="a.png",
            size=1,
            workspace=issue.workspace,
            project=issue.project,
            issue=issue,
            entity_type=FileAsset.EntityTypeContext.ISSUE_ATTACHMENT,
            storage_metadata={"size": 1},
        )
        live_events.probe = lambda: FileAsset.objects.get(pk=asset.id).is_uploaded

        ok(session_client.patch(f"/api/assets/v2{base[4:]}/issues/{issue.id}/attachments/{asset.id}/"))

        [event] = live_events.named("attachment", "created")
        assert event["issue_ids"] == [str(issue.id)]
        # the activity is queued before the upload is marked done, so the event must ask for a second refetch
        assert event["settle"] is True or live_events.seen[-1] is True


class TestSubIssues:
    def test_assign_names_children_and_both_parents(self, session_client, base, live_events, make_issue):
        old, new = make_issue("Old parent"), make_issue("New parent")
        moved, orphan = make_issue("Moved", parent=old), make_issue("Orphan")

        ok(
            session_client.post(
                f"{base}/issues/{new.id}/sub-issues/",
                {"sub_issue_ids": [str(moved.id), str(orphan.id)]},
                format="json",
            )
        )

        assert live_events.ids("issue", "updated") == {str(i.id) for i in (moved, orphan, old, new)}
        # the history records the real previous parent, not the sub-issue itself
        history = IssueActivity.objects.filter(field="parent")
        assert history.get(issue=moved).old_identifier == old.id
        assert history.get(issue=orphan).old_identifier is None
        assert history.get(issue=moved).new_identifier == new.id


class TestRelations:
    def test_create_and_delete_name_both_sides(self, session_client, base, live_events, make_issue):
        issue, other = make_issue("A"), make_issue("B")
        both = {str(issue.id), str(other.id)}

        ok(
            session_client.post(
                f"{base}/issues/{issue.id}/issue-relation/",
                {"relation_type": "blocking", "issues": [str(other.id)]},
                format="json",
            )
        )
        assert live_events.ids("issue_relation", "created") == both

        ok(
            session_client.post(
                f"{base}/issues/{issue.id}/remove-relation/", {"related_issue": str(other.id)}, format="json"
            )
        )
        assert live_events.ids("issue_relation", "deleted") == both
        assert not IssueRelation.objects.exists()


class TestCycles:
    @pytest.fixture
    def cycle(self, live_project, create_user):
        return Cycle.objects.create(name="Cycle", project=live_project, owned_by=create_user)

    def test_definition(self, session_client, base, live_events, live_project):
        ok(session_client.post(f"{base}/cycles/", {"name": "C"}, format="json"))
        assert_metadata(live_events, "cycle_definition", "created")
        cycle = Cycle.objects.get(project=live_project)

        ok(session_client.patch(f"{base}/cycles/{cycle.id}/", {"name": "C2"}, format="json"))
        assert_metadata(live_events, "cycle_definition", "updated")

        ok(session_client.delete(f"{base}/cycles/{cycle.id}/"))
        assert_metadata(live_events, "cycle_definition", "deleted", settle=True)

    def test_membership(self, session_client, base, live_events, cycle, make_issue):
        issue = make_issue()
        url = f"{base}/cycles/{cycle.id}/cycle-issues/"

        ok(session_client.post(url, {"issues": [str(issue.id)]}, format="json"))
        assert live_events.ids("cycle", "created") == {str(issue.id)}

        ok(session_client.delete(f"{url}{issue.id}/"))
        [event] = live_events.named("cycle", "deleted")
        assert event["issue_ids"] == [str(issue.id)]
        assert event["settle"] is True

    def test_delete_names_the_work_items_not_the_cycle(self, session_client, base, live_events, cycle, make_issue):
        issue = make_issue()
        CycleIssue.objects.create(cycle=cycle, issue=issue, project=issue.project)

        ok(session_client.delete(f"{base}/cycles/{cycle.id}/"))

        assert live_events.ids("cycle", "deleted") == {str(issue.id)}


class TestModules:
    @pytest.fixture
    def module(self, live_project):
        return Module.objects.create(name="Module", project=live_project)

    def test_definition(self, session_client, base, live_events, live_project):
        ok(session_client.post(f"{base}/modules/", {"name": "M"}, format="json"))
        assert_metadata(live_events, "module_definition", "created")
        module = Module.objects.get(project=live_project)

        ok(session_client.patch(f"{base}/modules/{module.id}/", {"name": "M2"}, format="json"))
        assert_metadata(live_events, "module_definition", "updated")

        Module.objects.filter(pk=module.id).update(status="completed")
        ok(session_client.post(f"{base}/modules/{module.id}/archive/"))
        assert_metadata(live_events, "module_definition", "archived")

        ok(session_client.delete(f"{base}/modules/{module.id}/archive/"))
        assert_metadata(live_events, "module_definition", "unarchived")

        ok(session_client.delete(f"{base}/modules/{module.id}/"))
        assert_metadata(live_events, "module_definition", "deleted", settle=True)

    def test_membership(self, session_client, base, live_events, module, make_issue):
        issue = make_issue()

        ok(session_client.post(f"{base}/issues/{issue.id}/modules/", {"modules": [str(module.id)]}, format="json"))
        assert live_events.ids("module", "created") == {str(issue.id)}

        ok(
            session_client.post(
                f"{base}/issues/{issue.id}/modules/", {"removed_modules": [str(module.id)]}, format="json"
            )
        )
        [event] = live_events.named("module", "deleted")
        assert event["issue_ids"] == [str(issue.id)]
        assert event["settle"] is True
        assert not ModuleIssue.objects.exists()


class TestStatesAndLabels:
    def test_state(self, session_client, base, live_events, live_project, live_states):
        ok(session_client.post(f"{base}/states/", {"name": "S", "color": "#fff", "group": "started"}, format="json"))
        assert_metadata(live_events, "state", "created")
        state = State.objects.get(project=live_project, name="S")

        ok(session_client.patch(f"{base}/states/{state.id}/", {"name": "S2"}, format="json"))
        assert_metadata(live_events, "state", "updated")

        ok(session_client.delete(f"{base}/states/{state.id}/"))
        assert_metadata(live_events, "state", "deleted", settle=True)

    def test_state_mark_default(self, session_client, base, live_events, live_states):
        ok(session_client.post(f"{base}/states/{live_states['completed'].id}/mark-default/"))
        assert_metadata(live_events, "state", "updated")

    def test_label(self, session_client, base, live_events, live_project):
        ok(session_client.post(f"{base}/issue-labels/", {"name": "L"}, format="json"))
        assert_metadata(live_events, "label", "created")
        label = Label.objects.get(project=live_project)

        ok(session_client.patch(f"{base}/issue-labels/{label.id}/", {"name": "L2"}, format="json"))
        assert_metadata(live_events, "label", "updated")

        ok(session_client.delete(f"{base}/issue-labels/{label.id}/"))
        assert_metadata(live_events, "label", "deleted", settle=True)
        assert not Label.objects.exists()

    def test_bulk_label_create(self, session_client, base, live_events):
        ok(session_client.post(f"{base}/bulk-create-labels/", {"label_data": [{"name": "L"}]}, format="json"))
        assert_metadata(live_events, "label", "created")

    def test_failed_requests_publish_nothing(self, session_client, base, live_events, live_states):
        responses = [
            session_client.post(f"{base}/issue-labels/", {}, format="json"),
            session_client.post(f"{base}/states/", {}, format="json"),
            session_client.delete(f"{base}/states/{live_states['backlog'].id}/"),
            session_client.post(f"{base}/cycles/", {}, format="json"),
            session_client.post(f"{base}/modules/", {}, format="json"),
            session_client.delete(f"{base}/issue-labels/{live_states['backlog'].id}/"),
        ]

        assert [r.status_code for r in responses] == [400, 400, 400, 400, 400, 404]
        assert live_events.events == []


def test_draft_moved_to_a_project_publishes_its_cycle(
    session_client, workspace, live_events, live_project, live_states, create_user
):
    cycle = Cycle.objects.create(name="Cycle", project=live_project, owned_by=create_user)
    draft = DraftIssue.objects.create(name="Draft", project=live_project, workspace=workspace)
    # save() resets created_by outside a request
    DraftIssue.objects.filter(pk=draft.pk).update(created_by=create_user)

    response = ok(
        session_client.post(
            f"/api/workspaces/{workspace.slug}/draft-to-issue/{draft.id}/",
            {"name": "Draft", "cycle_id": str(cycle.id)},
            format="json",
        )
    )

    assert live_events.ids("issue", "created") == {str(response.data["id"])}
    assert live_events.ids("cycle", "created") == {str(response.data["id"])}


class TestSwitchAndFailures:
    def mutate(self, client, base, issue):
        ok(client.patch(f"{base}/issues/{issue.id}/", {"priority": "high"}, format="json"))
        ok(client.post(f"{base}/issue-labels/", {"name": "L"}, format="json"))

    @pytest.mark.parametrize("value", [None, "0", ""])
    def test_disabled_publishes_nothing(self, session_client, base, live_events, make_issue, monkeypatch, value):
        if value is None:
            monkeypatch.delenv("LIVE_EVENTS_ENABLED")
        else:
            monkeypatch.setenv("LIVE_EVENTS_ENABLED", value)

        self.mutate(session_client, base, make_issue())

        assert live_events.events == []

    def test_redis_failure_does_not_reach_the_request(self, session_client, base, live_events, make_issue, monkeypatch):
        def fail(channel, message):
            raise ConnectionError("redis down")

        monkeypatch.setattr(live_events, "publish", fail)

        self.mutate(session_client, base, make_issue())

        assert Issue.objects.get().priority == "high"


def test_payload_reaches_a_redis_subscriber(session_client, base, live_events, make_issue, monkeypatch, create_user):
    """End to end through the real Redis, read the way the live service reads it."""
    from plane.utils import live_events as module

    monkeypatch.setattr(module, "_publish_client", module._build_client)
    issue = make_issue()
    pubsub = redis_instance().pubsub(ignore_subscribe_messages=True)
    pubsub.psubscribe("plane:live-events:*")
    try:
        pubsub.get_message(timeout=5)
        before = time.time()
        ok(session_client.patch(f"{base}/issues/{issue.id}/", {"priority": "high"}, format="json"))
        message = None
        while message is None and time.time() < before + 5:
            message = pubsub.get_message(timeout=1)
    finally:
        pubsub.close()

    assert message is not None, "nothing received"
    assert message["channel"].decode() == f"plane:live-events:{issue.project_id}"
    payload = json.loads(message["data"])
    assert before <= payload.pop("ts") <= time.time()
    assert payload == {
        "v": 1,
        "project_id": str(issue.project_id),
        "kind": "issue",
        "verb": "updated",
        "issue_ids": [str(issue.id)],
        "actor_id": str(create_user.id),
        "settle": False,
    }


def test_endpoints_read_by_the_live_refresh_are_never_stale(
    session_client, workspace, base, live_events, live_project, live_states, settings, create_user
):
    """The web client refetches these on a metadata event, so a response cache there would hide the change."""
    settings.DEBUG = False  # cache_response stores nothing while DEBUG is on
    estimate = Estimate.objects.create(name="Before", type="categories", project=live_project)
    live_project.estimate = estimate
    live_project.save()
    label = Label.objects.create(name="Before", project=live_project)
    cycle = Cycle.objects.create(name="Before", project=live_project, owned_by=create_user)
    module = Module.objects.create(name="Before", project=live_project)
    state = live_states["completed"]
    slug = f"/api/workspaces/{workspace.slug}"
    reads = {
        f"{base}/states/": state,
        f"{slug}/states/": state,
        f"{base}/issue-labels/": label,
        f"{base}/cycles/": cycle,
        f"{slug}/cycles/": cycle,
        f"{base}/modules/": module,
        f"{slug}/modules/": module,
        f"{base}/estimates/": estimate,
    }

    def names():
        return {
            url: next(row["name"] for row in ok(session_client.get(url)).data if str(row["id"]) == str(item.id))
            for url, item in reads.items()
        }

    names()
    for url in (
        f"{base}/states/{state.id}/",
        f"{base}/issue-labels/{label.id}/",
        f"{base}/cycles/{cycle.id}/",
        f"{base}/modules/{module.id}/",
    ):
        ok(session_client.patch(url, {"name": "After"}, format="json"))
    payload = {"estimate": {"name": "After"}, "estimate_points": [{"id": "x", "value": "1"}]}
    ok(session_client.patch(f"{base}/estimates/{estimate.id}/", payload, format="json"))

    assert names() == dict.fromkeys(reads, "After")


def test_new_intake_item_is_published_once_it_is_in_the_intake(session_client, base, live_events, live_project):
    Intake.objects.create(name="Intake", project=live_project, is_default=True)
    live_events.probe = lambda: IntakeIssue.objects.filter(project=live_project).count()

    ok(session_client.post(f"{base}/intake-issues/", {"issue": {"name": "New"}}, format="json"))

    [in_intake] = [n for e, n in zip(live_events.events, live_events.seen) if e["kind"] == "intake"]
    assert in_intake == 1
    assert live_events.ids("intake", "created") == {str(IntakeIssue.objects.get(project=live_project).issue_id)}
