# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""Whether a work item is blocked: a ``blocked_by`` relation to a work item that is not completed or cancelled."""

# Django imports
from django.db.models import Exists, OuterRef

# Module imports
from plane.db.models import Issue, IssueRelation, StateGroup
from plane.db.models.issue import IssueRelationChoices

CLOSED_STATE_GROUPS = [StateGroup.COMPLETED.value, StateGroup.CANCELLED.value]


def is_blocked_annotation():
    """An ``is_blocked`` expression for an Issue queryset.

    Blockers are the ones the relation list shows (``issue_objects``), so deleted and archived ones do not count.
    """
    return Exists(
        Issue.issue_objects.filter(
            issue_related__issue_id=OuterRef("pk"),
            issue_related__relation_type=IssueRelationChoices.BLOCKED_BY,
            issue_related__deleted_at__isnull=True,
        ).exclude(state__group__in=CLOSED_STATE_GROUPS)
    )


def blocked_ids_by_project(blocker_ids):
    """The work items that ``blocker_ids`` block, as ``{project_id: [issue_id, ...]}``.

    Deleted relations are included: this is used to refresh work items after a relation or a blocker was deleted.
    """
    rows = (
        IssueRelation.all_objects.filter(
            relation_type=IssueRelationChoices.BLOCKED_BY,
            related_issue_id__in=blocker_ids,
            issue__deleted_at__isnull=True,
        )
        .order_by()
        .values_list("issue__project_id", "issue_id")
        .distinct()
    )
    result = {}
    for project_id, issue_id in rows:
        result.setdefault(str(project_id), []).append(str(issue_id))
    return result
