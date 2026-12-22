# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

# Django imports
from django.db import IntegrityError, transaction

# Third party imports
from rest_framework import status
from rest_framework.response import Response

# drf-spectacular imports
from drf_spectacular.utils import OpenApiResponse, extend_schema

# Module imports
from plane.api.views.base import BaseAPIView
from plane.api.views.issue import guest_cannot_view_issue, is_restricted_guest
from plane.app.permissions import ProjectEntityPermission
from plane.db.models import Issue
from plane.lunabee.models import WorkItemClaim
from plane.lunabee.serializers import WorkItemClaimCreateSerializer, WorkItemClaimSerializer

CONFLICT = OpenApiResponse(description="Held by another agent, or another phase is held and `exclusive` was sent")


def _claims(slug, project_id):
    return WorkItemClaim.objects.filter(
        workspace__slug=slug, project_id=project_id, project__archived_at__isnull=True
    ).select_related("issue")


class WorkItemClaimListAPIEndpoint(BaseAPIView):
    """Every live claim of a project."""

    permission_classes = [ProjectEntityPermission]
    # A lock read from a lagging replica could miss a claim just taken.
    use_read_replica = False

    @extend_schema(
        operation_id="list_project_work_item_claims",
        tags=["Work Item Claims"],
        responses={200: WorkItemClaimSerializer(many=True)},
    )
    def get(self, request, slug, project_id):
        claims = _claims(slug, project_id)
        if is_restricted_guest(request.user.id, project_id, slug):
            claims = claims.filter(issue__created_by=request.user)
        return self.paginate(
            request=request,
            queryset=claims.order_by("created_at"),
            on_results=lambda found: WorkItemClaimSerializer(found, many=True).data,
        )


class WorkItemClaimListCreateAPIEndpoint(BaseAPIView):
    """A work item's claims, and taking one."""

    permission_classes = [ProjectEntityPermission]
    use_read_replica = False

    def _issue(self, request, slug, project_id, issue_id, lock=False):
        issues = Issue.objects.filter(workspace__slug=slug, project_id=project_id, project__archived_at__isnull=True)
        if lock:
            # Serializes every claimer of this work item, whatever the phase, so `exclusive` checks and the insert
            # see one consistent set of claims.
            issues = issues.select_for_update(of=("self",))
        issue = issues.get(pk=issue_id)
        if guest_cannot_view_issue(request.user.id, issue, slug):
            raise Issue.DoesNotExist()
        return issue

    @extend_schema(
        operation_id="list_work_item_claims",
        tags=["Work Item Claims"],
        responses={200: WorkItemClaimSerializer(many=True)},
    )
    def get(self, request, slug, project_id, issue_id):
        issue = self._issue(request, slug, project_id, issue_id)
        claims = _claims(slug, project_id).filter(issue=issue).order_by("created_at")
        return Response(WorkItemClaimSerializer(claims, many=True).data)

    @extend_schema(
        operation_id="create_work_item_claim",
        tags=["Work Item Claims"],
        request=WorkItemClaimCreateSerializer,
        responses={
            200: OpenApiResponse(
                description="Already held by the same agent and account", response=WorkItemClaimSerializer
            ),
            201: WorkItemClaimSerializer,
            409: CONFLICT,
        },
    )
    def post(self, request, slug, project_id, issue_id):
        """Take a claim: atomic, one holder per (work item, phase). A retry by its holder (same agent, same account)
        answers 200 with the claim it holds; anyone else gets 409 and the holding claim."""
        serializer = WorkItemClaimCreateSerializer(data=request.data)
        if not serializer.is_valid():
            return Response(serializer.errors, status=status.HTTP_400_BAD_REQUEST)
        data = serializer.validated_data
        with transaction.atomic():
            issue = self._issue(request, slug, project_id, issue_id, lock=True)
            held = list(WorkItemClaim.objects.filter(issue=issue).select_related("issue").order_by("created_at"))
            same = next((c for c in held if c.phase == data["phase"]), None)
            if same and same.agent == data["agent"] and same.created_by_id == request.user.id:
                return Response(WorkItemClaimSerializer(same).data, status=status.HTTP_200_OK)
            blocking = same or (held[0] if data["exclusive"] and held else None)
            if blocking:
                return _conflict(blocking)
            try:
                with transaction.atomic():
                    claim = WorkItemClaim.objects.create(
                        issue=issue,
                        project_id=project_id,
                        phase=data["phase"],
                        agent=data["agent"],
                        metadata=data["metadata"],
                    )
            except IntegrityError:  # the unique constraint backs the row lock up
                return _conflict(WorkItemClaim.objects.select_related("issue").get(issue=issue, phase=data["phase"]))
        return Response(WorkItemClaimSerializer(claim).data, status=status.HTTP_201_CREATED)


class WorkItemClaimDetailAPIEndpoint(BaseAPIView):
    """Releasing a claim. Any project member may: a stuck claim must not need its holder."""

    permission_classes = [ProjectEntityPermission]
    use_read_replica = False

    @extend_schema(
        operation_id="delete_work_item_claim",
        tags=["Work Item Claims"],
        responses={204: None, 404: OpenApiResponse(description="No claim on this phase")},
    )
    def delete(self, request, slug, project_id, issue_id, phase):
        issue = Issue.objects.get(
            workspace__slug=slug, project_id=project_id, project__archived_at__isnull=True, pk=issue_id
        )
        if guest_cannot_view_issue(request.user.id, issue, slug):
            raise Issue.DoesNotExist()
        # Hard delete: a claim is a lock, not a record; the work item's comments tell its story.
        deleted, _ = WorkItemClaim.objects.filter(issue=issue, phase=phase).delete(soft=False)
        if not deleted:
            return Response({"error": "No claim on this phase"}, status=status.HTTP_404_NOT_FOUND)
        return Response(status=status.HTTP_204_NO_CONTENT)


def _conflict(claim):
    return Response(
        {
            "error": f"Claimed by {claim.agent} since {claim.created_at.isoformat()}",
            "claim": WorkItemClaimSerializer(claim).data,
        },
        status=status.HTTP_409_CONFLICT,
    )
