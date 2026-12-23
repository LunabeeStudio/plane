# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import json

import pytest

from plane.celery import app as celery_app
from plane.db.models import Issue, Project, ProjectMember, State
from plane.utils import live_events as live_events_module

# Must stay in step with EVENT_KINDS and EVENT_VERBS in apps/live/src/events/hub.ts: the hub drops anything else.
HUB_KINDS = {
    "issue",
    "comment",
    "cycle",
    "module",
    "link",
    "attachment",
    "issue_relation",
    "issue_reaction",
    "comment_reaction",
    "intake",
    "state",
    "label",
    "cycle_definition",
    "module_definition",
    "estimate",
}
HUB_VERBS = {"created", "updated", "deleted", "removed", "archived", "unarchived", "restored"}


class LiveEventRecorder:
    """Stands in for the Redis client and keeps what would have been published.

    Set ``probe`` to a callable to also record, at each publish, what a client
    that refetches right away would read from the database.
    """

    def __init__(self):
        self.events = []
        self.seen = []
        self.probe = None

    def publish(self, channel, message):
        payload = json.loads(message)
        assert channel == f"plane:live-events:{payload['project_id']}"
        assert payload["kind"] in HUB_KINDS
        assert payload["verb"] in HUB_VERBS
        self.events.append(payload)
        self.seen.append(self.probe() if self.probe else None)

    def clear(self):
        self.events.clear()
        self.seen.clear()

    def named(self, kind, verb):
        return [e for e in self.events if (e["kind"], e["verb"]) == (kind, verb)]

    def ids(self, kind, verb):
        """Every work item id sent for this kind and verb."""
        return {i for e in self.named(kind, verb) for i in e["issue_ids"]}


@pytest.fixture
def live_events(monkeypatch):
    """Live events on, activity tasks run in-process, publishes recorded instead of sent."""
    recorder = LiveEventRecorder()
    monkeypatch.setenv("LIVE_EVENTS_ENABLED", "1")
    monkeypatch.setattr(live_events_module, "_publish_client", lambda: recorder)
    monkeypatch.setattr(celery_app.conf, "task_always_eager", True)
    monkeypatch.setattr(celery_app.conf, "task_eager_propagates", False)
    return recorder


@pytest.fixture
def live_project(db, workspace, create_user):
    project = Project.objects.create(
        name="Live", identifier="LIVE", workspace=workspace, created_by=create_user, cycle_view=True, module_view=True
    )
    ProjectMember.objects.create(project=project, member=create_user, role=20, is_active=True)
    return project


@pytest.fixture
def live_states(live_project, workspace):
    return {
        group: State.objects.create(
            name=group, color="#000000", group=group, default=group == "backlog", project=live_project
        )
        for group in ("backlog", "completed")
    }


@pytest.fixture
def make_issue(live_project, live_states, create_user):
    def make(name="Work item", state="backlog", **kwargs):
        return Issue.objects.create(
            name=name, project=live_project, state=live_states[state], created_by=create_user, **kwargs
        )

    return make
