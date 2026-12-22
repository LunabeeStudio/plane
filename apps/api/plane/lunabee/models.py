# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

# Django imports
from django.db import models
from django.db.models import Q

# Module imports
from plane.db.models import ProjectBaseModel


class WorkItemClaim(ProjectBaseModel):
    """A lock on one phase of a work item, held by one agent.

    Assignees cannot serve as a lock: a PATCH of the assignee list is read-modify-write, so two
    clients that both read "unassigned" both win, and one account runs many agents (tools, CI,
    several working copies). A claim is created under a row lock on its work item and is unique per
    (work item, phase), so exactly one claimer wins. `created_by` is the account that took it."""

    issue = models.ForeignKey("db.Issue", on_delete=models.CASCADE, related_name="claims")
    phase = models.CharField(max_length=64)
    # Who holds it within the account: e.g. "<host>:<working copy>".
    agent = models.CharField(max_length=255)
    # Client data kept with the claim and returned as is.
    metadata = models.JSONField(default=dict, blank=True)

    class Meta:
        verbose_name = "Work Item Claim"
        verbose_name_plural = "Work Item Claims"
        db_table = "work_item_claims"
        ordering = ("created_at",)
        constraints = [
            models.UniqueConstraint(
                fields=["issue", "phase"],
                condition=Q(deleted_at__isnull=True),
                name="work_item_claim_unique_issue_phase_when_deleted_at_null",
            )
        ]

    def __str__(self):
        return f"{self.issue_id} {self.phase} {self.agent}"
