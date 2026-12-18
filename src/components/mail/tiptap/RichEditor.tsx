"use client";

import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import type { Editor } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import HardBreak from "@tiptap/extension-hard-break";
import History from "@tiptap/extension-history";
import Bold from "@tiptap/extension-bold";
import Italic from "@tiptap/extension-italic";
import Underline from "@tiptap/extension-underline";
import Link from "@tiptap/extension-link";
import { BulletList, OrderedList, ListItem } from "@tiptap/extension-list";
import Placeholder from "@tiptap/extension-placeholder";
import Image from "@tiptap/extension-image";
import {
  Bold as BoldIcon,
  Italic as ItalicIcon,
  Underline as UnderlineIcon,
  List,
  ListOrdered,
  Link2,
} from "lucide-react";
import { handleLineNavKeyDown, handleTripleClickLine } from "./lineNav";
import { createImeEnterGuard, type ImeEnterGuard } from "./imeEnter";

export interface RichEditorHandle {
  getHtml: () => string;
  getText: () => string;
  /** Replace the whole document (used when applying an AI whole-message edit). */
  setHtml: (html: string) => void;
}

export interface RichEditorChange {
  html: string;
  text: string;
}

/**
 * Image files from a paste/drop DataTransfer. Pasted clipboard images (e.g.
 * screenshots) usually arrive via `items`, not `files`, so check both.
 */
function imageFilesFrom(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const fromFiles = Array.from(dt.files ?? []).filter((f) => f.type.startsWith("image/"));
  if (fromFiles.length) return fromFiles;
  return Array.from(dt.items ?? [])
    .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
    .map((it) => it.getAsFile())
    .filter((f): f is File => f != null);
}

/** One toolbar toggle button. */
function TBtn({
  on,
  active,
  title,
  children,
}: {
  on: () => void;
  active?: boolean;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      // Keep editor focus/selection when clicking the toolbar.
      onMouseDown={(e) => e.preventDefault()}
      onClick={on}
      title={title}
      className={`grid size-7 place-items-center rounded-md transition-colors ${
        active ? "bg-accent text-accent-fg" : "text-fg-muted hover:bg-surface-2 hover:text-fg"
      }`}
    >
      {children}
    </button>
  );
}

/**
 * Rich HTML editor for compose "リッチ編集" mode. Formatting toolbar (bold,
 * italic, underline, lists, link) + inline images (paste/drop, held as base64
 * data URLs; the composer converts them to cid at send time). AI 添削 is not
 * wired here — that lives in the plain editor.
 */
export const RichEditor = forwardRef<
  RichEditorHandle,
  {
    onChange: (c: RichEditorChange) => void;
    /** Controlled initial HTML, applied once the editor is ready. */
    loadHtml?: string | null;
    placeholder?: string;
  }
>(function RichEditor({ onChange, loadHtml, placeholder }, ref) {
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });
  const editorRef = useRef<Editor | null>(null);
  const appliedRef = useRef<string | null>(null);
  // IME-confirm Enter must only CONFIRM the 変換, never split a paragraph
  // (WKWebView fires compositionend before the confirming keydown — see imeEnter).
  const imeRef = useRef<ImeEnterGuard | null>(null);
  if (imeRef.current === null) imeRef.current = createImeEnterGuard();
  const ime = imeRef.current;
  // Bump on every transaction so toolbar active-states stay in sync.
  const [, force] = useState(0);

  const insertImageFiles = (files: File[]) => {
    files
      .filter((f) => f.type.startsWith("image/"))
      .forEach((file) => {
        const reader = new FileReader();
        reader.onload = () =>
          editorRef.current?.chain().focus().setImage({ src: String(reader.result) }).run();
        reader.readAsDataURL(file);
      });
  };

  const editor = useEditor({
    immediatelyRender: false,
    // tiptap 既定の毎トランザクション再レンダは composing 中も止まらない。ここは
    // ツールバーの active 表示のために onTransaction/onSelectionUpdate で自前に
    // force しており（いずれも composing ガード済み）、tiptap 既定の再レンダは
    // 二重かつ無ガードで害になるだけ。無効化して自前 force だけに一本化する。
    shouldRerenderOnTransaction: false,
    extensions: [
      Document,
      Paragraph,
      Text,
      HardBreak,
      History,
      Bold,
      Italic,
      Underline,
      BulletList,
      OrderedList,
      ListItem,
      Link.configure({
        openOnClick: false,
        autolink: true,
        HTMLAttributes: { rel: "noopener noreferrer nofollow" },
      }),
      Image.configure({ inline: false, allowBase64: true }),
      Placeholder.configure({ placeholder: placeholder ?? "本文（画像は貼り付け・ドロップで挿入）" }),
    ],
    content: "",
    editorProps: {
      attributes: {
        class:
          // leading-6: 新規入力行の空行カーソル肥大を軽減（DraftEditor と同方針）。
          // 元HTMLが持つ line-height 等の inline スタイルはCSS詳細度でこのラッパー
          // より優先されるため、引用・元メールの行間はそのまま保たれる。
          "min-h-full text-[15px] leading-6 outline-none [&_img]:my-1.5 [&_img]:max-w-full [&_img]:rounded-md [&_p]:min-h-[1.2em] [&_ul]:list-disc [&_ul]:pl-6 [&_ol]:list-decimal [&_ol]:pl-6 [&_a]:text-accent [&_a]:underline",
        // macOS WKWebView の既定テキスト置換（自動修正・スマート引用符・自動
        // 大文字化）を無効化。「勝手にスペース/大文字が入る」のを防ぐ。
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
        autocomplete: "off",
      },
      // IME 変換を確定する Enter（WKWebView では isComposing=false で届く）は
      // 段落分割させず飲み込む。続けて macOS の行頭/行末移動。
      handleKeyDown: (view, event) => {
        if (ime.isImeConfirmEnter(event)) return true;
        return handleLineNavKeyDown(view, event);
      },
      // 変換の開始/終了を自前で追跡（確定Enter判定に使う）。
      handleDOMEvents: {
        compositionstart: () => {
          ime.onCompositionStart();
          return false;
        },
        compositionend: () => {
          ime.onCompositionEnd();
          return false;
        },
      },
      // トリプルクリック=その行を選択（段落全体ではなく視覚行）。
      handleTripleClick: handleTripleClickLine,
      handlePaste(_view, event) {
        // Only intercept image pastes; text/HTML falls through to ProseMirror.
        const imgs = imageFilesFrom(event.clipboardData);
        if (!imgs.length) return false;
        event.preventDefault();
        insertImageFiles(imgs);
        return true;
      },
      handleDrop(_view, event) {
        const imgs = imageFilesFrom((event as DragEvent).dataTransfer);
        if (!imgs.length) return false;
        event.preventDefault();
        insertImageFiles(imgs);
        return true;
      },
    },
    onUpdate({ editor }) {
      onChangeRef.current({ html: editor.getHTML(), text: editor.getText() });
    },
    onSelectionUpdate({ editor }) {
      // IME 変換中（composing）は React 再描画を走らせない。webkit2gtk(Linux)で
      // 変換中の再描画が入力位置を乱す（カーソルと別の場所に文字が入る）のを防ぐ。
      if (editor.view.composing) return;
      force((n) => n + 1);
    },
    onTransaction({ editor }) {
      if (editor.view.composing) return;
      force((n) => n + 1);
    },
  });
  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);

  // DraftEditor と同じ IME ガード。変換中に setContent すると変換中テキストが消え、
  // 生ローマ字が本文へ漏れる（WKWebView+ProseMirror）。変換中は最新 HTML だけを保留し、
  // compositionend 後に一度だけ適用する。
  const pendingHtmlRef = useRef<string | null>(null);
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function applyHtml(html: string) {
    if (!editor || editor.isDestroyed) return;
    if (editor.view.composing) {
      pendingHtmlRef.current = html;
      if (!pendingTimerRef.current) {
        const tick = () => {
          if (!editor || editor.isDestroyed) {
            pendingTimerRef.current = null;
            return;
          }
          if (editor.view.composing) {
            pendingTimerRef.current = setTimeout(tick, 50);
            return;
          }
          pendingTimerRef.current = null;
          const pending = pendingHtmlRef.current;
          pendingHtmlRef.current = null;
          if (pending != null) {
            editor.commands.setContent(pending);
            onChangeRef.current({ html: editor.getHTML(), text: editor.getText() });
          }
        };
        pendingTimerRef.current = setTimeout(tick, 50);
      }
      return;
    }
    editor.commands.setContent(html);
    onChangeRef.current({ html: editor.getHTML(), text: editor.getText() });
  }

  useImperativeHandle(ref, () => ({
    getHtml: () => editor?.getHTML() ?? "",
    getText: () => editor?.getText() ?? "",
    setHtml: (html: string) => {
      if (!editor) return;
      applyHtml(html);
    },
  }));

  useEffect(() => {
    if (!editor || loadHtml == null) return;
    if (appliedRef.current === loadHtml) return;
    appliedRef.current = loadHtml;
    applyHtml(loadHtml);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, loadHtml]);

  useEffect(() => {
    return () => {
      if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
      editor?.destroy();
    };
  }, [editor]);

  const setLink = () => {
    if (!editor) return;
    const prev = editor.getAttributes("link").href as string | undefined;
    const url = window.prompt("リンクURL（空で解除）", prev ?? "https://");
    if (url === null) return; // cancelled
    const chain = editor.chain().focus().extendMarkRange("link");
    if (url.trim() === "") chain.unsetLink().run();
    else chain.setLink({ href: url.trim() }).run();
  };

  return (
    <>
      <div className="sticky top-0 z-10 mb-2 flex flex-wrap items-center gap-0.5 border-b border-border bg-bg/95 pb-1.5 backdrop-blur">
        <TBtn on={() => editor?.chain().focus().toggleBold().run()} active={editor?.isActive("bold")} title="太字">
          <BoldIcon className="size-4" />
        </TBtn>
        <TBtn on={() => editor?.chain().focus().toggleItalic().run()} active={editor?.isActive("italic")} title="斜体">
          <ItalicIcon className="size-4" />
        </TBtn>
        <TBtn on={() => editor?.chain().focus().toggleUnderline().run()} active={editor?.isActive("underline")} title="下線">
          <UnderlineIcon className="size-4" />
        </TBtn>
        <div className="mx-1 h-5 w-px bg-border" />
        <TBtn on={() => editor?.chain().focus().toggleBulletList().run()} active={editor?.isActive("bulletList")} title="箇条書き">
          <List className="size-4" />
        </TBtn>
        <TBtn on={() => editor?.chain().focus().toggleOrderedList().run()} active={editor?.isActive("orderedList")} title="番号付きリスト">
          <ListOrdered className="size-4" />
        </TBtn>
        <div className="mx-1 h-5 w-px bg-border" />
        <TBtn on={setLink} active={editor?.isActive("link")} title="リンク">
          <Link2 className="size-4" />
        </TBtn>
      </div>
      <EditorContent editor={editor} className="h-full" />
    </>
  );
});
