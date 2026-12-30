import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { useLexicalNodeSelection } from "@lexical/react/useLexicalNodeSelection";
import {
  $addUpdateTag,
  $createParagraphNode,
  $createTextNode,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  COMMAND_PRIORITY_HIGH,
  COPY_COMMAND,
  CUT_COMMAND,
  CUT_TAG,
  DecoratorNode,
  DROP_COMMAND,
  HISTORIC_TAG,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND,
  type LexicalEditor,
  type LexicalNode,
  type NodeKey,
  PASTE_COMMAND,
  PASTE_TAG,
  type SerializedLexicalNode,
  type Spread,
} from "lexical";
import { forwardRef, type ReactNode, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import {
  type CaretTextSnapshot,
  type ComposerTriggerMatch,
  type ComposerTriggerPrefix,
  INITIAL_TRIGGER_SESSION,
  nextTriggerSession,
  type TriggerSessionState,
  type TriggerUpdateOrigin,
} from "../lib/composer-trigger.js";
import {
  dismissVirtualKeyboard,
  isCoarsePointerDevice,
  resolveComposerEnterAction,
  type SendShortcutMode,
} from "../lib/input-device.js";
import {
  type ComposerInlineReference,
  type PromptReferenceCatalog,
  type PromptReferenceKind,
  type SerializedPromptPart,
  serializePromptParts,
  tokenizePromptReferences,
} from "../lib/prompt-tokens.js";
import styles from "../styles/composer.module.css";
import { ReferenceToken } from "./ReferenceToken.js";

export type { ComposerInlineReference, ComposerTriggerMatch, ComposerTriggerPrefix };

export interface ComposerReferencePayload {
  kind: PromptReferenceKind;
  raw: string;
  sigil: "$" | "@" | "/";
  name: string;
  entityId?: string;
  tooltip?: string;
  attachmentKind?: "image" | "file";
  attachmentMimeType?: string;
}

export const LONG_PASTE_CHAR_THRESHOLD = 8_000;
export const LONG_PASTE_LINE_THRESHOLD = 150;

const HYDRATE_TAG = "vael-hydrate";
const VAEL_CLIPBOARD_MIME = "application/x-vael-composer";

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
    type: "vael-reference";
    refKind: PromptReferenceKind;
    raw: string;
    sigil: "$" | "@" | "/";
    name: string;
    entityId?: string;
    tooltip: string;
    attachmentKind?: "image" | "file";
    attachmentMimeType?: string;
  },
  SerializedLexicalNode
>;

type ClipboardSliceNode = { type: "text"; text: string } | SerializedReferenceNode;

interface ComposerClipboardPayload {
  version: 1;
  paragraphs: ClipboardSliceNode[][];
}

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
  __entityId?: string;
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
      node.__entityId,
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
      undefined,
      serialized.entityId,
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
    entityId?: string,
  ) {
    super(key);
    this.__refKind = refKind;
    this.__raw = raw;
    this.__sigil = sigil;
    this.__name = name;
    this.__entityId = entityId;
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
      entityId: this.__entityId,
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
    undefined,
    payload.entityId,
  );
}

function readRootDocumentSnapshot(): {
  text: string;
  references: ComposerInlineReference[];
} {
  const root = $getRoot();
  const paragraphTexts: string[] = [];
  const references: ComposerInlineReference[] = [];

  for (const paragraph of root.getChildren()) {
    if (!("getChildren" in paragraph) || typeof paragraph.getChildren !== "function") {
      paragraphTexts.push(paragraph.getTextContent());
      continue;
    }
    const parts: SerializedPromptPart[] = [];
    const children = (paragraph as { getChildren: () => LexicalNode[] }).getChildren();
    for (const child of children) {
      if (child instanceof ReferenceNode) {
        parts.push({ kind: "reference", sigil: child.__sigil, raw: child.__raw });
        references.push({
          kind: child.__refKind,
          raw: child.__raw,
          sigil: child.__sigil,
          name: child.__name,
          entityId: child.__entityId,
        });
      } else {
        const chunk = child.getTextContent();
        if (chunk.length > 0) {
          parts.push({ kind: "text", text: chunk });
        }
      }
    }
    paragraphTexts.push(serializePromptParts(parts));
  }

  return {
    text: paragraphTexts.join("\n"),
    references,
  };
}

function readCaretSnapshot(): CaretTextSnapshot | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return null;

  const anchorNode = selection.anchor.getNode();
  if (!$isTextNode(anchorNode)) return null;

  let hasNonEmptyPrevSibling = false;
  let prevSiblingLastChar: string | undefined;
  const directPrev = anchorNode.getPreviousSibling();
  if ($isTextNode(directPrev)) {
    const prevText = directPrev.getTextContent();
    if (prevText.length > 0) {
      prevSiblingLastChar = prevText[prevText.length - 1];
    }
  }

  let prev: LexicalNode | null = directPrev;
  while (prev) {
    if (prev instanceof ReferenceNode || prev.getTextContent().trim().length > 0) {
      hasNonEmptyPrevSibling = true;
      break;
    }
    prev = prev.getPreviousSibling();
  }

  return {
    isCollapsed: selection.isCollapsed(),
    nodeKey: anchorNode.getKey(),
    text: anchorNode.getTextContent(),
    offset: selection.anchor.offset,
    hasNonEmptyPrevSibling,
    prevSiblingLastChar,
  };
}

function hydrateRootFromPrompt(
  text: string,
  catalog: PromptReferenceCatalog,
  options?: { selectEnd?: boolean },
): void {
  const root = $getRoot();
  root.clear();
  // Tokenize full multiline text first so fenced code blocks suppress false chip hydration.
  const segments = tokenizePromptReferences(text, catalog);
  let currentParagraph = $createParagraphNode();
  root.append(currentParagraph);

  for (const seg of segments) {
    if (seg.kind === "text") {
      const parts = seg.raw.split("\n");
      for (let idx = 0; idx < parts.length; idx += 1) {
        if (idx > 0) {
          currentParagraph = $createParagraphNode();
          root.append(currentParagraph);
        }
        const chunk = parts[idx];
        if (chunk && chunk.length > 0) {
          currentParagraph.append($createTextNode(chunk));
        }
      }
    } else {
      currentParagraph.append(
        $createReferenceNode({
          kind: seg.kind,
          raw: seg.raw,
          sigil: seg.sigil,
          name: seg.name,
          entityId:
            seg.nodeId ??
            seg.presetId ??
            seg.taskId ??
            (seg.kind === "skill" ? seg.name : undefined),
          tooltip: seg.tooltip,
          attachmentKind: seg.attachmentKind,
          attachmentMimeType: seg.attachmentMimeType,
        }),
      );
    }
  }
  if (options?.selectEnd !== false) {
    root.selectEnd();
  }
}

function serializeClipboardSlice(): {
  payload: ComposerClipboardPayload;
  plainText: string;
} | null {
  const selection = $getSelection();
  if (!selection) return null;

  if ($isNodeSelection(selection)) {
    const nodes = selection.getNodes();
    if (!nodes.some((n) => n instanceof ReferenceNode)) return null;
    const row: ClipboardSliceNode[] = [];
    const parts: SerializedPromptPart[] = [];
    for (const node of nodes) {
      if (node instanceof ReferenceNode) {
        row.push(node.exportJSON());
        parts.push({ kind: "reference", sigil: node.__sigil, raw: node.__raw });
      } else {
        const text = node.getTextContent();
        if (text.length > 0) {
          row.push({ type: "text", text });
          parts.push({ kind: "text", text });
        }
      }
    }
    return {
      payload: { version: 1, paragraphs: [row] },
      plainText: serializePromptParts(parts),
    };
  }

  if (!$isRangeSelection(selection) || selection.isCollapsed()) return null;
  const nodes = selection.getNodes();
  if (!nodes.some((n) => n instanceof ReferenceNode)) return null;

  const isBackward = selection.isBackward();
  const startPoint = isBackward ? selection.focus : selection.anchor;
  const endPoint = isBackward ? selection.anchor : selection.focus;

  const paragraphOrder: string[] = [];
  const paragraphSlices = new Map<string, ClipboardSliceNode[]>();
  const ensureParagraph = (key: string): ClipboardSliceNode[] => {
    let list = paragraphSlices.get(key);
    if (!list) {
      list = [];
      paragraphSlices.set(key, list);
      paragraphOrder.push(key);
    }
    return list;
  };

  for (const node of nodes) {
    if ($isParagraphNode(node)) {
      ensureParagraph(node.getKey());
      continue;
    }
    const parentKey = node.getParent()?.getKey() ?? "__root__";
    const list = ensureParagraph(parentKey);
    if (node instanceof ReferenceNode) {
      list.push(node.exportJSON());
    } else if ($isTextNode(node)) {
      const fullText = node.getTextContent();
      let start = 0;
      let end = fullText.length;
      if (startPoint.type === "text" && startPoint.key === node.getKey()) {
        start = startPoint.offset;
      }
      if (endPoint.type === "text" && endPoint.key === node.getKey()) {
        end = endPoint.offset;
      }
      const sliced = fullText.slice(start, end);
      if (sliced.length > 0) {
        list.push({ type: "text", text: sliced });
      }
    }
  }

  const paragraphs = paragraphOrder.map((key) => paragraphSlices.get(key) ?? []);
  const plainText = paragraphs
    .map((row) =>
      serializePromptParts(
        row.map((item) =>
          item.type === "text"
            ? { kind: "text", text: item.text }
            : { kind: "reference", sigil: item.sigil, raw: item.raw },
        ),
      ),
    )
    .join("\n");

  return {
    payload: { version: 1, paragraphs },
    plainText,
  };
}

function parseComposerClipboardPayload(raw: string): ComposerClipboardPayload | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const candidate = parsed as Partial<ComposerClipboardPayload>;
    if (candidate.version !== 1 || !Array.isArray(candidate.paragraphs)) return null;

    const validKinds = new Set<PromptReferenceKind>([
      "skill",
      "repo",
      "command",
      "task",
      "preset",
      "machine",
      "attachment",
    ]);
    const paragraphs: ClipboardSliceNode[][] = [];

    for (const row of candidate.paragraphs) {
      if (!Array.isArray(row)) return null;
      const cleanRow: ClipboardSliceNode[] = [];
      for (const rawItem of row) {
        if (!rawItem || typeof rawItem !== "object") return null;
        const item = rawItem as Record<string, unknown>;
        if (item.type === "text" && typeof item.text === "string") {
          cleanRow.push({ type: "text", text: item.text });
        } else if (
          item.type === "vael-reference" &&
          typeof item.raw === "string" &&
          typeof item.name === "string" &&
          (item.sigil === "@" || item.sigil === "$" || item.sigil === "/") &&
          typeof item.refKind === "string" &&
          validKinds.has(item.refKind as PromptReferenceKind)
        ) {
          cleanRow.push({
            type: "vael-reference",
            version: 1,
            refKind: item.refKind as PromptReferenceKind,
            raw: item.raw,
            sigil: item.sigil,
            name: item.name,
            entityId: typeof item.entityId === "string" ? item.entityId : undefined,
            tooltip: typeof item.tooltip === "string" ? item.tooltip : "",
            attachmentKind:
              item.attachmentKind === "image" || item.attachmentKind === "file"
                ? item.attachmentKind
                : undefined,
            attachmentMimeType:
              typeof item.attachmentMimeType === "string" ? item.attachmentMimeType : undefined,
          });
        } else {
          return null;
        }
      }
      paragraphs.push(cleanRow);
    }

    return { version: 1, paragraphs };
  } catch {
    return null;
  }
}

function createNodesFromClipboardRow(row: readonly ClipboardSliceNode[]): LexicalNode[] {
  const out: LexicalNode[] = [];
  for (const item of row) {
    if (item.type === "text") {
      if (item.text.length > 0) {
        out.push($createTextNode(item.text));
      }
    } else {
      out.push(ReferenceNode.importJSON(item));
    }
  }
  return out;
}

function classifyTriggerOrigin(
  tags: ReadonlySet<string>,
  hasContentMutation: boolean,
): TriggerUpdateOrigin {
  if (tags.has(PASTE_TAG)) return "paste";
  if (tags.has(CUT_TAG)) return "cut";
  if (tags.has(HISTORIC_TAG)) return "historic";
  if (tags.has(HYDRATE_TAG)) return "hydrate";
  return hasContentMutation ? "typing" : "selection";
}

interface BridgePluginProps {
  editorHandleRef: React.MutableRefObject<ComposerEditorHandle | null>;
  catalogRef: React.MutableRefObject<PromptReferenceCatalog>;
  triggerOpenRef: React.MutableRefObject<boolean>;
  triggerVisibleRef: React.MutableRefObject<boolean>;
  sendShortcutRef: React.MutableRefObject<SendShortcutMode>;
  onReferencesInit?: (references: ComposerInlineReference[]) => void;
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
  triggerVisibleRef,
  sendShortcutRef,
  onReferencesInit,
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
  const triggerSessionRef = useRef<TriggerSessionState>(INITIAL_TRIGGER_SESSION);
  const onReferencesInitRef = useRef(onReferencesInit);
  onReferencesInitRef.current = onReferencesInit;

  // Report initial hydrated inline references once on mount so parent state starts from the AST.
  useEffect(() => {
    const init = onReferencesInitRef.current;
    if (!init) return;
    editor.getEditorState().read(() => {
      init(readRootDocumentSnapshot().references);
    });
  }, [editor]);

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
            { discrete: true, tag: HYDRATE_TAG },
          );
          return;
        }
        editor.update(
          () => {
            const root = $getRoot();
            root.clear();
            const p = $createParagraphNode();
            root.append(p);
            p.selectStart();
          },
          { tag: HYDRATE_TAG },
        );
      },
      setText: (text: string, options?: { selectEnd?: boolean }) => {
        const selectEnd = options?.selectEnd ?? !isCoarsePointerDevice();
        editor.update(
          () => {
            hydrateRootFromPrompt(text, catalogRef.current, { selectEnd });
          },
          { tag: HYDRATE_TAG },
        );
      },
      insertText: (text: string) => {
        editor.update(
          () => {
            const current = readRootDocumentSnapshot().text;
            const joined = current.length > 0 ? `${current}\n${text}` : text;
            hydrateRootFromPrompt(joined, catalogRef.current);
          },
          { tag: HYDRATE_TAG },
        );
        editor.focus();
      },
      removeTrigger: (match: ComposerTriggerMatch) => {
        editor.update(
          () => {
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
          },
          { tag: HYDRATE_TAG },
        );
      },
      insertReference: (match: ComposerTriggerMatch, refPayload: ComposerReferencePayload) => {
        editor.update(
          () => {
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
          },
          { tag: HYDRATE_TAG },
        );
        editor.focus();
      },
      insertReferenceAtCursor: (refPayload: ComposerReferencePayload) => {
        editor.update(
          () => {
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
          },
          { tag: HYDRATE_TAG },
        );
        editor.focus();
      },
      replaceReferenceRaw: (oldRaw: string, nextRaw: string, nextName?: string) => {
        editor.update(
          () => {
            const root = $getRoot();
            for (const paragraph of root.getChildren()) {
              if (!("getChildren" in paragraph) || typeof paragraph.getChildren !== "function") {
                continue;
              }
              const children = (paragraph as { getChildren: () => LexicalNode[] }).getChildren();
              for (const child of children) {
                if (child instanceof ReferenceNode && child.__raw === oldRaw) {
                  // Mutate in-place via getWritable() to preserve nodeKey and avoid DOM remount flicker.
                  const writable = child.getWritable();
                  writable.__raw = nextRaw;
                  if (nextName !== undefined) {
                    writable.__name = nextName;
                  }
                }
              }
            }
          },
          { tag: HYDRATE_TAG },
        );
      },
      removeReferenceByRaw: (raw: string) => {
        editor.update(
          () => {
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
                    (!prev ||
                      prev.getTextContent().length === 0 ||
                      /\s$/.test(prev.getTextContent()))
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
          },
          { tag: HYDRATE_TAG },
        );
      },
      removeReference: (kind: PromptReferenceKind, name: string) => {
        editor.update(
          () => {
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
                    (!prev ||
                      prev.getTextContent().length === 0 ||
                      /\s$/.test(prev.getTextContent()))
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
          },
          { tag: HYDRATE_TAG },
        );
      },
    };
    return () => {
      editorHandleRef.current = null;
    };
  }, [editor, editorHandleRef, catalogRef]);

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

  // Explicit Trigger Session driver powered by Lexical's native update tags and state diff.
  useEffect(() => {
    return editor.registerUpdateListener(
      ({ editorState, prevEditorState, dirtyElements, dirtyLeaves, tags }) => {
        const hasContentMutation = dirtyLeaves.size > 0 || dirtyElements.size > 0;
        const origin = classifyTriggerOrigin(tags, hasContentMutation);
        const caret = editorState.read(() => readCaretSnapshot());
        const prevCaret = prevEditorState.read(() => readCaretSnapshot());
        const nextState = nextTriggerSession(triggerSessionRef.current, {
          origin,
          caret,
          prevCaret,
        });
        triggerSessionRef.current = nextState;
        onTriggerChange(nextState.active);
      },
    );
  }, [editor, onTriggerChange]);

  // Keyboard navigation, structured internal Copy/Cut/Paste, and blur handling
  useEffect(() => {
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
        if (!triggerVisibleRef.current) return false;
        event?.preventDefault();
        triggerSessionRef.current = nextTriggerSession(triggerSessionRef.current, {
          origin: "dismiss",
          caret: null,
          prevCaret: null,
          rememberDismiss: true,
        });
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

    const unregisterCopy = editor.registerCommand(
      COPY_COMMAND,
      (event: ClipboardEvent | KeyboardEvent | null) => {
        if (!event || !("clipboardData" in event) || !event.clipboardData) return false;
        const slice = editor.getEditorState().read(() => serializeClipboardSlice());
        if (!slice) return false;
        event.preventDefault();
        event.clipboardData.setData("text/plain", slice.plainText);
        event.clipboardData.setData(VAEL_CLIPBOARD_MIME, JSON.stringify(slice.payload));
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterCut = editor.registerCommand(
      CUT_COMMAND,
      (event: ClipboardEvent | KeyboardEvent | null) => {
        if (!event || !("clipboardData" in event) || !event.clipboardData) return false;
        const slice = editor.getEditorState().read(() => serializeClipboardSlice());
        if (!slice) return false;
        event.preventDefault();
        event.clipboardData.setData("text/plain", slice.plainText);
        event.clipboardData.setData(VAEL_CLIPBOARD_MIME, JSON.stringify(slice.payload));
        editor.update(
          () => {
            const selection = $getSelection();
            if ($isRangeSelection(selection)) {
              selection.removeText();
            } else if ($isNodeSelection(selection)) {
              for (const node of selection.getNodes()) {
                node.remove();
              }
            }
          },
          { tag: CUT_TAG },
        );
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterDrop = editor.registerCommand(
      DROP_COMMAND,
      () => {
        $addUpdateTag(PASTE_TAG);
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

        const structuredRaw = dt.getData(VAEL_CLIPBOARD_MIME);
        const structuredPayload = parseComposerClipboardPayload(structuredRaw);
        if (structuredPayload && structuredPayload.paragraphs.length > 0) {
          event.preventDefault();
          editor.update(
            () => {
              let selection = $getSelection();
              if ($isNodeSelection(selection)) {
                for (const node of selection.getNodes()) {
                  node.remove();
                }
                selection = $getSelection();
              }
              if (!$isRangeSelection(selection)) {
                $getRoot().selectEnd();
                selection = $getSelection();
              }
              if (!$isRangeSelection(selection)) return;

              const [firstRow, ...restRows] = structuredPayload.paragraphs;
              if (firstRow) {
                const firstNodes = createNodesFromClipboardRow(firstRow);
                if (firstNodes.length > 0) {
                  selection.insertNodes(firstNodes);
                }
              }
              for (const row of restRows) {
                const currentSel = $getSelection();
                if (!$isRangeSelection(currentSel)) break;
                currentSel.insertParagraph();
                const rowNodes = createNodesFromClipboardRow(row);
                if (rowNodes.length > 0) {
                  const afterBreak = $getSelection();
                  if ($isRangeSelection(afterBreak)) {
                    afterBreak.insertNodes(rowNodes);
                  }
                }
              }
            },
            { tag: PASTE_TAG },
          );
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
    const handleBlur = () => {
      triggerSessionRef.current = nextTriggerSession(triggerSessionRef.current, {
        origin: "dismiss",
        caret: null,
        prevCaret: null,
        rememberDismiss: false,
      });
      onBlur();
    };
    rootEl?.addEventListener("blur", handleBlur);

    return () => {
      unregisterDown();
      unregisterUp();
      unregisterTab();
      unregisterEscape();
      unregisterEnter();
      unregisterCopy();
      unregisterCut();
      unregisterDrop();
      unregisterPaste();
      rootEl?.removeEventListener("blur", handleBlur);
    };
  }, [editor, triggerOpenRef, triggerVisibleRef, sendShortcutRef, onTriggerNav, onSubmit, onBlur]);

  return null;
}

export interface ComposerEditorProps {
  initialText?: string;
  placeholder: string;
  minRows?: 2 | 3;
  catalog: PromptReferenceCatalog;
  /** True when the trigger palette has selectable candidates (intercepts Enter/Tab/Arrows). */
  triggerOpen: boolean;
  /** True whenever the trigger popup is visible, including empty state (intercepts Escape). */
  triggerVisible?: boolean;
  sendShortcut?: SendShortcutMode;
  onChange: (plainText: string, references: ComposerInlineReference[]) => void;
  onReferencesInit?: (references: ComposerInlineReference[]) => void;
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
      triggerVisible,
      sendShortcut = "mod_enter",
      onChange,
      onReferencesInit,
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
    const triggerVisibleRef = useRef(triggerVisible ?? triggerOpen);
    triggerVisibleRef.current = triggerVisible ?? triggerOpen;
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
        const snapshot = readRootDocumentSnapshot();
        onChange(snapshot.text, snapshot.references);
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
            triggerVisibleRef={triggerVisibleRef}
            sendShortcutRef={sendShortcutRef}
            onReferencesInit={onReferencesInit}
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
