# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

# Third party imports
from rest_framework import serializers

# Module imports
from plane.lunabee.models import WorkItemClaim


class WorkItemClaimSerializer(serializers.ModelSerializer):
    work_item = serializers.UUIDField(source="issue_id", read_only=True)
    sequence_id = serializers.IntegerField(source="issue.sequence_id", read_only=True)

    class Meta:
        model = WorkItemClaim
        fields = ["id", "work_item", "sequence_id", "phase", "agent", "metadata", "created_by", "created_at"]
        read_only_fields = fields


class WorkItemClaimCreateSerializer(serializers.Serializer):
    phase = serializers.RegexField(r"^[a-z0-9][a-z0-9_-]{0,63}$")
    agent = serializers.CharField(max_length=255)
    metadata = serializers.DictField(required=False, default=dict)
    # Also refuse when the work item holds a claim on any other phase: one holder per work item.
    exclusive = serializers.BooleanField(required=False, default=False)
