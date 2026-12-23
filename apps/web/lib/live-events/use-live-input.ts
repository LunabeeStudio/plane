/**
 * Copyright (c) 2023-present Plane Software, Inc. and contributors
 * SPDX-License-Identifier: AGPL-3.0-only
 * See the LICENSE file for details.
 */

/** How the open editors of a work item take live updates without losing what the user types. */

import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { EditorRefApi } from "@plane/editor";
import { isLiveInUse } from "./issue-sync-queue";
import { unsavedInput } from "./unsaved-input";

export const normalizeDescription = (html: string | undefined) =>
  html?.trim() === "" ? "<p></p>" : (html ?? "<p></p>");

/** Not for a modifier, an arrow or a shortcut, which leave the text as it is. An input method reports "Process". */
const isTypingKey = ({ key, ctrlKey, metaKey, altKey }: KeyboardEvent) =>
  key.length === 1
    ? !metaKey && (!ctrlKey || altKey) // AltGr is reported as Ctrl+Alt
    : ["Enter", "Backspace", "Delete", "Dead", "Process", "Unidentified"].includes(key);

/**
 * For DescriptionInput. The text is "unsaved" from the first change until a save of the latest text has succeeded.
 * Until then neither a live update nor the rollback of a failed save may replace it.
 */
export const useLiveDescription = (params: {
  entityId: string;
  initialValue: string | undefined;
  editorRef: RefObject<EditorRefApi | null> | undefined;
  isReadOnly: boolean | undefined;
}) => {
  const { entityId, initialValue, isReadOnly } = params;
  const localEditorRef = useRef<EditorRefApi>(null);
  const editorRef = params.editorRef ?? localEditorRef;
  // the text the editor shows, and a remote text that waits until the user leaves the editor
  const shownContent = useRef(normalizeDescription(initialValue));
  const waitingContent = useRef<string | undefined>(undefined);
  // the text the editor added its block ids to by itself, see onEdit
  const migratedContent = useRef<string | undefined>(undefined);
  // the user was in another tab or window, and has not typed since
  const isAway = useRef(false);
  const isUnsavedRef = useRef(false);
  const editCount = useRef(0);
  // the edit whose save is running
  const savingEdit = useRef<number | undefined>(undefined);
  const [settledSave, setSettledSave] = useState<{ edit: number; html: string }>();

  const isUnsaved = useCallback(() => isUnsavedRef.current, []);
  const hasUnsentText = useCallback(() => isUnsavedRef.current && savingEdit.current !== editCount.current, []);

  /**
   * The text changed. Returns false when there is nothing to save. On opening, the editor adds missing block ids and
   * reports that as a migration: it is saved once, but it is not the user's text, so anything newer replaces it.
   */
  const onEdit = (html: string, savedHtml: string, isMigration = false): boolean => {
    shownContent.current = html;
    if (!isMigration) isAway.current = false;
    if (html === savedHtml && !isUnsavedRef.current) return false;
    if (isMigration && !isUnsavedRef.current) {
      migratedContent.current = savedHtml;
      return true;
    }
    migratedContent.current = undefined;
    isUnsavedRef.current = true;
    editCount.current += 1;
    waitingContent.current = undefined;
    unsavedInput.hold(entityId, "description_html");
    return true;
  };

  const trackSave = useCallback(async (html: string, save: () => Promise<void>) => {
    const edit = editCount.current;
    savingEdit.current = edit;
    try {
      await save();
    } finally {
      if (savingEdit.current === edit) savingEdit.current = undefined;
    }
    setSettledSave({ edit, html });
  }, []);

  // A failed save resolves as well, but the store is back to the previous text then.
  useEffect(() => {
    if (!settledSave || settledSave.edit !== editCount.current) return;
    if (normalizeDescription(initialValue) !== normalizeDescription(settledSave.html)) return;
    isUnsavedRef.current = false;
    unsavedInput.release(entityId, "description_html");
    // only when a save settles
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settledSave]);
  useEffect(() => () => unsavedInput.release(entityId, "description_html"), [entityId]);

  // The editor reads `initialValue` once, so a description changed elsewhere is put in it here. Not while the user
  // is in the editor (it would move the cursor, or interrupt an upload): it is shown when they leave it. The focus
  // stays in the editor when they go to another tab or window, so that counts as leaving as well, until they type
  // again: the changes made meanwhile are read only once a hidden tab is back.
  const showWaitingContent = useCallback(() => {
    const html = waitingContent.current;
    if (html === undefined || !editorRef.current?.isEditorReadyToDiscard()) return;
    const isInEditor = document.getElementById(`editor-container-${entityId}`)?.contains(document.activeElement);
    if (isInEditor && document.hasFocus() && !isAway.current && !isReadOnly) return;
    waitingContent.current = undefined;
    migratedContent.current = undefined;
    shownContent.current = html;
    editorRef.current.setEditorValue(html);
  }, [editorRef, entityId, isReadOnly]);

  useEffect(() => {
    const html = normalizeDescription(initialValue);
    if (!editorRef.current) shownContent.current = html; // the editor starts with it
    if (!isLiveInUse() || isUnsavedRef.current) return;
    // a failed save of the block ids brings the text without them back, which is the text on screen
    const isShown = html === shownContent.current || html === migratedContent.current;
    waitingContent.current = isShown ? undefined : html;
    showWaitingContent();
  }, [editorRef, initialValue, showWaitingContent]);

  useEffect(() => {
    // after the focus has moved
    const onLeave = () => setTimeout(showWaitingContent, 0);
    const onAway = () => {
      isAway.current = true;
      onLeave();
    };
    const onKey = (event: KeyboardEvent) => {
      // autofill sends a keydown without a key
      if (event.key && isTypingKey(event)) isAway.current = false;
    };
    document.addEventListener("focusout", onLeave);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("visibilitychange", onAway);
    window.addEventListener("blur", onAway);
    return () => {
      document.removeEventListener("focusout", onLeave);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("visibilitychange", onAway);
      window.removeEventListener("blur", onAway);
    };
  }, [showWaitingContent]);

  return { editorRef, isUnsaved, hasUnsentText, onEdit, trackSave, settledSave };
};

/**
 * For IssueTitleInput. Returns whether the title on screen stays although `value` changed. `unsavedTitle` is the text
 * of the input, `savedTitle` the one its last autosave took.
 */
export const useLiveTitle = (issueId: string, title: string, value: string | undefined | null) => {
  // live updates leave the title alone until it is saved
  const isUnsaved = title.trim() !== (value ?? "").trim();
  useEffect(() => {
    if (!isUnsaved) return;
    unsavedInput.hold(issueId, "name");
    return () => unsavedInput.release(issueId, "name");
  }, [isUnsaved, issueId]);

  return (nextValue: string, typedTitle: string, hasUnsentText: boolean): boolean => {
    // typed after the last autosave, for example while a save that then failed was running: the next one takes it
    if (hasUnsentText) return true;
    // the saved title came back without its outer spaces: keep the one before the next word being typed
    const isTyping = isLiveInUse() && document.querySelector("#title-input")?.matches(":focus");
    return !!isTyping && nextValue !== typedTitle && nextValue === typedTitle.trim();
  };
};

/** For a read-only editor, which reads its text once: shows a text that was changed elsewhere. */
export const useLiveReadOnlyText = (editorRef: RefObject<EditorRefApi | null>, html: string | undefined) => {
  const lastHtml = useRef(html);
  useEffect(() => {
    if (html === lastHtml.current) return;
    lastHtml.current = html;
    if (isLiveInUse()) editorRef.current?.setEditorValue(normalizeDescription(html));
  }, [editorRef, html]);
};
