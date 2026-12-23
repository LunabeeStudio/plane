# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""External API (v1) mutations publish the same live events as the web app."""

import pytest

from plane.db.models import Cycle, Intake, IntakeIssue, Issue, Module

pytestmark = [pytest.mark.contract, pytest.mark.django_db]


@pytest.fixture
def base(workspace, live_project):
    return f"/api/v1/workspaces/{workspace.slug}/projects/{live_project.id}"


def ok(response):
    assert response.status_code < 300, getattr(response, "data", response)
    return response


def assert_metadata(live_events, kind, verb, settle=False):
    [event] = live_events.named(kind, verb)
    assert event["issue_ids"] == "*"
    assert event["settle"] is settle


def test_work_item_create_update_delete(api_key_client, base, live_events, live_states, create_user):
    issue_id = str(ok(api_key_client.post(f"{base}/work-items/", {"name": "New"}, format="json")).data["id"])
    assert live_events.ids("issue", "created") == {issue_id}

    ok(
        api_key_client.patch(
            f"{base}/work-items/{issue_id}/",
            {"state": str(live_states["completed"].id), "assignees": [str(create_user.id)]},
            format="json",
        )
    )
    assert live_events.ids("issue", "updated") == {issue_id}

    ok(api_key_client.delete(f"{base}/work-items/{issue_id}/"))
    assert live_events.ids("issue", "deleted") == {issue_id}
    assert {e["actor_id"] for e in live_events.events} == {str(create_user.id)}


def test_reparent_and_delete_name_the_parents(api_key_client, base, live_events, make_issue):
    old, new = make_issue("Old parent"), make_issue("New parent")
    child = make_issue("Child", parent=old)

    ok(api_key_client.patch(f"{base}/work-items/{child.id}/", {"parent": str(new.id)}, format="json"))
    assert live_events.ids("issue", "updated") == {str(child.id), str(old.id), str(new.id)}

    ok(api_key_client.delete(f"{base}/work-items/{child.id}/"))
    assert live_events.ids("issue", "deleted") == {str(child.id), str(new.id)}


def test_cycle(api_key_client, base, live_events, live_project, make_issue):
    issue = make_issue()
    ok(api_key_client.post(f"{base}/cycles/", {"name": "C"}, format="json"))
    assert_metadata(live_events, "cycle_definition", "created")
    cycle = Cycle.objects.get(project=live_project)

    url = f"{base}/cycles/{cycle.id}/cycle-issues/"
    ok(api_key_client.post(url, {"issues": [str(issue.id)]}, format="json"))
    assert live_events.ids("cycle", "created") == {str(issue.id)}

    ok(api_key_client.delete(f"{url}{issue.id}/"))
    assert live_events.ids("cycle", "deleted") == {str(issue.id)}

    ok(api_key_client.patch(f"{base}/cycles/{cycle.id}/", {"name": "C2"}, format="json"))
    assert_metadata(live_events, "cycle_definition", "updated")

    ok(api_key_client.delete(f"{base}/cycles/{cycle.id}/"))
    assert_metadata(live_events, "cycle_definition", "deleted", settle=True)


def test_module(api_key_client, base, live_events, live_project, make_issue):
    # more than 20, where the repr of a queryset is cut short
    ids = {str(make_issue(f"Item {i}").id) for i in range(25)}
    ok(api_key_client.post(f"{base}/modules/", {"name": "M"}, format="json"))
    assert_metadata(live_events, "module_definition", "created")
    module = Module.objects.get(project=live_project)

    url = f"{base}/modules/{module.id}/module-issues/"
    ok(api_key_client.post(url, {"issues": sorted(ids)}, format="json"))
    assert live_events.ids("module", "created") == ids

    removed = min(ids)
    ok(api_key_client.delete(f"{url}{removed}/"))
    assert live_events.ids("module", "deleted") == {removed}

    ok(api_key_client.patch(f"{base}/modules/{module.id}/", {"name": "M2"}, format="json"))
    assert_metadata(live_events, "module_definition", "updated")

    Module.objects.filter(pk=module.id).update(status="completed")
    ok(api_key_client.post(f"{base}/modules/{module.id}/archive/"))
    assert_metadata(live_events, "module_definition", "archived")

    ok(api_key_client.delete(f"{base}/archived-modules/{module.id}/unarchive/"))
    assert_metadata(live_events, "module_definition", "unarchived")

    ok(api_key_client.delete(f"{base}/modules/{module.id}/"))
    assert_metadata(live_events, "module_definition", "deleted", settle=True)


def test_state(api_key_client, base, live_events, live_states):
    payload = {"name": "S", "color": "#ffffff", "group": "started"}
    state_id = ok(api_key_client.post(f"{base}/states/", payload, format="json")).data["id"]
    assert_metadata(live_events, "state", "created")

    ok(api_key_client.patch(f"{base}/states/{state_id}/", {"name": "S2"}, format="json"))
    assert_metadata(live_events, "state", "updated")

    ok(api_key_client.delete(f"{base}/states/{state_id}/"))
    assert_metadata(live_events, "state", "deleted", settle=True)


def test_label(api_key_client, base, live_events):
    label_id = ok(api_key_client.post(f"{base}/labels/", {"name": "L"}, format="json")).data["id"]
    assert_metadata(live_events, "label", "created")

    ok(api_key_client.patch(f"{base}/labels/{label_id}/", {"name": "L2"}, format="json"))
    assert_metadata(live_events, "label", "updated")

    ok(api_key_client.delete(f"{base}/labels/{label_id}/"))
    assert_metadata(live_events, "label", "deleted", settle=True)


def test_intake_work_item_edit_is_published_after_the_write(
    api_key_client, base, live_events, live_project, make_issue
):
    issue = make_issue("Before")
    intake = Intake.objects.create(name="Intake", project=live_project, is_default=True)
    IntakeIssue.objects.create(intake=intake, issue=issue, project=live_project)
    live_events.probe = lambda: Issue.objects.get(pk=issue.id).name

    ok(api_key_client.patch(f"{base}/intake-issues/{issue.id}/", {"issue": {"name": "After"}}, format="json"))

    names = [n for e, n in zip(live_events.events, live_events.seen) if e["kind"] == "issue"]
    assert names[-1] == "After"


def test_new_intake_item_is_published_once_it_is_in_the_intake(api_key_client, base, live_events, live_project):
    Intake.objects.create(name="Intake", project=live_project, is_default=True)
    live_events.probe = lambda: IntakeIssue.objects.filter(project=live_project).count()

    ok(api_key_client.post(f"{base}/intake-issues/", {"issue": {"name": "New"}}, format="json"))

    [in_intake] = [n for e, n in zip(live_events.events, live_events.seen) if e["kind"] == "intake"]
    assert in_intake == 1
    assert live_events.ids("intake", "created") == {str(IntakeIssue.objects.get(project=live_project).issue_id)}


def test_disabled_publishes_nothing(api_key_client, base, live_events, live_states, monkeypatch):
    monkeypatch.delenv("LIVE_EVENTS_ENABLED")

    ok(api_key_client.post(f"{base}/work-items/", {"name": "New"}, format="json"))
    ok(api_key_client.post(f"{base}/labels/", {"name": "L"}, format="json"))

    assert live_events.events == []
