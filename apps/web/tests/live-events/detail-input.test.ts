/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

// @vitest-environment happy-dom
import { act, createElement } from "react";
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

const card = vi.hoisted(() => ({ setIsEditing: (_value: boolean) => {} }));
vi.mock("@/components/comments/quick-actions", () => ({ CommentQuickActions: () => null }));
vi.mock("@/components/comments/card/display", () => ({
  CommentCardDisplay: (props: typeof card) => {
    card.setIsEditing = props.setIsEditing;
    return null;
  },
}));

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const AUTOSAVE_MS = 1600;
const SETTLED_MS = 12_000;

let clock = Date.UTC(2028, 0, 1);
let cleanups: (() => void)[] = [];

const open = async (issue: Partial<TIssue> = {}) => {
  const p = await makePeek(issue);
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

  it("saves the unsaved text when the peek closes", async () => {
    const p = await open();
    await p.type("mine");
    await p.remoteChange({ description_html: "<p>theirs</p>" });
    await wait(1000);
    await p.close();
    await wait(SETTLED_MS);
    expect(p.saved().description_html).toContain("mine");
  });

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

  it("keeps the space typed before the next word", async () => {
    const p = await open();
    p.server.service.patchIssue.mockImplementation(async (_s, _p, id, data) => {
      p.server.set(id, { ...data, name: data.name?.trim() });
    });
    await act(async () => p.textarea().focus());
    await p.typeTitle("one ");
    await wait(AUTOSAVE_MS);
    p.emit("t1");
    await wait(SETTLED_MS);
    expect(p.textarea().value).toBe("one ");
    await p.close();
  });
});

describe("a comment", () => {
  it("is protected while it is being edited", async () => {
    const root = createRoot(document.createElement("div"));
    const props = { comment: { ...makeComment("c1", 1), workspace: "workspace" } };
    await act(async () =>
      root.render(createElement(CommentCard, props as unknown as ComponentProps<typeof CommentCard>))
    );
    const isHeld = () => unsavedInput.isHeld("c1", "comment_html");
    expect(isHeld()).toBe(false);
    await act(async () => card.setIsEditing(true));
    expect(isHeld()).toBe(true);
    await act(async () => card.setIsEditing(false));
    expect(isHeld()).toBe(false);
    await act(async () => card.setIsEditing(true));
    await act(async () => root.unmount());
    expect(isHeld()).toBe(false);
  });
});
