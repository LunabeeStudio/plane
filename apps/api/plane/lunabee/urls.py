# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

from django.urls import path

from plane.lunabee.views import (
    WorkItemClaimDetailAPIEndpoint,
    WorkItemClaimListAPIEndpoint,
    WorkItemClaimListCreateAPIEndpoint,
)

urlpatterns = [
    path(
        "workspaces/<str:slug>/projects/<uuid:project_id>/work-item-claims/",
        WorkItemClaimListAPIEndpoint.as_view(http_method_names=["get"]),
        name="work-item-claim-project-list",
    ),
    path(
        "workspaces/<str:slug>/projects/<uuid:project_id>/work-items/<uuid:issue_id>/claims/",
        WorkItemClaimListCreateAPIEndpoint.as_view(http_method_names=["get", "post"]),
        name="work-item-claim-list",
    ),
    path(
        "workspaces/<str:slug>/projects/<uuid:project_id>/work-items/<uuid:issue_id>/claims/<str:phase>/",
        WorkItemClaimDetailAPIEndpoint.as_view(http_method_names=["delete"]),
        name="work-item-claim-detail",
    ),
]
