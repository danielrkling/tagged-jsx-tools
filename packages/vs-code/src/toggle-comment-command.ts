import vscode from "vscode";
import {
  computeToggleComment,
  findTaggedTemplateRanges,
  type ToggleCommentEdit,
} from "./toggle-comment";

const LANGUAGES = [
  "javascript",
  "javascriptreact",
  "typescript",
  "typescriptreact",
];

export const IN_TEMPLATE_CONTEXT_KEY = "taggedJsx.inTemplate";

/** Cached template ranges per document, invalidated by document version. */
interface RangeCacheEntry {
  version: number;
  ranges: ReturnType<typeof findTaggedTemplateRanges>;
}
const rangeCache = new Map<string, RangeCacheEntry>();

function getTemplateRanges(document: vscode.TextDocument) {
  const key = document.uri.toString();
  const cached = rangeCache.get(key);
  if (cached && cached.version === document.version) {
    return cached.ranges;
  }

  const config = vscode.workspace.getConfiguration("tagged-jsx");
  const tags = config.get<string[]>("customTags", ["jsx", "html"]);
  const ranges = findTaggedTemplateRanges(document.getText(), tags);
  rangeCache.set(key, { version: document.version, ranges });
  return ranges;
}

function isInTemplate(document: vscode.TextDocument, offset: number): boolean {
  for (const range of getTemplateRanges(document)) {
    if (offset >= range.contentStart && offset <= range.contentEnd) {
      return true;
    }
  }
  return false;
}

function updateTemplateContext(editor: vscode.TextEditor | undefined) {
  let inTemplate = false;
  if (
    editor &&
    LANGUAGES.includes(editor.document.languageId) &&
    editor.selections.some((sel) =>
      isInTemplate(editor.document, editor.document.offsetAt(sel.active)),
    )
  ) {
    inTemplate = true;
  }
  vscode.commands.executeCommand(
    "setContext",
    IN_TEMPLATE_CONTEXT_KEY,
    inTemplate,
  );
}

export function registerToggleComment(context: vscode.ExtensionContext) {
  updateTemplateContext(vscode.window.activeTextEditor);

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      updateTemplateContext(editor);
    }),
  );

  context.subscriptions.push(
    vscode.window.onDidChangeTextEditorSelection((event) => {
      if (event.textEditor === vscode.window.activeTextEditor) {
        updateTemplateContext(event.textEditor);
      }
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      rangeCache.delete(event.document.uri.toString());
      const editor = vscode.window.activeTextEditor;
      if (editor && editor.document === event.document) {
        updateTemplateContext(editor);
      }
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument((document) => {
      rangeCache.delete(document.uri.toString());
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("tagged-jsx.toggleComment", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || !LANGUAGES.includes(editor.document.languageId)) return;

      const document = editor.document;
      const text = document.getText();
      const config = vscode.workspace.getConfiguration("tagged-jsx");
      const tags = config.get<string[]>("customTags", ["jsx", "html"]);

      const allEdits: ToggleCommentEdit[] = [];
      for (const selection of editor.selections) {
        const edits = computeToggleComment(
          text,
          tags,
          document.offsetAt(selection.start),
          document.offsetAt(selection.end),
        );
        if (edits) {
          allEdits.push(...edits);
        } else {
          // Not inside a tagged template (or nothing to comment): fall back to
          // the editor's built-in toggle so behavior feels native.
          await vscode.commands.executeCommand("editor.action.commentLine");
          return;
        }
      }

      const safeEdits = sanitizeEdits(allEdits, text.length);
      if (safeEdits.length === 0) return;

      await editor.edit((builder) => {
        for (const edit of safeEdits) {
          // TextEditorEdit.replace takes a Position or Range plus the text —
          // never separate start/end positions.
          builder.replace(
            new vscode.Range(
              document.positionAt(edit.offset),
              document.positionAt(edit.offset + edit.length),
            ),
            edit.newText,
          );
        }
      });
    }),
  );
}

/**
 * Multi-cursor selections can produce identical or overlapping edits, which
 * corrupts VS Code's text buffer (piece tree). Deduplicate, clamp, sort, and
 * drop anything that overlaps an earlier edit.
 */
function sanitizeEdits(
  edits: ToggleCommentEdit[],
  documentLength: number,
): ToggleCommentEdit[] {
  const seen = new Set<string>();
  const deduped: ToggleCommentEdit[] = [];
  for (const edit of edits) {
    const offset = Math.max(0, Math.min(edit.offset, documentLength));
    const length = Math.max(
      0,
      Math.min(edit.length, documentLength - offset),
    );
    const key = `${offset}:${length}:${edit.newText}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ offset, length, newText: edit.newText });
  }

  deduped.sort((a, b) => a.offset - b.offset || a.length - b.length);

  const result: ToggleCommentEdit[] = [];
  let lastEnd = -1;
  for (const edit of deduped) {
    if (edit.offset < lastEnd) continue; // overlaps the previous edit
    result.push(edit);
    lastEnd = edit.offset + edit.length;
  }
  return result;
}
