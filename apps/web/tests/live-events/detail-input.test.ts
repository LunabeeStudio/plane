/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { observer } from "mobx-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorRefApi } from "@plane/editor";
import type { TIssue } from "@plane/types";
import { DescriptionInput } from "@/components/editor/rich-text/description-input";
import { IssueTitleInput } from "@/components/issues/title-input";
import { CommentCard } from "@/components/comments/card/root";
import { unsavedInput } from "@/lib/live-events/unsaved-input";
import { PROJECT } from "./apply-harness";
import { makeComment, makePeek } from "./detail-harness";

// breaks an import cycle through the root store
vi.mock("@/lib/store-context", () => {
  const rootStore = { projectRoot: { project: { getProjectIdentifierById: () => "P" } } };
  return { store: rootStore, rootStore, StoreContext: {} };
});
const live = vi.hoisted(() => ({ state: "connected" }));
vi.mock("@/lib/live-events/client", () => ({ getLiveEventsClient: () => ({ getConnectionStatus: () => live }) }));

vi.mock("@/hooks/store/use-editor-asset", () => ({ useEditorAsset: () => ({}) }));
vi.mock("@/hooks/store/use-workspace", () => ({
  useWorkspace: () => ({ getWorkspaceBySlug: () => ({ id: "workspace" }) }),
}));
vi.mock("@/services/workspace.service", () => ({ WorkspaceService: class {} }));
vi.mock("@plane/i18n", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
// the real editor, without the parts of the app around it (mentions, uploads)
vi.mock("@/components/editor/rich-text", async () => {
  const { RichTextEditorWithRef } = await import("@plane/editor");
  const { createElement: create } = await import("react");
  const fileHandler = {
    assetsUploadStatus: {},
    cancel: () => {},
    checkIfAssetExists: async () => true,
    delete: async () => {},
    getAssetSrc: async () => "",
    getAssetDownloadSrc: async () => "",
    restore: async () => {},
    upload: async () => "",
    duplicate: async () => "",
    validation: { maxFileSize: 1 },
  };
  type TEditorProps = ComponentProps<typeof RichTextEditorWithRef>;
  const Editor = (props: TEditorProps) =>
    create(RichTextEditorWithRef, {
      ...props,
      disabledExtensions: [],
      flaggedExtensions: [],
      extendedEditorProps: {},
      fileHandler,
      getEditorMetaData: () => ({ file_assets: [], user_mentions: [] }),
      mentionHandler: { searchCallback: async () => [], renderComponent: () => null },
    } as unknown as TEditorProps);
  return { RichTextEditor: Editor };
});

const card = vi.hoisted(() => ({ edit: () => {} }));
vi.mock("@/components/comments/quick-actions", () => ({
  CommentQuickActions: (props: { setEditMode: () => void }) => {
    card.edit = props.setEditMode;
    return null;
  },
}));
const form = vi.hoisted(() => ({ setIsEditing: (_value: boolean) => {} }));
vi.mock("@/components/comments/card/edit-form", () => ({
  CommentCardEditForm: (props: typeof form) => {
    form.setIsEditing = props.setIsEditing;
    return null;
  },
}));
vi.mock("@plane/blocks/emoji-reaction", () => ({
  EmojiReactionButton: () => null,
  EmojiReactionPicker: () => null,
  EmojiReactionGroup: () => null,
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/" }));
vi.mock("@/hooks/store/use-member", () => ({ useMember: () => ({ getUserDetails: () => undefined }) }));
vi.mock("@/components/editor/lite-text", async () => {
  const { LiteTextEditorWithRef } = await import("@plane/editor");
  const { createElement: create } = await import("react");
  type TEditorProps = ComponentProps<typeof LiteTextEditorWithRef>;
  const Editor = (props: TEditorProps) =>
    create(LiteTextEditorWithRef, {
      ...props,
      disabledExtensions: [],
      flaggedExtensions: [],
      extendedEditorProps: {},
      fileHandler: { assetsUploadStatus: {}, validation: { maxFileSize: 1 } },
      getEditorMetaData: () => ({ file_assets: [], user_mentions: [] }),
      mentionHandler: { searchCallback: async () => [], renderComponent: () => null },
    } as unknown as TEditorProps);
  return { LiteTextEditor: Editor };
});

/** in small steps, because React renders only at the end of an act() */
const wait = async (ms: number) => {
  const step = 50;
  // oxlint-disable-next-line no-await-in-loop
  for (let left = ms; left > 0; left -= step) await act(() => vi.advanceTimersByTimeAsync(Math.min(step, left)));
};
const AUTOSAVE_MS = 1600;
const SETTLED_MS = 12_000;

let clock = Date.UTC(2028, 0, 1);
let cleanups: (() => void)[] = [];

const open = async (issue: Partial<TIssue> = {}, disabled = false, isFirstSaveFailing = false) => {
  const p = await makePeek(issue);
  if (isFirstSaveFailing) p.server.service.patchIssue.mockRejectedValueOnce({ error: "502" });
  const editorRef: { current: EditorRefApi | null } = { current: null };
  const update = async (_slug: string, _projectId: string, id: string, data: Partial<TIssue>) =>
    // like the peek: the error ends in a toast
    p.store.updateIssue("ws", PROJECT, id, data).catch(() => {});
  const Peek = observer(function Peek() {
    const current = p.issueMap.getIssueById("t1")!;
    const common = { workspaceSlug: "ws", projectId: PROJECT, setIsSubmitting: () => {} };
    return createElement(
      "div",
      null,
      createElement(IssueTitleInput, {
        ...common,
        issueId: "t1",
        isSubmitting: "saved",
        issueOperations: { update } as unknown as ComponentProps<typeof IssueTitleInput>["issueOperations"],
        value: current.name,
      }),
      createElement(DescriptionInput, {
        ...common,
        key: "t1",
        entityId: "t1",
        disabled,
        editorRef,
        fileAssetType: "ISSUE_DESCRIPTION" as ComponentProps<typeof DescriptionInput>["fileAssetType"],
        initialValue: current.description_html,
        onSubmit: ({ description_html }) => update("ws", PROJECT, "t1", { description_html }),
      })
    );
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root: Root = createRoot(container);
  await act(async () => root.render(createElement(Peek)));
  await wait(SETTLED_MS); // the editor adds its node ids and saves them
  const saved = () => p.server.issues.get("t1")!;
  const close = () => act(async () => root.unmount());
  cleanups.push(() => p.applier.dispose());
  const textarea = () => document.querySelector<HTMLTextAreaElement>("#title-input")!;
  return {
    ...p,
    saved,
    close,
    textarea,
    editor: () => editorRef.current!,
    editorText: () => document.querySelector(".ProseMirror")!.textContent,
    /** replaces the text like a keystroke does: the editor reports it */
    type: (text: string) => act(async () => editorRef.current!.setEditorValue(`<p>${text}</p>`, true)),
    focus: () => act(async () => document.querySelector<HTMLElement>(".ProseMirror")!.focus()),
    blur: () => act(async () => (document.activeElement as HTMLElement).blur()),
    typeTitle: (text: string) =>
      act(async () => {
        const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea()), "value")!.set!;
        setValue.call(textarea(), text);
        textarea().dispatchEvent(new Event("input", { bubbles: true }));
      }),
    remoteChange: async (data: Partial<TIssue>) => {
      p.server.set("t1", data);
      p.emit("t1");
    },
  };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime((clock += 24 * 60 * 60_000));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  live.state = "connected";
});
afterEach(async () => {
  await wait(SETTLED_MS); // the edits in flight are shared by all tests
  cleanups.forEach((cleanup) => cleanup());
  cleanups = [];
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the description", () => {
  it("saves the user's text when a live update arrives during the autosave delay", async () => {
    const p = await open();
    await p.type("old and mine");
    await p.remoteChange({ description_html: "<p>old and theirs</p>" });
    await wait(1000);
    expect(p.editorText()).toBe("old and mine");
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("old and mine");
    expect(p.saved().description_html).toContain("old and mine");
    expect(p.issueMap.getIssueById("t1")!.description_html).toBe(p.saved().description_html);
    await p.close();
  });

  it("keeps text typed after a save that the server stored differently", async () => {
    const p = await open();
    p.server.service.patchIssue.mockImplementation(async (_s, _p, id, data) => {
      p.server.set(id, { ...data, description_html: data.description_html?.replace("<p", '<p data-clean="1"') });
    });
    await p.focus();
    await p.type("first");
    await wait(AUTOSAVE_MS);
    p.emit("t1");
    await wait(200);
    await p.type("first second");
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("first second");
    expect(p.saved().description_html).toContain("first second");
    await p.close();
  });

  it("shows a remote change when nothing is unsaved, without saving it back", async () => {
    const p = await open();
    p.server.service.patchIssue.mockClear();
    await p.remoteChange({ description_html: "<p>theirs</p>" });
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("theirs");
    expect(p.server.service.patchIssue).not.toHaveBeenCalled();
    // and an edit continues from it
    await p.type("theirs and mine");
    await wait(SETTLED_MS);
    expect(p.saved().description_html).toContain("theirs and mine");
    await p.close();
  });

  it("waits for the user to leave the editor before it shows a remote change", async () => {
    const p = await open();
    await p.focus();
    await p.remoteChange({ description_html: "<p>theirs</p>" });
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("old");
    await p.blur();
    await wait(10);
    expect(p.editorText()).toBe("theirs");
    await p.close();
  });

  it("keeps the text on screen after a failed save", async () => {
    const p = await open();
    p.server.service.patchIssue.mockRejectedValue({ error: "502" });
    await p.type("mine");
    await wait(AUTOSAVE_MS);
    await p.remoteChange({ description_html: "<p>theirs</p>" });
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("mine");
    p.server.service.patchIssue.mockImplementation(async (_s, _p, id, data) => p.server.set(id, data));
    await p.type("mine again");
    await wait(SETTLED_MS);
    expect(p.saved().description_html).toContain("mine again");
    await p.close();
  });

  // the first request fails, slowly
  const failFirstSave = (p: Awaited<ReturnType<typeof open>>) => {
    const sent: Partial<TIssue>[] = [];
    p.server.service.patchIssue.mockImplementation(async (_s, _p, id, data) => {
      sent.push(data);
      const isFirst = sent.length === 1;
      await new Promise((resolve) => setTimeout(resolve, 800));
      if (isFirst) throw { error: "502" };
      p.server.set(id, data);
    });
    return sent;
  };

  it.each(["connected", "idle"])("saves what was typed while a save that failed was running (%s)", async (state) => {
    const p = await open();
    live.state = state;
    const sent = failFirstSave(p);
    await p.type("first");
    await wait(AUTOSAVE_MS);
    await p.type("first second");
    await wait(SETTLED_MS);
    expect(sent).toHaveLength(2);
    expect(p.editorText()).toBe("first second");
    expect(p.saved().description_html).toContain("first second");
    expect(unsavedInput.isHeld("t1", "description_html")).toBe(false);
    await p.close();
    await wait(SETTLED_MS);
    expect(sent).toHaveLength(2);
  });

  it.each(["connected", "idle"])("saves what was typed during a save when the peek closes (%s)", async (state) => {
    const p = await open();
    live.state = state;
    p.server.service.patchIssue.mockImplementation(async (_s, _p, id, data) => {
      await new Promise((resolve) => setTimeout(resolve, 800));
      p.server.set(id, data);
    });
    await p.type("first");
    await wait(AUTOSAVE_MS);
    await p.type("first second");
    await wait(1000);
    await p.close();
    await wait(SETTLED_MS);
    expect(p.saved().description_html).toContain("first second");
  });

  it("saves the text from before an edit that was undone", async () => {
    const p = await open();
    const before = p.saved().description_html;
    await p.type("typo");
    await wait(500);
    await act(async () => p.editor().setEditorValue(before!, true));
    await wait(SETTLED_MS);
    expect(p.saved().description_html).toBe(before);
    await p.close();
  });

  it("shows a remote change when the window is not focused, although the cursor is in the editor", async () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const p = await open();
    await p.focus();
    await p.remoteChange({ description_html: "<p>theirs</p>" });
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("old");
    // the user goes to another window
    hasFocus.mockReturnValue(false);
    await act(async () => window.dispatchEvent(new Event("blur")));
    await wait(10);
    expect(p.editorText()).toBe("theirs");
    // and the next change arrives while they are there
    await p.remoteChange({ description_html: "<p>theirs again</p>" });
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("theirs again");
    hasFocus.mockRestore();
    await p.close();
  });

  it("shows a remote change that arrives after the user came back to the tab, until they type", async () => {
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const p = await open();
    await p.focus();
    await act(async () => document.dispatchEvent(new Event("visibilitychange"))); // away
    await wait(1000);
    await act(async () => document.dispatchEvent(new Event("visibilitychange"))); // and back
    const press = (init: KeyboardEventInit) =>
      act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init })));
    // these do not type anything
    await press({ key: "Meta", metaKey: true });
    await press({ key: "c", metaKey: true });
    await press({ key: "f", ctrlKey: true });
    await press({ key: "ArrowDown" });
    await p.remoteChange({ description_html: "<p>theirs</p>" });
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("theirs");
    // now the user works in the editor again
    await press({ key: "a" });
    await p.remoteChange({ description_html: "<p>theirs again</p>" });
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("theirs");
    hasFocus.mockRestore();
    await p.close();
  });

  it("shows a remote change to a user without edit rights", async () => {
    const p = await open({}, true);
    await p.remoteChange({ description_html: "<p>theirs</p>" });
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("theirs");
    await p.close();
  });

  it("saves the unsaved text when the peek closes", async () => {
    const p = await open();
    await p.type("mine");
    await p.remoteChange({ description_html: "<p>theirs</p>" });
    await wait(1000);
    await p.close();
    await wait(SETTLED_MS);
    expect(p.saved().description_html).toContain("mine");
  });

  it.each(["connected", "idle"])(
    "does not send back block ids the editor added, over a newer text (%s)",
    async (state) => {
      live.state = state;
      const p = await open({ description_html: "<p>old</p>" }, false, true);
      // the failed save is not repeated in a loop
      expect(p.server.service.patchIssue).toHaveBeenCalledTimes(1);
      await p.remoteChange({ description_html: "<p>theirs</p>" });
      await wait(SETTLED_MS);
      if (state === "connected") expect(p.editorText()).toBe("theirs");
      await p.close();
      await wait(SETTLED_MS);
      expect(p.saved().description_html).toContain("theirs");
    }
  );

  it("does not change the editor without live updates", async () => {
    const p = await open();
    live.state = "idle";
    await act(async () => p.issueMap.addIssue([{ ...p.saved(), description_html: "<p>theirs</p>" }]));
    await wait(SETTLED_MS);
    expect(p.editorText()).toBe("old");
    await p.close();
  });
});

describe("the title", () => {
  it.each(["connected", "idle"])("is saved to its own work item when another one is shown (%s)", async (state) => {
    live.state = state;
    const p = await open();
    await p.close();
    const update = vi.fn(async () => {});
    let show = (_id: string) => {};
    const Pane = () => {
      const [id, setId] = useState("A");
      show = setId;
      return createElement(IssueTitleInput, {
        workspaceSlug: "ws",
        projectId: PROJECT,
        issueId: id,
        value: `Title ${id}`,
        isSubmitting: "saved",
        setIsSubmitting: () => {},
        issueOperations: { update } as unknown as ComponentProps<typeof IssueTitleInput>["issueOperations"],
      });
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(createElement(Pane)));
    await p.typeTitle("Title A edited");
    await wait(500);
    await act(async () => show("B"));
    expect(p.textarea().value).toBe("Title B");
    await wait(SETTLED_MS);
    expect(update.mock.calls).toEqual([["ws", PROJECT, "A", { name: "Title A edited" }]]);
    await act(async () => root.unmount());
  });

  it("keeps and saves the user's title when a live update arrives while typing", async () => {
    const p = await open();
    await p.typeTitle("mine");
    await p.remoteChange({ name: "theirs", priority: "high" });
    await wait(1000);
    expect(p.textarea().value).toBe("mine");
    expect(p.issueMap.getIssueById("t1")!.priority).toBe("high");
    await wait(SETTLED_MS);
    expect(p.textarea().value).toBe("mine");
    expect(p.saved().name).toBe("mine");
    await p.close();
  });

  it("shows a remote title when nothing is unsaved", async () => {
    const p = await open();
    await p.remoteChange({ name: "theirs" });
    await wait(SETTLED_MS);
    expect(p.textarea().value).toBe("theirs");
    await p.close();
  });

  it.each(["connected", "idle"])("saves what was typed while a save that failed was running (%s)", async (state) => {
    const p = await open();
    live.state = state;
    p.server.service.patchIssue.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800));
      throw { error: "502" };
    });
    await p.typeTitle("first");
    await wait(AUTOSAVE_MS);
    await p.typeTitle("first second");
    await wait(SETTLED_MS);
    expect(p.textarea().value).toBe("first second");
    expect(p.saved().name).toBe("first second");
    await p.close();
  });

  it("saves what was typed during a save when the peek closes", async () => {
    const p = await open();
    p.server.service.patchIssue.mockImplementation(async (_s, _p, id, data) => {
      await new Promise((resolve) => setTimeout(resolve, 800));
      p.server.set(id, data);
    });
    await p.typeTitle("first");
    await wait(AUTOSAVE_MS);
    await p.typeTitle("first second");
    await wait(1000);
    await p.close();
    await wait(SETTLED_MS);
    expect(p.saved().name).toBe("first second");
  });

  it("is shown on the board when the peek closes with an empty one", async () => {
    const p = await open();
    await p.typeTitle("");
    await p.remoteChange({ name: "theirs" });
    await wait(SETTLED_MS);
    p.detail.peekIssue = undefined;
    await p.close();
    await wait(SETTLED_MS);
    expect(p.issueMap.getIssueById("t1")!.name).toBe("theirs");
  });

  it.each([
    ["connected", "one "],
    ["idle", "one"],
  ])("keeps the space typed before the next word only with live updates (%s)", async (state, shown) => {
    const p = await open();
    p.server.service.patchIssue.mockImplementation(async (_s, _p, id, data) => {
      p.server.set(id, { ...data, name: data.name?.trim() });
    });
    await act(async () => p.textarea().focus());
    await p.typeTitle("one ");
    await wait(AUTOSAVE_MS);
    live.state = state;
    await act(async () => p.issueMap.addIssue([p.saved()]));
    await wait(SETTLED_MS);
    expect(p.textarea().value).toBe(shown);
    await p.close();
  });
});

describe("a comment", () => {
  const show = async () => {
    const p = await makePeek();
    cleanups.push(() => p.applier.dispose());
    const comment = (html: string) => ({ ...makeComment("c1", 1, html), workspace: "workspace" });
    p.remote.comments = [comment("<p>old</p>")];
    await p.detail.fetchComments("ws", PROJECT, "t1");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const activityOperations = { userReactions: () => [], reactionIds: () => ({}) };
    const List = observer(function List() {
      const props = { comment: p.detail.comment.getCommentById("c1"), activityOperations, workspaceSlug: "ws" };
      return createElement(CommentCard, props as unknown as ComponentProps<typeof CommentCard>);
    });
    await act(async () => root.render(createElement(List)));
    await wait(100);
    return {
      text: () => document.querySelector(".ProseMirror")!.textContent,
      close: () => act(async () => root.unmount()),
      remoteEdit: async () => {
        p.remote.comments = [comment("<p>theirs</p>")];
        p.emit("t1", { kinds: ["comment"], verbs: ["updated"] });
        await wait(SETTLED_MS);
      },
    };
  };

  it("shows a colleague's edit", async () => {
    const p = await show();
    expect(p.text()).toBe("old");
    await p.remoteEdit();
    expect(p.text()).toBe("theirs");
    await p.close();
  });

  it("is protected while it is being edited, and shows the remote text after a cancel", async () => {
    const p = await show();
    const isHeld = () => unsavedInput.isHeld("c1", "comment_html");
    expect(isHeld()).toBe(false);
    await act(async () => card.edit());
    expect(isHeld()).toBe(true);
    await p.remoteEdit();
    await act(async () => form.setIsEditing(false));
    expect(isHeld()).toBe(false);
    await wait(SETTLED_MS);
    expect(p.text()).toBe("theirs");
    await act(async () => card.edit());
    await p.close();
    expect(isHeld()).toBe(false);
  });
});
