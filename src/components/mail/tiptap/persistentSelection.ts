import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

/**
 * Persistent, theme-colored selection highlight for the plain draft editor.
 *
 * Why: the AI-instruction input lives *outside* the editor. Clicking it blurs
 * the contenteditable, and the browser hides a non-focused element's native
 * ::selection — so the user's selection visually vanishes the moment they go to
 * type an instruction for it ("選択が解除された" — B1). The selection is still
 * tracked functionally (blur fires no PM transaction, so onSelectionUpdate does
 * not clear it), but the lost highlight makes it *look* gone and hides which
 * text the instruction will target.
 *
 * Fix: paint the selected range with a ProseMirror decoration instead of
 * relying on native ::selection. A decoration is part of the rendered doc, so
 * it survives the focus moving to the instruction input, and it is styled with
 * the theme accent (B2) via the `.draft-sel` class.
 *
 * Lifecycle of the highlight range:
 * - a non-empty selection sets it;
 * - collapsing the selection *inside* the editor (click / arrow — these dispatch
 *   a selection transaction) clears it: the user deselected on purpose;
 * - blur dispatches no transaction, so the range persists through it;
 * - any content edit (docChanged) clears it — the instruction would now target
 *   stale text;
 * - an explicit "clear" meta (sent after an instruction is applied) clears it.
 */

type HighlightRange = { from: number; to: number } | null;

export const persistentSelectionKey = new PluginKey<HighlightRange>(
  "persistentSelection",
);

export const PersistentSelection = Extension.create({
  name: "persistentSelection",
  addProseMirrorPlugins() {
    return [
      new Plugin<HighlightRange>({
        key: persistentSelectionKey,
        state: {
          init: () => null,
          apply(tr, prev) {
            // An edit invalidates the highlighted span (positions + staleness).
            if (tr.docChanged) return null;
            if (tr.getMeta(persistentSelectionKey) === "clear") return null;
            // Transactions that do not touch the selection (e.g. a flush meta)
            // leave the highlight as-is — crucially this is NOT how blur
            // arrives: blur dispatches no transaction at all, so the range
            // already survives it.
            if (!tr.selectionSet) return prev;
            const sel = tr.selection;
            return sel.empty ? null : { from: sel.from, to: sel.to };
          },
        },
        props: {
          decorations(state) {
            const range = persistentSelectionKey.getState(state);
            if (!range) return null;
            return DecorationSet.create(state.doc, [
              Decoration.inline(range.from, range.to, { class: "draft-sel" }),
            ]);
          },
        },
      }),
    ];
  },
});
