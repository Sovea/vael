import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { useLexicalNodeSelection } from "@lexical/react/useLexicalNodeSelection";
import {
  $createParagraphNode,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  COMMAND_PRIORITY_HIGH,
  DecoratorNode,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  PASTE_COMMAND,
  SELECTION_CHANGE_COMMAND,
  type SerializedLexicalNode,
  type Spread,
  TextNode,
} from "lexical";
import { forwardRef, type ReactNode, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import {
  dismissVirtualKeyboard,
  isCoarsePointerDevice,
  resolveComposerEnterAction,
  type SendShortcutMode,
} from "../lib/input-device.js";
import {
  type PromptReferenceCatalog,
  type PromptReferenceKind,
  tokenizePromptReferences,
} from "../lib/prompt-tokens.js";
import styles from "../styles/composer.module.css";
import { ReferenceToken } from "./ReferenceToken.js";

export type ComposerTriggerPrefix = "@" | "/" | "$";

export interface ComposerTriggerMatch {
  trigger: ComposerTriggerPrefix;
  query: string;
  nodeKey: string;
  startOffset: number;
  endOffset: number;
}

export interface ComposerReferencePayload {
  kind: PromptReferenceKind;
  raw: string;
  sigil: "$" | "@" | "/";
  name: string;
  tooltip?: string;
  attachmentKind?: "image" | "file";
  attachmentMimeType?: string;
}

export const LONG_PASTE_CHAR_THRESHOLD = 8_000;
export const LONG_PASTE_LINE_THRESHOLD = 150;

export interface ComposerEditorHandle {
  focus: () => void;
  blur: () => void;
  clear: (options?: { preserveFocus?: boolean }) => void;
  setText: (text: string, options?: { selectEnd?: boolean }) => void;
  insertText: (text: string) => void;
  removeTrigger: (match: ComposerTriggerMatch) => void;
  insertReference: (match: ComposerTriggerMatch, ref: ComposerReferencePayload) => void;
  insertReferenceAtCursor: (ref: ComposerReferencePayload) => void;
  replaceReferenceRaw: (oldRaw: string, nextRaw: string, nextName?: string) => void;
  removeReference: (kind: PromptReferenceKind, name: string) => void;
  removeReferenceByRaw: (raw: string) => void;
}

type SerializedReferenceNode = Spread<
  {
    refKind: PromptReferenceKind;
    raw: string;
    sigil: "$" | "@" | "/";
    name: string;
    tooltip: string;
    attachmentKind?: "image" | "file";
    attachmentMimeType?: string;
  },
  SerializedLexicalNode
>;

function EditorReferenceToken({
  nodeKey,
  kind,
  name,
  tooltip,
  attachmentKind,
  attachmentMimeType,
}: {
  nodeKey: NodeKey;
  kind: PromptReferenceKind;
  name: string;
  tooltip?: string;
  attachmentKind?: "image" | "file";
  attachmentMimeType?: string;
}) {
  const [isSelected] = useLexicalNodeSelection(nodeKey);
  return (
    <ReferenceToken
      kind={kind}
      name={name}
      tooltip={tooltip}
      selected={isSelected}
      attachmentKind={attachmentKind}
      attachmentMimeType={attachmentMimeType}
    />
  );
}

export class ReferenceNode extends DecoratorNode<ReactNode> {
  __refKind: PromptReferenceKind;
  __raw: string;
  __sigil: "$" | "@" | "/";
  __name: string;
  __tooltip: string;
  __attachmentKind?: "image" | "file";
  __attachmentMimeType?: string;

  static getType(): string {
    return "vael-reference";
  }

  static clone(node: ReferenceNode): ReferenceNode {
    return new ReferenceNode(
      node.__refKind,
      node.__raw,
      node.__sigil,
      node.__name,
      node.__tooltip,
      node.__attachmentKind,
      node.__attachmentMimeType,
      node.__key,
    );
  }

  static importJSON(serialized: SerializedReferenceNode): ReferenceNode {
    return new ReferenceNode(
      serialized.refKind,
      serialized.raw,
      serialized.sigil,
      serialized.name,
      serialized.tooltip,
      serialized.attachmentKind,
      serialized.attachmentMimeType,
    );
  }

  constructor(
    refKind: PromptReferenceKind,
    raw: string,
    sigil: "$" | "@" | "/",
    name: string,
    tooltip = "",
    attachmentKind?: "image" | "file",
    attachmentMimeType?: string,
    key?: NodeKey,
  ) {
    super(key);
    this.__refKind = refKind;
    this.__raw = raw;
    this.__sigil = sigil;
    this.__name = name;
    this.__tooltip = tooltip;
    this.__attachmentKind = attachmentKind;
    this.__attachmentMimeType = attachmentMimeType;
  }

  exportJSON(): SerializedReferenceNode {
    return {
      type: "vael-reference",
      version: 1,
      refKind: this.__refKind,
      raw: this.__raw,
      sigil: this.__sigil,
      name: this.__name,
      tooltip: this.__tooltip,
      attachmentKind: this.__attachmentKind,
      attachmentMimeType: this.__attachmentMimeType,
    };
  }

  createDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = styles.vrefDecoratorHost ?? "";
    return span;
  }

  updateDOM(): boolean {
    return false;
  }

  isInline(): boolean {
    return true;
  }

  isKeyboardSelectable(): boolean {
    return true;
  }

  getTextContent(): string {
    return this.__raw;
  }

  decorate(): ReactNode {
    return (
      <EditorReferenceToken
        nodeKey={this.__key}
        kind={this.__refKind}
        name={this.__name}
        tooltip={this.__tooltip}
        attachmentKind={this.__attachmentKind}
        attachmentMimeType={this.__attachmentMimeType}
      />
    );
  }
}

function $createReferenceNode(payload: ComposerReferencePayload): ReferenceNode {
  return new ReferenceNode(
    payload.kind,
    payload.raw,
    payload.sigil,
    payload.name,
    payload.tooltip ?? "",
    payload.attachmentKind,
    payload.attachmentMimeType,
  );
}

function serializeRootToPrompt(): string {
  const root = $getRoot();
  const paragraphs = root.getChildren();
  return paragraphs.map((p) => p.getTextContent()).join("\n");
}

function hydrateRootFromPrompt(
  text: string,
  catalog: PromptReferenceCatalog,
  options?: { selectEnd?: boolean },
): void {
  const root = $getRoot();
  root.clear();
  const lines = text.split("\n");
  for (const line of lines) {
    const p = $createParagraphNode();
    const segments = tokenizePromptReferences(line, catalog);
    for (const seg of segments) {
      if (seg.kind === "text") {
        if (seg.raw.length > 0) {
          p.append($createTextNode(seg.raw));
        }
      } else {
        p.append(
          $createReferenceNode({
            kind: seg.kind,
            raw: seg.raw,
            sigil: seg.sigil,
            name: seg.name,
            tooltip: seg.tooltip,
            attachmentKind: seg.attachmentKind,
            attachmentMimeType: seg.attachmentMimeType,
          }),
        );
      }
    }
    root.append(p);
  }
  if (options?.selectEnd !== false) {
    root.selectEnd();
  }
}

function detectTriggerInSelection(): ComposerTriggerMatch | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;

  const anchorNode = selection.anchor.getNode();
  if (!$isTextNode(anchorNode)) return null;

  const offset = selection.anchor.offset;
  const textBefore = anchorNode.getTextContent().slice(0, offset);
  const match = textBefore.match(/(?:^|[\s([{"'])([@/$])([\p{L}\p{N}._-]*)$/u);
  if (!match?.[1]) return null;

  const trigger = match[1] as ComposerTriggerPrefix;
  const query = match[2] ?? "";
  const startOffset = offset - query.length - 1;

  // Slash commands only trigger at the very beginning of a line/paragraph
  if (trigger === "/") {
    const beforeTrigger = textBefore.slice(0, startOffset);
    if (beforeTrigger.trim().length > 0) return null;
    let prevSibling: LexicalNode | null = anchorNode.getPreviousSibling();
    while (prevSibling) {
      if (prevSibling.getTextContent().trim().length > 0) return null;
      prevSibling = prevSibling.getPreviousSibling();
    }
  }

  return {
    trigger,
    query,
    nodeKey: anchorNode.getKey(),
    startOffset,
    endOffset: offset,
  };
}

interface BridgePluginProps {
  editorHandleRef: React.MutableRefObject<ComposerEditorHandle | null>;
  catalogRef: React.MutableRefObject<PromptReferenceCatalog>;
  triggerOpenRef: React.MutableRefObject<boolean>;
  sendShortcutRef: React.MutableRefObject<SendShortcutMode>;
  onTriggerChange: (match: ComposerTriggerMatch | null) => void;
  onTriggerNav: (action: "up" | "down" | "confirm" | "close") => void;
  onSubmit: (intent?: "default" | "steer") => void;
  onBlur: () => void;
  onPasteFiles?: (files: File[]) => void;
  onPasteLongText?: (text: string, lineCount: number) => void;
}

function ComposerBridgePlugin({
  editorHandleRef,
  catalogRef,
  triggerOpenRef,
  sendShortcutRef,
  onTriggerChange,
  onTriggerNav,
  onSubmit,
  onBlur,
  onPasteFiles,
  onPasteLongText,
}: BridgePluginProps) {
  const [editor] = useLexicalComposerContext();
  const pasteHandlersRef = useRef({ onPasteFiles, onPasteLongText });
  pasteHandlersRef.current = { onPasteFiles, onPasteLongText };

  // Keep imperative handle bound to this LexicalEditor instance
  useEffect(() => {
    editorHandleRef.current = {
      focus: () => {
        editor.focus();
      },
      blur: () => {
        dismissVirtualKeyboard(editor.getRootElement());
        editor.blur();
      },
      clear: (options?: { preserveFocus?: boolean }) => {
        const preserveFocus = options?.preserveFocus ?? true;
        if (!preserveFocus) {
          // Dismiss focus and collapse selection synchronously BEFORE clearing so active
          // mobile IME compositions terminate cleanly and Lexical never re-focuses on commit.
          dismissVirtualKeyboard(editor.getRootElement());
          editor.blur();
          editor.update(
            () => {
              const root = $getRoot();
              root.clear();
              const p = $createParagraphNode();
              root.append(p);
              $setSelection(null);
            },
            { discrete: true },
          );
          return;
        }
        editor.update(() => {
          const root = $getRoot();
          root.clear();
          const p = $createParagraphNode();
          root.append(p);
          p.selectStart();
        });
      },
      setText: (text: string, options?: { selectEnd?: boolean }) => {
        const selectEnd = options?.selectEnd ?? !isCoarsePointerDevice();
        editor.update(() => {
          hydrateRootFromPrompt(text, catalogRef.current, { selectEnd });
        });
      },
      insertText: (text: string) => {
        editor.update(() => {
          const current = serializeRootToPrompt();
          const joined = current.length > 0 ? `${current}\n${text}` : text;
          hydrateRootFromPrompt(joined, catalogRef.current);
        });
        editor.focus();
      },
      removeTrigger: (match: ComposerTriggerMatch) => {
        editor.update(() => {
          const node = $getNodeByKey(match.nodeKey);
          if (!$isTextNode(node)) return;
          const content = node.getTextContent();
          const before = content.slice(0, match.startOffset);
          const after = content.slice(match.endOffset);
          const next = `${before}${after}`;
          if (next.length === 0) {
            node.remove();
          } else {
            node.setTextContent(next);
            node.select(before.length, before.length);
          }
        });
      },
      insertReference: (match: ComposerTriggerMatch, refPayload: ComposerReferencePayload) => {
        editor.update(() => {
          const node = $getNodeByKey(match.nodeKey);
          if (!$isTextNode(node)) return;
          const content = node.getTextContent();
          const before = content.slice(0, match.startOffset);
          const after = content.slice(match.endOffset);

          const refNode = $createReferenceNode(refPayload);
          const trailingText = after.startsWith(" ") ? after : ` ${after}`;
          const afterNode = $createTextNode(trailingText);

          if (before.length > 0) {
            node.setTextContent(before);
            node.insertAfter(refNode);
            refNode.insertAfter(afterNode);
          } else {
            node.replace(refNode);
            refNode.insertAfter(afterNode);
          }
          afterNode.select(1, 1);
        });
        editor.focus();
      },
      insertReferenceAtCursor: (refPayload: ComposerReferencePayload) => {
        editor.update(() => {
          const refNode = $createReferenceNode(refPayload);
          const trailingSpace = $createTextNode(" ");
          const selection = $getSelection();
          if ($isRangeSelection(selection)) {
            selection.insertNodes([refNode, trailingSpace]);
            trailingSpace.select(1, 1);
            return;
          }
          const root = $getRoot();
          let targetParagraph = root.getLastChild();
          if (!targetParagraph || !("append" in targetParagraph)) {
            targetParagraph = $createParagraphNode();
            root.append(targetParagraph);
          }
          const paragraph = targetParagraph as ReturnType<typeof $createParagraphNode>;
          const lastChild = paragraph.getLastChild();
          if (lastChild && !/\s$/.test(lastChild.getTextContent())) {
            paragraph.append($createTextNode(" "));
          }
          paragraph.append(refNode, trailingSpace);
          trailingSpace.select(1, 1);
        });
        editor.focus();
      },
      replaceReferenceRaw: (oldRaw: string, nextRaw: string, nextName?: string) => {
        editor.update(() => {
          const root = $getRoot();
          for (const paragraph of root.getChildren()) {
            if (!("getChildren" in paragraph) || typeof paragraph.getChildren !== "function") {
              continue;
            }
            const children = (paragraph as { getChildren: () => LexicalNode[] }).getChildren();
            for (const child of children) {
              if (child instanceof ReferenceNode && child.__raw === oldRaw) {
                const replacement = new ReferenceNode(
                  child.__refKind,
                  nextRaw,
                  child.__sigil,
                  nextName ?? child.__name,
                  child.__tooltip,
                  child.__attachmentKind,
                  child.__attachmentMimeType,
                );
                child.replace(replacement);
              }
            }
          }
        });
      },
      removeReferenceByRaw: (raw: string) => {
        editor.update(() => {
          const root = $getRoot();
          for (const paragraph of root.getChildren()) {
            if (!("getChildren" in paragraph) || typeof paragraph.getChildren !== "function") {
              continue;
            }
            const children = (paragraph as { getChildren: () => LexicalNode[] }).getChildren();
            for (const child of children) {
              if (child instanceof ReferenceNode && child.__raw === raw) {
                const prev = child.getPreviousSibling();
                const next = child.getNextSibling();
                if (
                  $isTextNode(next) &&
                  next.getTextContent().startsWith(" ") &&
                  (!prev || prev.getTextContent().length === 0 || /\s$/.test(prev.getTextContent()))
                ) {
                  const rest = next.getTextContent().slice(1);
                  if (rest.length === 0) {
                    next.remove();
                  } else {
                    next.setTextContent(rest);
                  }
                }
                child.remove();
              }
            }
          }
        });
      },
      removeReference: (kind: PromptReferenceKind, name: string) => {
        editor.update(() => {
          const root = $getRoot();
          for (const paragraph of root.getChildren()) {
            if (!("getChildren" in paragraph) || typeof paragraph.getChildren !== "function") {
              continue;
            }
            const children = (paragraph as { getChildren: () => LexicalNode[] }).getChildren();
            for (const child of children) {
              if (
                child instanceof ReferenceNode &&
                child.__refKind === kind &&
                child.__name === name
              ) {
                const prev = child.getPreviousSibling();
                const next = child.getNextSibling();
                // Collapse the auto-inserted trailing space when removing the reference pill
                if (
                  $isTextNode(next) &&
                  next.getTextContent().startsWith(" ") &&
                  (!prev || prev.getTextContent().length === 0 || /\s$/.test(prev.getTextContent()))
                ) {
                  const rest = next.getTextContent().slice(1);
                  if (rest.length === 0) {
                    next.remove();
                  } else {
                    next.setTextContent(rest);
                  }
                }
                child.remove();
              }
            }
          }
        });
      },
    };
    return () => {
      editorHandleRef.current = null;
    };
  }, [editor, editorHandleRef, catalogRef]);

  // Auto-convert completed reference tokens (e.g. typed with trailing space/punctuation or pasted)
  useEffect(() => {
    return editor.registerNodeTransform(TextNode, (textNode) => {
      if (editor.isComposing()) return;
      const text = textNode.getTextContent();
      if (!text.includes("$") && !text.includes("@") && !text.includes("/")) return;

      const selection = $getSelection();
      const caretInThisNode =
        $isRangeSelection(selection) &&
        selection.isCollapsed() &&
        selection.anchor.getNode().getKey() === textNode.getKey()
          ? selection.anchor.offset
          : null;

      const segments = tokenizePromptReferences(text, catalogRef.current);
      // Find first matched reference that is NOT currently being actively edited at its end
      let hasConvertible = false;
      for (const seg of segments) {
        if (seg.kind === "text") continue;
        const segEnd = seg.start + seg.raw.length;
        // For slash commands, verify no previous non-empty sibling exists on this paragraph
        if (seg.kind === "command") {
          let prev: LexicalNode | null = textNode.getPreviousSibling();
          let blocked = false;
          while (prev) {
            if (prev.getTextContent().trim().length > 0) {
              blocked = true;
              break;
            }
            prev = prev.getPreviousSibling();
          }
          if (blocked) continue;
        }
        // Only auto-convert if caret is NOT sitting right at the end of the token without a delimiter
        const delimiterAfter = text.slice(segEnd);
        const isStillTypingAtEnd = caretInThisNode === segEnd && delimiterAfter.length === 0;
        if (!isStillTypingAtEnd) {
          hasConvertible = true;
          break;
        }
      }
      if (!hasConvertible) return;

      // Replace textNode with mixed TextNode + ReferenceNode sequence while preserving caret
      const replacementNodes: LexicalNode[] = [];
      let targetNode: TextNode | null = null;
      let targetOffset = 0;

      for (const seg of segments) {
        const segEnd = seg.start + seg.raw.length;
        if (seg.kind === "text") {
          const tn = $createTextNode(seg.raw);
          replacementNodes.push(tn);
          if (
            caretInThisNode !== null &&
            caretInThisNode >= seg.start &&
            caretInThisNode <= segEnd
          ) {
            targetNode = tn;
            targetOffset = caretInThisNode - seg.start;
          }
        } else {
          const delimiterAfter = text.slice(segEnd);
          const isStillTypingAtEnd = caretInThisNode === segEnd && delimiterAfter.length === 0;
          if (isStillTypingAtEnd) {
            const tn = $createTextNode(seg.raw);
            replacementNodes.push(tn);
            targetNode = tn;
            targetOffset = seg.raw.length;
          } else {
            replacementNodes.push(
              $createReferenceNode({
                kind: seg.kind,
                raw: seg.raw,
                sigil: seg.sigil,
                name: seg.name,
                tooltip: seg.tooltip,
                attachmentKind: seg.attachmentKind,
                attachmentMimeType: seg.attachmentMimeType,
              }),
            );
          }
        }
      }

      if (replacementNodes.length === 0) return;
      const first = replacementNodes[0];
      if (!first) return;
      textNode.replace(first);
      let cursorNode: LexicalNode = first;
      for (let i = 1; i < replacementNodes.length; i += 1) {
        const next = replacementNodes[i];
        if (!next) continue;
        cursorNode.insertAfter(next);
        cursorNode = next;
      }

      if (targetNode) {
        targetNode.select(targetOffset, targetOffset);
      } else if (caretInThisNode !== null) {
        const last = replacementNodes[replacementNodes.length - 1];
        if ($isTextNode(last)) {
          last.selectEnd();
        } else if (last) {
          last.selectNext(0, 0);
        }
      }
    });
  }, [editor, catalogRef]);

  // Guard against Safari/WebKit firing `compositionend` just before the confirming `keydown(Enter)`
  const lastCompositionEndAtRef = useRef(0);

  useEffect(() => {
    const onCompositionEnd = () => {
      lastCompositionEndAtRef.current = Date.now();
    };
    return editor.registerRootListener((rootElement, prevRootElement) => {
      prevRootElement?.removeEventListener("compositionend", onCompositionEnd);
      rootElement?.addEventListener("compositionend", onCompositionEnd);
    });
  }, [editor]);

  // Trigger detection on selection changes & blur
  useEffect(() => {
    const unregisterSelection = editor.registerCommand(
      SELECTION_CHANGE_COMMAND,
      () => {
        onTriggerChange(detectTriggerInSelection());
        return false;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      (event) => {
        if (!triggerOpenRef.current) return false;
        event?.preventDefault();
        onTriggerNav("down");
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      (event) => {
        if (!triggerOpenRef.current) return false;
        event?.preventDefault();
        onTriggerNav("up");
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event) => {
        if (!triggerOpenRef.current) return false;
        event?.preventDefault();
        onTriggerNav("confirm");
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterEscape = editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      (event) => {
        if (!triggerOpenRef.current) return false;
        event?.preventDefault();
        onTriggerNav("close");
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event: KeyboardEvent | null) => {
        if (
          event?.isComposing ||
          editor.isComposing() ||
          event?.keyCode === 229 ||
          Date.now() - lastCompositionEndAtRef.current < 100
        ) {
          return false;
        }
        if (triggerOpenRef.current) {
          event?.preventDefault();
          onTriggerNav("confirm");
          return true;
        }
        if (event) {
          const action = resolveComposerEnterAction(
            event,
            sendShortcutRef.current,
            isCoarsePointerDevice(),
          );
          if (action === "newline") {
            return false;
          }
          event.preventDefault();
          onSubmit(action);
          return true;
        }
        return false;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterPaste = editor.registerCommand(
      PASTE_COMMAND,
      (event: ClipboardEvent | InputEvent | KeyboardEvent) => {
        if (!("clipboardData" in event) || !event.clipboardData) {
          return false;
        }
        const dt = event.clipboardData;
        const pastedFiles: File[] = [];
        if (dt.files && dt.files.length > 0) {
          for (const f of Array.from(dt.files)) {
            pastedFiles.push(f);
          }
        } else if (dt.items && dt.items.length > 0) {
          for (const item of Array.from(dt.items)) {
            if (item.kind === "file") {
              const f = item.getAsFile();
              if (f) pastedFiles.push(f);
            }
          }
        }

        if (pastedFiles.length > 0 && pasteHandlersRef.current.onPasteFiles) {
          event.preventDefault();
          pasteHandlersRef.current.onPasteFiles(pastedFiles);
          return true;
        }

        const plainText = dt.getData("text/plain");
        if (plainText && pasteHandlersRef.current.onPasteLongText) {
          const lineCount = plainText.split(/\r?\n/).length;
          if (
            plainText.length >= LONG_PASTE_CHAR_THRESHOLD ||
            lineCount >= LONG_PASTE_LINE_THRESHOLD
          ) {
            event.preventDefault();
            pasteHandlersRef.current.onPasteLongText(plainText, lineCount);
            return true;
          }
        }

        return false;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const rootEl = editor.getRootElement();
    const handleBlur = () => onBlur();
    rootEl?.addEventListener("blur", handleBlur);

    return () => {
      unregisterSelection();
      unregisterDown();
      unregisterUp();
      unregisterTab();
      unregisterEscape();
      unregisterEnter();
      unregisterPaste();
      rootEl?.removeEventListener("blur", handleBlur);
    };
  }, [editor, triggerOpenRef, sendShortcutRef, onTriggerChange, onTriggerNav, onSubmit, onBlur]);

  return null;
}

export interface ComposerEditorProps {
  initialText?: string;
  placeholder: string;
  minRows?: 2 | 3;
  catalog: PromptReferenceCatalog;
  triggerOpen: boolean;
  sendShortcut?: SendShortcutMode;
  onChange: (plainText: string) => void;
  onTriggerChange: (match: ComposerTriggerMatch | null) => void;
  onTriggerNav: (action: "up" | "down" | "confirm" | "close") => void;
  onSubmit: (intent?: "default" | "steer") => void;
  onBlur: () => void;
  onPasteFiles?: (files: File[]) => void;
  onPasteLongText?: (text: string, lineCount: number) => void;
}

export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  function ComposerEditor(
    {
      initialText = "",
      placeholder,
      minRows = 2,
      catalog,
      triggerOpen,
      sendShortcut = "mod_enter",
      onChange,
      onTriggerChange,
      onTriggerNav,
      onSubmit,
      onBlur,
      onPasteFiles,
      onPasteLongText,
    },
    ref,
  ) {
    const editorHandleRef = useRef<ComposerEditorHandle | null>(null);
    const catalogRef = useRef<PromptReferenceCatalog>(catalog);
    catalogRef.current = catalog;
    const triggerOpenRef = useRef(triggerOpen);
    triggerOpenRef.current = triggerOpen;
    const sendShortcutRef = useRef<SendShortcutMode>(sendShortcut);
    sendShortcutRef.current = sendShortcut;
    const initialTextRef = useRef(initialText);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => editorHandleRef.current?.focus(),
        blur: () => editorHandleRef.current?.blur(),
        clear: (options?: { preserveFocus?: boolean }) => editorHandleRef.current?.clear(options),
        setText: (text: string, options?: { selectEnd?: boolean }) =>
          editorHandleRef.current?.setText(text, options),
        insertText: (text: string) => editorHandleRef.current?.insertText(text),
        removeTrigger: (match: ComposerTriggerMatch) =>
          editorHandleRef.current?.removeTrigger(match),
        insertReference: (match: ComposerTriggerMatch, refPayload: ComposerReferencePayload) =>
          editorHandleRef.current?.insertReference(match, refPayload),
        insertReferenceAtCursor: (refPayload: ComposerReferencePayload) =>
          editorHandleRef.current?.insertReferenceAtCursor(refPayload),
        replaceReferenceRaw: (oldRaw: string, nextRaw: string, nextName?: string) =>
          editorHandleRef.current?.replaceReferenceRaw(oldRaw, nextRaw, nextName),
        removeReference: (kind: PromptReferenceKind, name: string) =>
          editorHandleRef.current?.removeReference(kind, name),
        removeReferenceByRaw: (raw: string) => editorHandleRef.current?.removeReferenceByRaw(raw),
      }),
      [],
    );

    const initialConfig = useMemo(
      () => ({
        namespace: "VaelComposer",
        nodes: [ReferenceNode],
        editorState: initialTextRef.current
          ? () => {
              hydrateRootFromPrompt(initialTextRef.current, catalogRef.current, {
                selectEnd: false,
              });
            }
          : undefined,
        onError: (err: Error) => {
          console.error("[VaelComposer]", err);
        },
        theme: {
          paragraph: styles.composerParagraph,
        },
      }),
      [],
    );

    const handleLexicalChange = (
      editorState: Parameters<Parameters<typeof OnChangePlugin>[0]["onChange"]>[0],
      _editor: LexicalEditor,
    ) => {
      editorState.read(() => {
        const text = serializeRootToPrompt();
        onChange(text);
        onTriggerChange(detectTriggerInSelection());
      });
    };

    return (
      <LexicalComposer initialConfig={initialConfig}>
        <div className={styles.composerEditorShell}>
          <PlainTextPlugin
            contentEditable={
              <ContentEditable
                className={styles.composerEditable}
                data-rows={String(minRows)}
                aria-placeholder={placeholder}
                placeholder={<div className={styles.composerPlaceholder}>{placeholder}</div>}
              />
            }
            ErrorBoundary={LexicalErrorBoundary}
          />
          <HistoryPlugin />
          <OnChangePlugin onChange={handleLexicalChange} ignoreSelectionChange />
          <ComposerBridgePlugin
            editorHandleRef={editorHandleRef}
            catalogRef={catalogRef}
            triggerOpenRef={triggerOpenRef}
            sendShortcutRef={sendShortcutRef}
            onTriggerChange={onTriggerChange}
            onTriggerNav={onTriggerNav}
            onSubmit={onSubmit}
            onBlur={onBlur}
            onPasteFiles={onPasteFiles}
            onPasteLongText={onPasteLongText}
          />
        </div>
      </LexicalComposer>
    );
  },
);
