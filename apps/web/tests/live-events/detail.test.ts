/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TInboxIssue, TIssueLink } from "@plane/types";
import { ProjectInboxStore } from "@/store/inbox/project-inbox.store";
import type { CoreRootStore } from "@/store/root.store";
import { unsavedInput } from "@/lib/live-events/unsaved-input";
import { PROJECT, makeIssue } from "./apply-harness";
import { makeComment, makePeek } from "./detail-harness";

// breaks an import cycle through the root store
vi.mock("@/lib/store-context", () => {
  const rootStore = { projectRoot: { project: { getProjectIdentifierById: () => "P" } } };
  return { store: rootStore, rootStore, StoreContext: {} };
});
const live = vi.hoisted(() => ({ state: "connected" }));
vi.mock("@/lib/live-events/client", () => ({ getLiveEventsClient: () => ({ getConnectionStatus: () => live }) }));

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const SETTLED_MS = 10_000;
const FLUSH_MS = 350;

let clock = Date.UTC(2027, 0, 1);
let peeks: Awaited<ReturnType<typeof makePeek>>[] = [];
const peek = async (...args: Parameters<typeof makePeek>) => {
  const created = await makePeek(...args);
  peeks.push(created);
  return created;
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime((clock += 24 * 60 * 60_000));
  live.state = "connected";
});
afterEach(async () => {
  await wait(SETTLED_MS); // the edits in flight are shared by all tests
  peeks.forEach(({ applier }) => applier.dispose());
  peeks = [];
  vi.useRealTimers();
});

describe("a detail read and a local edit", () => {
  it("shows a remote change", async () => {
    const p = await peek();
    p.server.set("t1", { description_html: "<p>remote</p>", priority: "high" });
    p.emit("t1");
    await wait(SETTLED_MS);
    expect(p.issueMap.getIssueById("t1")).toMatchObject({ description_html: "<p>remote</p>", priority: "high" });
  });

  it("does not write an answer that is older than the edit, and reads again", async () => {
    const p = await peek();
    p.delays.retrieve = 1000;
    p.emit("t1");
    await wait(FLUSH_MS);
    expect(p.calls.retrieve).toBe(1);
    await p.store.updateIssue("ws", PROJECT, "t1", { priority: "urgent" });
    p.server.set("t1", { description_html: "<p>remote</p>" });
    await wait(1000);
    expect(p.issueMap.getIssueById("t1")!.priority).toBe("urgent");
    await wait(SETTLED_MS);
    expect(p.issueMap.getIssueById("t1")).toMatchObject({
      priority: "urgent",
      description_html: "<p>remote</p>",
    });
  });

  it("does not write an answer read while an edit is being saved", async () => {
    const p = await peek();
    p.emit("t1");
    await wait(FLUSH_MS);
    p.emit("t1");
    await wait(FLUSH_MS);
    // the PATCH reaches the server after the trailing read would have
    p.server.service.patchIssue.mockImplementationOnce(async (_s, _p, id, data) => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      p.server.set(id, data);
    });
    void p.store.updateIssue("ws", PROJECT, "t1", { priority: "urgent" });
    for (let i = 0; i < 30; i++) {
      await wait(200);
      expect(p.issueMap.getIssueById("t1")!.priority).toBe("urgent");
    }
    await wait(SETTLED_MS);
    expect(p.issueMap.getIssueById("t1")!.priority).toBe("urgent");
  });

  it("writes nothing after the applier was disposed", async () => {
    const p = await peek();
    p.delays.retrieve = 1000;
    p.server.set("t1", { description_html: "<p>remote</p>" });
    p.emit("t1");
    await wait(FLUSH_MS);
    p.applier.dispose();
    await wait(SETTLED_MS);
    expect(p.issueMap.getIssueById("t1")!.description_html).toBe("<p>old</p>");
  });
});

describe("unsaved input", () => {
  it("keeps the field being typed, applies the others, and reads again once it is released", async () => {
    const p = await peek();
    unsavedInput.hold("t1", "description_html");
    p.server.set("t1", { description_html: "<p>remote</p>", priority: "high" });
    p.emit("t1");
    p.resync();
    await wait(SETTLED_MS);
    expect(p.issueMap.getIssueById("t1")).toMatchObject({ description_html: "<p>old</p>", priority: "high" });
    unsavedInput.release("t1", "description_html");
    await wait(SETTLED_MS);
    expect(p.issueMap.getIssueById("t1")!.description_html).toBe("<p>remote</p>");
  });

  it("changes nothing without live updates", async () => {
    const p = await peek();
    live.state = "idle";
    unsavedInput.hold("t1", "description_html");
    p.issueMap.addIssue([makeIssue("t1", { description_html: "<p>remote</p>" })]);
    unsavedInput.release("t1", "description_html");
    expect(p.issueMap.getIssueById("t1")!.description_html).toBe("<p>remote</p>");
  });
});

describe("the intake pane", () => {
  const openIntake = async () => {
    const p = await peek();
    p.detail.peekIssue = undefined;
    const inbox = new ProjectInboxStore({ issue: { issueDetail: p.detail } } as unknown as CoreRootStore);
    const table = { id: "in1", status: -2, issue: makeIssue("t1", { description_html: "<p>old</p>" }) };
    inbox.createOrUpdateInboxIssue([structuredClone(table) as unknown as TInboxIssue], "ws", PROJECT);
    inbox.currentInboxProjectId = PROJECT;
    Object.assign(p.deps, { projectInbox: inbox });
    Object.assign(p.route, { intake: true, intakeIssueId: "t1" });
    const answer = async (ms: number) => {
      const read = structuredClone(table);
      await new Promise((resolve) => setTimeout(resolve, ms));
      return read;
    };
    Object.assign(p.applier, { inboxIssueService: { retrieve: () => answer(1000) } });
    const item = inbox.inboxIssues.t1;
    Object.assign(item, {
      inboxIssueService: {
        updateIssue: async (_s: string, _p: string, _id: string, data: object) => void Object.assign(table.issue, data),
      },
    });
    return { ...p, item, table };
  };

  it("keeps the field being typed, and shows the remote text once it is released", async () => {
    const p = await openIntake();
    unsavedInput.hold("t1", "description_html");
    Object.assign(p.table.issue, { description_html: "<p>remote</p>", priority: "high" });
    p.emit("t1");
    await wait(SETTLED_MS);
    expect(p.item.issue).toMatchObject({ description_html: "<p>old</p>", priority: "high" });
    unsavedInput.release("t1", "description_html");
    await wait(SETTLED_MS);
    expect(p.item.issue.description_html).toBe("<p>remote</p>");
  });

  it("does not write an answer that is older than the edit", async () => {
    const p = await openIntake();
    p.emit("t1");
    await wait(FLUSH_MS);
    await p.item.updateIssue({ priority: "urgent" });
    for (let i = 0; i < 40; i++) {
      await wait(100);
      expect(p.item.issue.priority).toBe("urgent");
    }
  });
});

describe("comments", () => {
  const withComments = async () => {
    const p = await peek();
    p.remote.comments = [makeComment("c1", 1), makeComment("c2", 2), makeComment("c3", 3)];
    await p.detail.fetchComments("ws", PROJECT, "t1");
    return p;
  };
  const change = { kinds: ["comment"], verbs: ["updated"] };
  type TPeek = Awaited<ReturnType<typeof peek>>;
  const shown = (p: TPeek) => [...(p.detail.comment.getCommentsByIssueId("t1") ?? [])];

  it("never unmounts the list, and applies a remote edit and delete", async () => {
    const p = await withComments();
    p.delays.comments = 500;
    p.remote.comments = [makeComment("c1", 1, "<p>edited</p>"), makeComment("c3", 3)];
    p.emit("t1", change);
    for (let i = 0; i < 40; i++) {
      await wait(50);
      expect(shown(p).length).toBeGreaterThan(0);
    }
    expect(shown(p)).toEqual(["c1", "c3"]);
    expect(p.detail.comment.getCommentById("c1")!.comment_html).toBe("<p>edited</p>");
  });

  it("keeps the older comments and the one posted during the read", async () => {
    const p = await withComments();
    p.delays.comments = 500;
    p.emit("t1", change);
    await wait(FLUSH_MS);
    await p.detail.createComment("ws", PROJECT, "t1", makeComment("mine", 9));
    expect(shown(p)).toEqual(["c1", "c2", "c3", "mine"]);
    await wait(SETTLED_MS);
    expect(shown(p)).toEqual(["c1", "c2", "c3", "mine"]);
  });

  it("does not bring back a comment deleted during the read", async () => {
    const p = await withComments();
    p.delays.comments = 500;
    p.emit("t1", change);
    await wait(FLUSH_MS);
    await p.detail.removeComment("ws", PROJECT, "t1", "c2");
    await wait(SETTLED_MS);
    expect(shown(p)).toEqual(["c1", "c3"]);
  });

  it("does not put the old text back over an edit made during the read", async () => {
    const p = await withComments();
    p.delays.comments = 500;
    p.emit("t1", change);
    await wait(FLUSH_MS);
    await Promise.all([
      p.detail.updateComment("ws", PROJECT, "t1", "c1", { comment_html: "<p>my edit</p>" }),
      wait(1000),
    ]);
    expect(p.detail.comment.getCommentById("c1")!.comment_html).toBe("<p>my edit</p>");
  });

  it("keeps a comment deleted elsewhere until the user stops editing it", async () => {
    const p = await withComments();
    unsavedInput.hold("c2", "comment_html");
    p.remote.comments = [makeComment("c1", 1), makeComment("c3", 3)];
    p.emit("t1", change);
    await wait(SETTLED_MS);
    expect(shown(p)).toEqual(["c1", "c2", "c3"]);
    unsavedInput.release("c2", "comment_html");
    await wait(SETTLED_MS);
    expect(shown(p)).toEqual(["c1", "c3"]);
  });
});

describe("the other parts of the detail", () => {
  it("keeps a link added while an older read is running, once", async () => {
    const p = await peek();
    await p.detail.fetchIssue("ws", PROJECT, "t1");
    p.delays.retrieve = 1000;
    p.emit("t1");
    await wait(FLUSH_MS);
    const link = { id: "l1", url: "https://plane.test" } as TIssueLink;
    Object.assign(p.detail.link, { issueService: { createIssueLink: async () => link } });
    p.remote.links.push(link);
    await p.detail.createLink("ws", PROJECT, "t1", {});
    await wait(1000);
    expect([...p.detail.link.getLinksByIssueId("t1")!]).toEqual(["l1"]);
    await wait(SETTLED_MS);
    expect([...p.detail.link.getLinksByIssueId("t1")!]).toEqual(["l1"]);
  });

  it("does not list a link twice when the live read brings it first", async () => {
    const p = await peek();
    await p.detail.fetchIssue("ws", PROJECT, "t1");
    const link = { id: "l1", url: "https://plane.test" } as TIssueLink;
    const createIssueLink = async () => {
      p.remote.links.push(link);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return link;
    };
    Object.assign(p.detail.link, { issueService: { createIssueLink } });
    void p.detail.createLink("ws", PROJECT, "t1", {});
    p.emit("t1");
    await wait(SETTLED_MS);
    expect([...p.detail.link.getLinksByIssueId("t1")!]).toEqual(["l1"]);
  });

  it("keeps a sub work item added, and one edited, while an older read is running", async () => {
    const p = await peek();
    p.server.set("t3", {});
    p.remote.subIssues = ["t2"];
    await p.detail.fetchSubIssues("ws", PROJECT, "t1");
    p.delays.lists = 1000;
    p.emit("t1");
    await wait(FLUSH_MS);
    await p.detail.createSubIssues("ws", PROJECT, "t1", ["t3"]);
    await p.store.updateIssue("ws", PROJECT, "t2", { priority: "urgent" });
    for (let i = 0; i < 50; i++) {
      await wait(100);
      expect([...p.detail.subIssues.subIssuesByIssueId("t1")!]).toEqual(["t2", "t3"]);
      expect(p.issueMap.getIssueById("t2")!.priority).toBe("urgent");
    }
  });

  it("does not put a related work item back to the state from before an edit", async () => {
    const p = await peek();
    p.remote.relations.blocking = ["t2"];
    p.delays.lists = 1000;
    p.emit("t1");
    await wait(FLUSH_MS);
    await p.store.updateIssue("ws", PROJECT, "t2", { priority: "urgent" });
    await wait(1000);
    expect(p.issueMap.getIssueById("t2")!.priority).toBe("urgent");
    expect([...p.detail.relation.getRelationByIssueIdRelationType("t1", "blocking")!]).toEqual(["t2"]);
  });

  it("does not undo a subscription that is being saved", async () => {
    const p = await peek();
    void p.detail.createSubscription("ws", PROJECT, "t1");
    p.emit("t1"); // read before the server has the subscription
    for (let i = 0; i < 50; i++) {
      await wait(100);
      expect(p.detail.subscription.getSubscriptionByIssueId("t1")).toBe(true);
    }
  });
});
