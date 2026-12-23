# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

import json
import socket
import time
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
import redis
from django.core import serializers

from plane.bgtasks import issue_activities_task as task_module
from plane.db.models import CycleIssue
from plane.utils import live_events
from plane.utils.live_events import ALL_IDS, MAX_IDS, extract_issue_ids, publish_metadata_event, publish_work_item_event

pytestmark = pytest.mark.unit

A, B, C, D = (str(uuid4()) for _ in range(4))


def extract(type="issue.activity.updated", issue_id=None, requested=None, current=None, activities=None):
    return extract_issue_ids(type, issue_id, requested, current, activities)


class TestExtractIssueIds:
    def test_issue_id(self):
        assert extract(issue_id=A) == [A]

    @pytest.mark.parametrize("key", ["cycle_id", "module_id"])
    def test_issue_id_that_is_a_cycle_or_module_is_left_out(self, key):
        requested = json.dumps({key: A, "issues": [B, C]})
        assert extract("cycle.activity.deleted", A, requested) == [B, C]

    @pytest.mark.parametrize("key", ["issues", "cycles_list", "modules_list"])
    def test_requested_lists(self, key):
        assert extract("cycle.activity.created", None, json.dumps({key: [A, B]})) == [A, B]

    def test_queryset_repr(self):
        requested = json.dumps({"modules_list": f"<SoftDeletionQuerySet [UUID('{A}'), UUID('{B.upper()}')]>"})
        assert extract("module.activity.created", None, requested) == [A, B]

    @pytest.mark.parametrize("key", ["updated_cycle_issues", "updated_module_issues"])
    def test_updated_records(self, key):
        current = json.dumps({key: [{"issue_id": A, "old_cycle_id": C}, {"issue_id": B}]})
        assert extract("cycle.activity.created", None, None, current) == [A, B]

    @pytest.mark.parametrize("key", ["created_cycle_issues", "created_module_issues"])
    def test_created_records(self, key):
        records = serializers.serialize("json", [CycleIssue(issue_id=A, cycle_id=C, project_id=D)])
        assert extract("cycle.activity.created", None, None, json.dumps({key: records})) == [A]
        assert extract("cycle.activity.created", None, None, json.dumps({key: json.loads(records)})) == [A]

    def test_transfer_shape(self):
        current = {"updated_cycle_issues": [{"issue_id": A}], "created_cycle_issues": []}
        assert extract("cycle.activity.created", None, '{"cycles_list": []}', json.dumps(current)) == [A]

    def test_activity_rows(self):
        rows = [SimpleNamespace(issue_id=A), SimpleNamespace(issue_id=None), SimpleNamespace(issue_id=B)]
        assert extract(issue_id=A, activities=rows) == [A, B]

    # the external API sends `parent`, the web app `parent_id`
    @pytest.mark.parametrize("key", ["parent", "parent_id"])
    def test_old_and_new_parent(self, key):
        assert extract(issue_id=A, requested=json.dumps({key: B}), current=json.dumps({key: C})) == [A, B, C]

    def test_expanded_parent_and_dict_input(self):
        assert extract(issue_id=A, current={"parent": {"id": B}}) == [A, B]

    def test_parent_only_for_issue_types(self):
        assert extract("comment.activity.created", A, json.dumps({"parent": B})) == [A]

    def test_related_issue_only_for_relation_types(self):
        requested = json.dumps({"related_issue": B})
        assert extract("issue_relation.activity.deleted", A, requested) == [A, B]
        assert extract("issue.activity.updated", A, requested) == [A]

    def test_duplicates_are_merged(self):
        assert extract(issue_id=A, requested=json.dumps({"issues": [A, B, B]})) == [A, B]

    def test_too_many_ids(self):
        ids = [str(uuid4()) for _ in range(MAX_IDS + 1)]
        assert extract("cycle.activity.created", None, json.dumps({"cycles_list": ids[:-1]})) == ids[:-1]
        assert extract("cycle.activity.created", None, json.dumps({"cycles_list": ids})) == ALL_IDS

    def test_unknown_set(self):
        assert extract(issue_id=None) == ALL_IDS

    @pytest.mark.parametrize(
        "bad", ["not json", "[]", "null", "3", {"issues": 5}, {"issues": ["x", None]}, {"parent": []}, b"\xff"]
    )
    def test_invalid_input(self, bad):
        assert extract(issue_id=A, requested=bad, current=bad) in ([A], ALL_IDS)

    def test_invalid_issue_id(self):
        assert extract(issue_id="None") == []

    def test_unexpected_error_means_everything(self):
        assert extract(issue_id=A, activities=5) == ALL_IDS


@pytest.fixture
def client(monkeypatch):
    client = MagicMock()
    monkeypatch.setenv("LIVE_EVENTS_ENABLED", "1")
    monkeypatch.setattr(live_events, "_publish_client", lambda: client)
    return client


def sent(client):
    [(channel, message)] = [c.args for c in client.publish.call_args_list]
    return channel, json.loads(message)


class TestPublish:
    def test_payload(self, client):
        assert publish_work_item_event(D, [A, A, B], "issue", "updated", C) is True

        channel, payload = sent(client)
        assert channel == f"plane:live-events:{D}"
        assert isinstance(payload.pop("ts"), float)
        assert payload == {
            "v": 1,
            "project_id": D,
            "kind": "issue",
            "verb": "updated",
            "issue_ids": [A, B],
            "actor_id": C,
            "settle": False,
        }

    def test_too_many_ids(self, client):
        publish_work_item_event(D, [uuid4() for _ in range(MAX_IDS + 1)], "issue", "updated", None)

        _, payload = sent(client)
        assert payload["issue_ids"] == ALL_IDS
        assert payload["actor_id"] is None

    def test_no_ids(self, client):
        assert publish_work_item_event(D, [], "issue", "updated", C) is False
        client.publish.assert_not_called()

    def test_metadata(self, client):
        assert publish_metadata_event(D, "state", "deleted", C, settle=True) is True

        _, payload = sent(client)
        assert (payload["kind"], payload["issue_ids"], payload["settle"]) == ("state", ALL_IDS, True)

    def test_unknown_metadata_kind(self, client):
        assert publish_metadata_event(D, "page", "updated", C) is False
        client.publish.assert_not_called()

    @pytest.mark.parametrize("value", [None, "", "0", "true"])
    def test_disabled_never_connects(self, monkeypatch, value):
        build = MagicMock()
        monkeypatch.setattr(live_events, "_publish_client", build)
        monkeypatch.delenv("LIVE_EVENTS_ENABLED", raising=False)
        if value is not None:
            monkeypatch.setenv("LIVE_EVENTS_ENABLED", value)

        assert publish_work_item_event(D, [A], "issue", "updated", C) is False
        assert publish_metadata_event(D, "state", "updated", C) is False
        build.assert_not_called()

    def test_redis_error_is_logged_without_its_message(self, client, monkeypatch):
        logger = MagicMock()
        monkeypatch.setattr(live_events, "logger", logger)
        client.publish.side_effect = redis.ConnectionError("redis://user:secret@host")

        assert publish_work_item_event(D, [A], "issue", "updated", C) is False
        assert "secret" not in str(logger.mock_calls)

    def test_hung_redis_gives_up(self, monkeypatch):
        """A server that accepts and never answers costs one timeout, not more."""
        monkeypatch.setenv("LIVE_EVENTS_ENABLED", "1")
        with socket.create_server(("127.0.0.1", 0)) as server:
            url = f"redis://127.0.0.1:{server.getsockname()[1]}/"
            monkeypatch.setattr(live_events.settings, "REDIS_URL", url)
            monkeypatch.setattr(live_events.settings, "REDIS_SSL", False)
            monkeypatch.setattr(live_events, "_publish_client", live_events._build_client)
            start = time.monotonic()

            assert publish_work_item_event(D, [A], "issue", "updated", C) is False

        assert time.monotonic() - start < 2 * live_events.SOCKET_TIMEOUT_SECONDS


class TestClient:
    def test_is_reused(self, monkeypatch):
        monkeypatch.setattr(live_events, "_client", None)
        monkeypatch.setattr(live_events, "_client_pid", None)
        assert live_events._publish_client() is live_events._publish_client()

    def test_is_rebuilt_after_a_fork(self, monkeypatch):
        monkeypatch.setattr(live_events, "_client", "parent client")
        monkeypatch.setattr(live_events, "_client_pid", -1)
        assert live_events._publish_client() != "parent client"

    def test_tls_uses_the_same_options_as_the_shared_client(self, monkeypatch):
        """Credentials and certificate checks must match plane.settings.redis.redis_instance."""
        kwargs = {"ssl_cert_reqs": "required", "ssl_check_hostname": True}
        monkeypatch.setattr(live_events.settings, "REDIS_URL", "rediss://user:pass@redis.example:6380/")
        monkeypatch.setattr(live_events.settings, "REDIS_SSL", True)
        monkeypatch.setattr(live_events.settings, "REDIS_SSL_KWARGS", kwargs, raising=False)

        options = live_events._build_client().connection_pool.connection_kwargs

        assert (options["username"], options["password"]) == ("user", "pass")
        assert options["ssl_cert_reqs"] == "required"
        assert options["ssl_check_hostname"] is True
        assert options["socket_timeout"] == live_events.SOCKET_TIMEOUT_SECONDS


class TestActivityTask:
    def test_malformed_type_never_raises(self):
        task_module._publish_live_event("nonsense", None, None, A, B, D, [])

    def test_kinds_without_a_board_effect_are_skipped(self, client):
        task_module._publish_live_event("issue_vote.activity.created", None, None, A, B, D, [])
        client.publish.assert_not_called()

    def test_unknown_project_publishes_nothing(self, db, client):
        for project_id in ("None", str(uuid4())):
            task_module.issue_activity("issue.activity.updated", "{}", "{}", A, B, project_id, 0)
        client.publish.assert_not_called()
