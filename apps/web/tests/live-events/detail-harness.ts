/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import type { TIssue, TIssueComment, TIssueLink } from "@plane/types";
import { EIssueServiceType } from "@plane/types";
import { IssueDetail } from "@/store/issue/issue-details/root.store";
import { ME, PROJECT, makeBoard, makeIssue } from "./apply-harness";

/** A delay for the answers of an endpoint: the server state is read when the request arrives. */
export type TDelays = { retrieve: number; comments: number; lists: number };

export const makeComment = (id: string, minute: number, comment_html = `<p>${id}</p>`): TIssueComment =>
  ({
    id,
    comment_html,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
    comment_reactions: [],
  }) as unknown as TIssueComment;

const later = <T>(value: T, ms: number): Promise<T> => {
  const answer = structuredClone(value);
  if (ms === 0) return Promise.resolve(answer);
  return new Promise((resolve) => setTimeout(() => resolve(answer), ms));
};

/** The board of apply-harness with the real detail stores and one open peek (work item "t1"). */
export const makePeek = async (issue: Partial<TIssue> = {}) => {
  const board = makeBoard({ issues: [makeIssue("t1", { description_html: "<p>old</p>", ...issue }), makeIssue("t2")] });
  const { server, store } = board;
  // the list endpoints do not return the description
  const readItems = server.service.retrieveIssues.getMockImplementation()!;
  server.service.retrieveIssues.mockImplementation(async (...args) =>
    (await readItems(...args)).map(({ description_html: _omitted, ...issue }) => issue as TIssue)
  );
  const root = store.rootIssueStore;
  const detail = new IssueDetail(root, EIssueServiceType.ISSUES);
  Object.assign(root, { issueDetail: detail, projectIssues: store, currentUserId: ME });
  Object.assign(root.rootStore.state, { fetchProjectStates: async () => [] });
  Object.assign(board.deps, { issueDetail: detail });
  detail.peekIssue = { workspaceSlug: "ws", projectId: PROJECT, issueId: "t1" };

  const delays: TDelays = { retrieve: 0, comments: 0, lists: 0 };
  const remote = {
    comments: [] as TIssueComment[],
    links: [] as TIssueLink[],
    subIssues: [] as string[],
    relations: { blocking: [] as string[] },
    subscribed: false,
  };
  const children = (ids: string[]) => ids.map((id) => server.issues.get(id)!);
  const calls = { retrieve: 0, comments: [] as object[] };
  Object.assign(detail.issue, {
    issueService: {
      retrieve: (_slug: string, _projectId: string, id: string) => {
        calls.retrieve++;
        const details = { issue_link: remote.links, issue_reactions: [], issue_attachments: [] };
        return later({ ...server.issues.get(id)!, ...details, is_subscribed: remote.subscribed }, delays.retrieve);
      },
    },
  });
  // the requests with a body are replaced below the service methods, which count them as local edits
  const { issueCommentService } = detail.comment as unknown as { issueCommentService: object };
  Object.assign(Reflect.get(board.applier, "detail"), { commentService: issueCommentService });
  Object.assign(issueCommentService, {
    getIssueComments: (_s: string, _p: string, _id: string, params: { created_at__gt?: string }) => {
      calls.comments.push(params);
      const after = params.created_at__gt ?? "";
      return later(
        remote.comments.filter(({ created_at }) => created_at > after),
        delays.comments
      );
    },
    createIssueComment: async (_s: string, _p: string, _id: string, data: TIssueComment) => {
      remote.comments.push(data);
      return data;
    },
    patch: async (url: string, data: Partial<TIssueComment>) => {
      await later(undefined, 100);
      remote.comments = remote.comments.map((comment) =>
        url.endsWith(`/comments/${comment.id}/`) ? { ...comment, ...data } : comment
      );
      return { data };
    },
    deleteIssueComment: async (_s: string, _p: string, _id: string, id: string) => {
      remote.comments = remote.comments.filter((comment) => comment.id !== id);
    },
  });
  Object.assign(detail.activity, { issueActivityService: { getIssueActivities: async () => [] } });
  Object.assign(detail.subIssues, {
    issueService: {
      subIssues: () => later({ sub_issues: children(remote.subIssues), state_distribution: {} }, delays.lists),
      addSubIssues: async (_s: string, _p: string, _id: string, data: { sub_issue_ids: string[] }) => {
        remote.subIssues.push(...data.sub_issue_ids);
        return { sub_issues: children(data.sub_issue_ids), state_distribution: {} };
      },
    },
  });
  Object.assign(detail.relation, {
    issueRelationService: {
      listIssueRelations: () => later({ blocking: children(remote.relations.blocking) }, delays.lists),
    },
  });
  Object.assign((detail.subscription as unknown as { issueService: object }).issueService, {
    post: async () => {
      await later(undefined, 1000);
      remote.subscribed = true;
    },
  });
  await board.load();
  return { ...board, detail, remote, delays, calls };
};
