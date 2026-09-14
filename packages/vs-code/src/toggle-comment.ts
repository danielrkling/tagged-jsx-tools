// Toggle-comment support inside tagged template literals.
//
// Context rules mirror packages/parse/src/tokenize.ts:
//  - In text content (between tags) only `{/* ... */}` and `<!-- ... -->` are
//    comments, so text lines toggle with a `{/* ... */}` JSX comment.
//  - Inside a tag (after `<tag`, before `>`) `//` and `/* */` are comments, so
//    tag lines toggle with a `//` line comment.
//  - A cursor inside a tag name comments out the whole element by wrapping it
//    in a JSX comment (element ranges come from @tagged-jsx/parse).
//  - A cursor inside an attribute comments the whole attribute: `//` when the
//    attribute fits on one line, a block comment when it spans multiple lines.
//  - A selection overlapping a tag name block-comments the whole element(s)
//    (outermost only); otherwise the whole trimmed span gets one block comment
//    when it can safely carry one; otherwise per-line toggling applies.
// The cursor must be inside a tagged template (customTags); otherwise the
// caller falls back to the editor's default comment behavior.

import {
  parse,
  tokenize,
  ELEMENT_NODE,
  BOOLEAN_PROP,
  STRING_PROP,
  EXPRESSION_PROP,
  SPREAD_PROP,
  type ElementNode,
} from "@tagged-jsx/parse";

export interface TemplateRange {
  /** Offset of the opening backtick. */
  openStart: number;
  /** Offset of the first template content char. */
  contentStart: number;
  /** Offset of the closing backtick. */
  contentEnd: number;
  /** Offset just past the closing backtick. */
  closeEnd: number;
}

export interface ToggleCommentEdit {
  offset: number;
  length: number;
  newText: string;
}

export const enum TemplateState {
  Text = 0,
  TagStart = 1,
  Tag = 2,
  HtmlComment = 3,
  LineComment = 4,
  BlockComment = 5,
  JsxComment = 6,
  /** Inside a `${ ... }` expression: regular JS code. */
  Expression = 7,
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function skipString(text: string, quoteIndex: number): number {
  const quote = text[quoteIndex];
  let j = quoteIndex + 1;
  while (j < text.length) {
    if (text[j] === "\\") {
      j += 2;
      continue;
    }
    if (text[j] === quote) return j + 1;
    j++;
  }
  return text.length;
}

/** `i` points at the opening backtick; returns index just past the closing backtick. */
function skipTemplateText(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "$" && text[j + 1] === "{") {
      j = skipExpression(text, j + 1);
      continue;
    }
    if (c === "`") return j + 1;
    j++;
  }
  return text.length;
}

/** `i` points at the `{` of `${`; returns index just past the matching `}`. */
function skipExpression(text: string, i: number): number {
  let j = i;
  let depth = 0;
  while (j < text.length) {
    const c = text[j];
    if (c === "'") {
      j = skipString(text, j);
      continue;
    }
    if (c === '"') {
      j = skipString(text, j);
      continue;
    }
    if (c === "`") {
      j = skipTemplateText(text, j);
      continue;
    }
    if (c === "/" && text[j + 1] === "/") {
      const nl = text.indexOf("\n", j);
      if (nl === -1) return text.length;
      j = nl;
      continue;
    }
    if (c === "/" && text[j + 1] === "*") {
      const end = text.indexOf("*/", j + 2);
      j = end === -1 ? text.length : end + 2;
      continue;
    }
    if (c === "{") {
      depth++;
      j++;
      continue;
    }
    if (c === "}") {
      depth--;
      j++;
      if (depth === 0) return j;
      continue;
    }
    j++;
  }
  return text.length;
}

function isTemplateWhitespace(c: string): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r";
}

/** `i` points at the closing-backtick scan start; returns index of the closing backtick or -1. */
function findTemplateEnd(text: string, from: number): number {
  let j = from;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "`") return j;
    if (c === "$" && text[j + 1] === "{") {
      j = skipExpression(text, j + 1);
      continue;
    }
    j++;
  }
  return -1;
}

export function findTaggedTemplateRanges(
  text: string,
  tags: string[],
): TemplateRange[] {
  if (tags.length === 0) return [];
  const pattern = new RegExp(
    "(?<![\\w$.])(?:" + tags.map(escapeRegExp).join("|") + ")`",
    "g",
  );
  const ranges: TemplateRange[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const openStart = match.index + match[0].length - 1;
    const contentEnd = findTemplateEnd(text, openStart + 1);
    if (contentEnd === -1) continue;
    ranges.push({
      openStart,
      contentStart: openStart + 1,
      contentEnd,
      closeEnd: contentEnd + 1,
    });
    pattern.lastIndex = contentEnd + 1;
  }
  return ranges;
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 || // space
    code === 9 || // \t
    code === 10 || // \n
    code === 13 || // \r
    code === 12 || // \f
    code === 11 // \v
  );
}

function isIdentifierStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code > 127
  );
}

function isIdentifierCharCode(code: number): boolean {
  return (
    isIdentifierStartCode(code) ||
    (code >= 48 && code <= 57) ||
    code === 46 ||
    code === 45 ||
    code === 58
  );
}

/**
 * Tokenizer-style state machine (mirrors STATE_* transitions in
 * packages/parse/src/tokenize.ts) evaluated up to `offset`.
 */
export function stateAtOffset(
  text: string,
  template: TemplateRange,
  offset: number,
): TemplateState {
  let state: TemplateState = TemplateState.Text;
  let returnToTagStart = false;
  const end = Math.min(offset, template.contentEnd);
  let i = template.contentStart;

  while (i < end) {
    const c = text[i];

    switch (state) {
      case TemplateState.LineComment: {
        if (c === "\n") {
          state = returnToTagStart ? TemplateState.TagStart : TemplateState.Tag;
          returnToTagStart = false;
        }
        i++;
        continue;
      }
      case TemplateState.BlockComment: {
        if (c === "*" && text[i + 1] === "/") {
          state = returnToTagStart ? TemplateState.TagStart : TemplateState.Tag;
          returnToTagStart = false;
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      case TemplateState.JsxComment: {
        if (c === "*" && text[i + 1] === "/" && text[i + 2] === "}") {
          state = TemplateState.Text;
          i += 3;
        } else {
          i++;
        }
        continue;
      }
      case TemplateState.HtmlComment: {
        if (c === "-" && text.startsWith("-->", i)) {
          state = TemplateState.Text;
          i += 3;
        } else {
          i++;
        }
        continue;
      }
      default:
        break;
    }

    if (c === "$" && text[i + 1] === "{") {
      const exprEnd = skipExpression(text, i + 1);
      if (offset > i + 1 && offset < exprEnd) {
        return TemplateState.Expression;
      }
      i = exprEnd;
      continue;
    }

    if (state === TemplateState.Text) {
      if (c === "<") {
        if (text.startsWith("<!--", i)) {
          state = TemplateState.HtmlComment;
          i += 4;
        } else {
          state = TemplateState.TagStart;
          i++;
        }
      } else if (c === "{" && text.startsWith("{/*", i)) {
        state = TemplateState.JsxComment;
        i += 3;
      } else {
        i++;
      }
      continue;
    }

    // TagStart / Tag states
    if (isWhitespaceCode(text.charCodeAt(i))) {
      i++;
      continue;
    }
    if (c === "/") {
      if (text[i + 1] === "/") {
        returnToTagStart = state === TemplateState.TagStart;
        state = TemplateState.LineComment;
        i += 2;
        continue;
      }
      if (text[i + 1] === "*") {
        state = TemplateState.BlockComment;
        returnToTagStart = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (c === ">") {
      state = TemplateState.Text;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      i = skipString(text, i);
      continue;
    }
    if (isIdentifierStartCode(text.charCodeAt(i))) {
      while (i < end && isIdentifierCharCode(text.charCodeAt(i))) i++;
      if (state === TemplateState.TagStart) state = TemplateState.Tag;
      continue;
    }
    i++;
  }

  return state;
}

/** Split template content into literal segments around `${ ... }` expressions. */
function splitSegments(
  text: string,
  template: TemplateRange,
): { strings: string[]; offsets: number[] } {
  const strings: string[] = [];
  const offsets: number[] = [];
  let i = template.contentStart;
  while (i < template.contentEnd) {
    const exprStart = text.indexOf("${", i);
    if (exprStart === -1 || exprStart >= template.contentEnd) {
      strings.push(text.slice(i, template.contentEnd));
      offsets.push(i - template.contentStart);
      break;
    }
    strings.push(text.slice(i, exprStart));
    offsets.push(i - template.contentStart);
    i = skipExpression(text, exprStart + 1);
  }
  if (strings.length === 0) {
    strings.push("");
    offsets.push(0);
  }
  return { strings, offsets };
}

/** Map a document offset inside the template to [segment, localOffset]. */
function offsetToSegment(
  offset: number,
  template: TemplateRange,
  offsets: number[],
): { segment: number; local: number } | null {
  const rel = offset - template.contentStart;
  if (rel < 0 || rel > template.contentEnd - template.contentStart) return null;
  for (let i = 0; i < offsets.length; i++) {
    const segStart = offsets[i];
    const segEnd =
      i + 1 < offsets.length ? offsets[i + 1] : template.contentEnd - template.contentStart;
    if (rel >= segStart && rel < segEnd) {
      return { segment: i, local: rel - segStart };
    }
  }
  return null;
}

interface ElementInfo {
  /** Open tag `<` through close tag `>` (document offsets). */
  start: number;
  end: number;
  /** Tag name token range (document offsets); -1 for expression names. */
  nameStart: number;
  nameEnd: number;
}

/** All element ranges (plus tag-name ranges) as document offsets. */
function collectElementInfos(
  text: string,
  template: TemplateRange,
): ElementInfo[] {
  try {
    const { strings, offsets } = splitSegments(text, template);
    const tokens = tokenize(strings);
    const root = parse(tokens);

    const toDoc = (segment: number, local: number): number | undefined => {
      if (segment < 0 || segment >= offsets.length) return undefined;
      return template.contentStart + offsets[segment] + local;
    };

    const infos: ElementInfo[] = [];

    const visit = (node: any): void => {
      if (node.type === ELEMENT_NODE) {
        const el = node as ElementNode;
        const open = el.tokens.openTag.open;
        const closeToken = el.tokens.closeTag
          ? el.tokens.closeTag.close
          : el.tokens.openTag.close;
        const start = toDoc(open.segment, open.start);
        const end = toDoc(closeToken.segment, closeToken.end);
        const nameToken = el.tokens.openTag.name as {
          segment: number;
          start: number;
          end: number;
        };
        const nameStart =
          "start" in nameToken ? toDoc(nameToken.segment, nameToken.start) : undefined;
        const nameEnd =
          "start" in nameToken ? toDoc(nameToken.segment, nameToken.end) : undefined;
        if (start !== undefined && end !== undefined && end > start) {
          infos.push({
            start,
            end,
            nameStart: nameStart ?? -1,
            nameEnd: nameEnd ?? -1,
          });
        }
        for (const child of el.children) visit(child);
      } else if (Array.isArray(node.children)) {
        for (const child of node.children) visit(child);
      }
    };
    visit(root);
    return infos;
  } catch {
    return [];
  }
}

/**
 * Find the innermost element whose full range (open tag through close tag)
 * contains `offset`, using the workspace parser. Returns document offsets.
 */
export function findEnclosingElementRange(
  text: string,
  template: TemplateRange,
  offset: number,
): { start: number; end: number } | null {
  let bestStart = -1;
  let bestEnd = -1;
  for (const info of collectElementInfos(text, template)) {
    if (offset >= info.start && offset < info.end) {
      if (bestStart === -1 || info.end - info.start < bestEnd - bestStart) {
        bestStart = info.start;
        bestEnd = info.end;
      }
    }
  }
  return bestStart === -1 ? null : { start: bestStart, end: bestEnd };
}

/**
 * Find the attribute (prop) range containing `offset` within the open tag of
 * its element. Expression and spread attributes have no token offsets for
 * their value, so their end is found by scanning for the matching `${ ... }`
 * in the raw text.
 */
export function findPropRangeAtOffset(
  text: string,
  template: TemplateRange,
  offset: number,
): { start: number; end: number } | null {
  try {
    const { strings, offsets } = splitSegments(text, template);
    const tokens = tokenize(strings);
    const root = parse(tokens);

    const toDoc = (segment: number, local: number): number | undefined => {
      if (segment < 0 || segment >= offsets.length) return undefined;
      return template.contentStart + offsets[segment] + local;
    };

    let result: { start: number; end: number } | null = null;

    const visit = (node: any): void => {
      if (result) return;
      if (node.type !== ELEMENT_NODE) {
        if (Array.isArray(node.children)) {
          for (const child of node.children) visit(child);
        }
        return;
      }
      const el = node as ElementNode;
      const open = el.tokens.openTag.open;
      const openStart = toDoc(open.segment, open.start);
      const closeToken = el.tokens.closeTag
        ? el.tokens.closeTag.close
        : el.tokens.openTag.close;
      const openEnd = toDoc(closeToken.segment, closeToken.start);
      if (
        openStart === undefined ||
        openEnd === undefined ||
        offset < openStart ||
        offset >= openEnd
      ) {
        for (const child of el.children) visit(child);
        return;
      }

      for (const prop of el.props) {
        const nameToken =
          prop.type === SPREAD_PROP ? prop.tokens.spread : prop.tokens.name;
        const start = toDoc(nameToken.segment, nameToken.start);
        if (start === undefined) continue;

        let end: number | undefined;
        if (prop.type === STRING_PROP) {
          end = toDoc(prop.tokens.string.segment, prop.tokens.string.end);
        } else if (prop.type === BOOLEAN_PROP) {
          end = toDoc(prop.tokens.name.segment, prop.tokens.name.end);
        } else {
          // Expression or spread: scan the raw text for the `${ ... }`.
          const scanFrom =
            prop.type === SPREAD_PROP
              ? toDoc(prop.tokens.spread.segment, prop.tokens.spread.end)
              : toDoc(prop.tokens.name.segment, prop.tokens.name.end);
          if (scanFrom !== undefined) {
            const brace = text.indexOf("${", scanFrom);
            if (brace !== -1 && brace < openEnd) {
              end = Math.min(
                skipExpression(text, brace + 1),
                template.contentEnd,
              );
            }
          }
        }
        if (end === undefined || end <= start) continue;
        if (offset >= start && offset < end) {
          result = { start, end };
          return;
        }
      }
    };
    visit(root);
    return result;
  } catch {
    return null;
  }
}

/**
 * True when `offset` sits within a tag name (e.g. between `<` and `>` of
 * `<di|v class="x">` or right after `<`), so whole-element commenting applies.
 */
export function isCursorInTagName(
  text: string,
  template: TemplateRange,
  offset: number,
): boolean {
  if (offset <= template.contentStart || offset >= template.contentEnd) {
    return false;
  }
  // Walk back over the identifier characters of the name.
  let i = offset;
  while (
    i > template.contentStart &&
    isIdentifierCharCode(text.charCodeAt(i - 1))
  ) {
    i--;
  }
  if (i < offset) {
    // Allow a closing-tag slash between `<` and the name.
    let j = i;
    if (text[j - 1] === "/") j--;
    if (text[j - 1] === "<") {
      return stateAtOffset(text, template, j - 1) === TemplateState.Text;
    }
    return false;
  }
  // No identifier chars before the cursor: right after `<` (or `</`).
  const state = stateAtOffset(text, template, offset);
  return state === TemplateState.TagStart;
}

export interface CommentRange {
  /** Offset of the first marker character. */
  start: number;
  /** Offset just past the end marker. */
  end: number;
  state: TemplateState;
}

/**
 * Collect all comment ranges in the template with a single state-machine
 * scan (mirrors stateAtOffset, but records comment spans instead of
 * returning the state at one offset).
 */
export function findCommentRanges(
  text: string,
  template: TemplateRange,
): CommentRange[] {
  const ranges: CommentRange[] = [];
  let state: TemplateState = TemplateState.Text;
  let returnToTagStart = false;
  let commentStart = -1;
  let commentState: TemplateState = TemplateState.Text;
  let i = template.contentStart;
  const end = template.contentEnd;

  const closeComment = (closeOffset: number) => {
    ranges.push({ start: commentStart, end: closeOffset, state: commentState });
    commentStart = -1;
  };

  while (i < end) {
    const c = text[i];

    switch (state) {
      case TemplateState.LineComment: {
        if (c === "\n") {
          closeComment(i);
          state = returnToTagStart ? TemplateState.TagStart : TemplateState.Tag;
          returnToTagStart = false;
        }
        i++;
        continue;
      }
      case TemplateState.BlockComment: {
        if (c === "*" && text[i + 1] === "/") {
          closeComment(i + 2);
          state = returnToTagStart ? TemplateState.TagStart : TemplateState.Tag;
          returnToTagStart = false;
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      case TemplateState.JsxComment: {
        if (c === "*" && text[i + 1] === "/" && text[i + 2] === "}") {
          closeComment(i + 3);
          state = TemplateState.Text;
          i += 3;
        } else {
          i++;
        }
        continue;
      }
      case TemplateState.HtmlComment: {
        if (c === "-" && text.startsWith("-->", i)) {
          closeComment(i + 3);
          state = TemplateState.Text;
          i += 3;
        } else {
          i++;
        }
        continue;
      }
      default:
        break;
    }

    if (c === "$" && text[i + 1] === "{") {
      i = skipExpression(text, i + 1);
      continue;
    }

    if (state === TemplateState.Text) {
      if (c === "<") {
        if (text.startsWith("<!--", i)) {
          commentStart = i;
          commentState = TemplateState.HtmlComment;
          state = TemplateState.HtmlComment;
          i += 4;
        } else {
          state = TemplateState.TagStart;
          i++;
        }
      } else if (c === "{" && text.startsWith("{/*", i)) {
        commentStart = i;
        commentState = TemplateState.JsxComment;
        state = TemplateState.JsxComment;
        i += 3;
      } else {
        i++;
      }
      continue;
    }

    // TagStart / Tag states
    if (isWhitespaceCode(text.charCodeAt(i))) {
      i++;
      continue;
    }
    if (c === "/") {
      if (text[i + 1] === "/") {
        returnToTagStart = state === TemplateState.TagStart;
        commentStart = i;
        commentState = TemplateState.LineComment;
        state = TemplateState.LineComment;
        i += 2;
        continue;
      }
      if (text[i + 1] === "*") {
        returnToTagStart = false;
        commentStart = i;
        commentState = TemplateState.BlockComment;
        state = TemplateState.BlockComment;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (c === ">") {
      state = TemplateState.Text;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      i = skipString(text, i);
      continue;
    }
    if (isIdentifierStartCode(text.charCodeAt(i))) {
      while (i < end && isIdentifierCharCode(text.charCodeAt(i))) i++;
      if (state === TemplateState.TagStart) state = TemplateState.Tag;
      continue;
    }
    i++;
  }

  // Unterminated comment at template end.
  if (commentStart !== -1) {
    closeComment(end);
  }
  return ranges;
}

interface LineInfo {
  lineStart: number;
  lineEnd: number; // exclusive, includes the trailing newline when present
  indentEnd: number;
  contentEnd: number; // exclusive, before trailing whitespace/newline
}

function analyzeLines(text: string, startOffset: number, endOffset: number): LineInfo[] {
  const infos: LineInfo[] = [];
  // A multi-line selection ending exactly at a line start should not include
  // that (untouched) trailing line, matching native toggle-comment behavior.
  const excludeLast =
    endOffset > startOffset && endOffset > 0 && text[endOffset - 1] === "\n";
  const effectiveEnd = excludeLast ? endOffset - 1 : endOffset;
  // Expand the first line back to its true line start.
  const firstLineStart =
    text.lastIndexOf("\n", startOffset - 1) + 1;
  let lineStart = firstLineStart;
  while (lineStart <= effectiveEnd) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? text.length : nl + 1;
    let contentEnd = nl === -1 ? text.length : nl;
    if (contentEnd > lineStart && text[contentEnd - 1] === "\r") contentEnd--;
    while (contentEnd > lineStart && isTemplateWhitespace(text[contentEnd - 1])) {
      contentEnd--;
    }
    let indentEnd = lineStart;
    while (
      indentEnd < contentEnd &&
      (text[indentEnd] === " " || text[indentEnd] === "\t")
    ) {
      indentEnd++;
    }
    infos.push({ lineStart, lineEnd, indentEnd, contentEnd });
    if (nl === -1 || lineEnd > effectiveEnd) break;
    lineStart = lineEnd;
  }
  return infos;
}

interface LinePlan {
  edits: ToggleCommentEdit[];
}

function planUncomment(
  text: string,
  indentEnd: number,
  contentEnd: number,
  startMarker: string,
  endMarker: string,
): LinePlan | null {
  const content = text.slice(indentEnd, contentEnd);

  // Continuation line of a multi-line comment (e.g. a lone `*/}` closing
  // line): strip the marker text entirely.
  if (endMarker && content === endMarker) {
    return {
      edits: [
        { offset: indentEnd, length: contentEnd - indentEnd, newText: "" },
      ],
    };
  }

  if (!content.startsWith(startMarker)) return null;

  let prefixLength = startMarker.length;
  if (text[indentEnd + prefixLength] === " ") prefixLength++;
  const rest = content.slice(prefixLength);

  // Comment with no content (e.g. `{/* */}`): remove the whole thing.
  if (endMarker && rest === endMarker) {
    return {
      edits: [
        { offset: indentEnd, length: contentEnd - indentEnd, newText: "" },
      ],
    };
  }

  const edits: ToggleCommentEdit[] = [
    { offset: indentEnd, length: prefixLength, newText: "" },
  ];

  if (endMarker) {
    const suffixStart = contentEnd - endMarker.length;
    if (
      suffixStart > indentEnd + prefixLength &&
      text.startsWith(endMarker, suffixStart)
    ) {
      let removeStart = suffixStart;
      if (text[removeStart - 1] === " ") removeStart--;
      edits.push({
        offset: removeStart,
        length: contentEnd - removeStart,
        newText: "",
      });
    }
  }
  return { edits };
}

/**
 * Insert a `//` line comment at `insertAt`. A `//` comment ends at the next
 * newline; if none occurs before the closing backtick, add one so the comment
 * cannot swallow it.
 */
function planLineComment(
  text: string,
  template: TemplateRange,
  insertAt: number,
  marker: string,
): LinePlan {
  const edits: ToggleCommentEdit[] = [
    { offset: insertAt, length: 0, newText: marker },
  ];
  const newline = text.indexOf("\n", insertAt);
  if (newline === -1 || newline > template.contentEnd) {
    edits.push({ offset: template.contentEnd, length: 0, newText: "\n" });
  }
  return { edits };
}

function planJsxComment(indentEnd: number, contentEnd: number): LinePlan {
  return {
    edits: [
      { offset: indentEnd, length: 0, newText: "{/* " },
      { offset: contentEnd, length: 0, newText: " */}" },
    ],
  };
}

/**
 * Given the offset of a `<` that opens a tag, return the offset just past the
 * tag name — the earliest point where a `//` comment is valid inside the tag.
 */
function tagInsertionPoint(text: string, lt: number, limit: number): number | null {
  let i = lt + 1;
  if (text[i] === "/") i++;
  const nameStart = i;
  while (i < limit && isIdentifierCharCode(text.charCodeAt(i))) i++;
  return i === nameStart ? null : i;
}

/**
 * Compute the edits needed to toggle comments for the selection
 * [startOffset, endOffset) inside a tagged template.
 * Returns null when the cursor is not inside a tagged template or when none of
 * the selected lines can be handled (e.g. only `${}` expression lines), so the
 * caller can fall back to the editor's default comment command.
 */
export function computeToggleComment(
  text: string,
  tags: string[],
  startOffset: number,
  endOffset: number,
): ToggleCommentEdit[] | null {
  const containing = findTaggedTemplateRanges(text, tags)
    .filter(
      (r) => startOffset >= r.contentStart && startOffset <= r.contentEnd,
    )
    .sort(
      (a, b) =>
        a.contentEnd - a.contentStart - (b.contentEnd - b.contentStart),
    );
  const template = containing[0];
  if (!template) return null;

  const clampedEnd = Math.max(
    Math.min(endOffset, template.contentEnd),
    startOffset,
  );

  // --- Non-empty selection: hierarchical block/unwrap toggle; falls through
  // to per-line toggling when the span can't carry a block comment. ---
  if (clampedEnd > startOffset) {
    const block = computeSelectionToggle(
      text,
      template,
      startOffset,
      clampedEnd,
    );
    if (block) return block;
  }

  // --- Empty cursor inside a tag name: comment the whole element. ---
  if (startOffset === endOffset) {
    const element = computeElementToggle(text, template, startOffset);
    if (element) return element;
    // Cursor inside an attribute: comment the whole attribute.
    const attribute = computeAttributeToggle(text, template, startOffset);
    if (attribute) return attribute;
    // Cursor in a line's indentation before an opening tag (e.g. before
    // `<h1` on its own line): comment the whole element. Also unwraps when
    // the line starts with a comment instead.
    const lineStart = computeLineStartToggle(text, template, startOffset);
    if (lineStart) return lineStart;
    // Cursor inside a multi-line comment (e.g. a wrapped element) or a
    // mid-line comment (e.g. a commented attribute): toggle the whole
    // comment so both markers are handled together.
    const comment = computeEnclosingCommentToggle(
      text,
      template,
      startOffset,
    );
    if (comment) return comment;
  }

  const lines = analyzeLines(text, startOffset, clampedEnd);

  interface Candidate {
    plan: LinePlan;
    action: "comment" | "uncomment";
  }
  const candidates: Candidate[] = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    // Clamp the commentable region of this line to the template content.
    const indentEnd = Math.max(line.indentEnd, template.contentStart);
    const contentEnd = Math.min(line.contentEnd, template.contentEnd);
    if (indentEnd >= template.contentEnd) continue;
    if (indentEnd >= contentEnd) continue; // blank line
    const content = text.slice(indentEnd, contentEnd);

    // Detect a comment marker at the start of the line and probe just past it
    // so the tokenizer state reflects "inside a comment".
    let probe = indentEnd;
    let marker: {
      start: string;
      end: string;
      state: TemplateState;
    } | null = null;
    if (content.startsWith("{/*")) {
      marker = { start: "{/*", end: "*/}", state: TemplateState.JsxComment };
      probe = indentEnd + 3;
    } else if (content.startsWith("<!--")) {
      marker = { start: "<!--", end: "-->", state: TemplateState.HtmlComment };
      probe = indentEnd + 4;
    } else if (content.startsWith("//")) {
      marker = { start: "//", end: "", state: TemplateState.LineComment };
      probe = indentEnd + 2;
    } else if (content.startsWith("/*")) {
      marker = { start: "/*", end: "*/", state: TemplateState.BlockComment };
      probe = indentEnd + 2;
    }

    // The first line of the selection follows the cursor context; other lines
    // use the state at the start of their commentable region.
    if (!marker && index === 0) {
      probe = Math.max(startOffset, template.contentStart);
    }
    probe = Math.min(probe, template.contentEnd);
    const state = stateAtOffset(text, template, probe);

    let candidate: Candidate | null = null;

    if (marker && state === marker.state) {
      const plan = planUncomment(
        text,
        indentEnd,
        contentEnd,
        marker.start,
        marker.end,
      );
      if (plan) candidate = { plan, action: "uncomment" };
    }

    if (!candidate) {
      if (
        state === TemplateState.BlockComment ||
        state === TemplateState.JsxComment ||
        state === TemplateState.HtmlComment
      ) {
        // Inside a multi-line comment that started on an earlier line: if the
        // comment closes on this line, strip the end marker.
        const endMarker =
          state === TemplateState.JsxComment
            ? "*/}"
            : state === TemplateState.BlockComment
              ? "*/"
              : "-->";
        const idx = content.indexOf(endMarker);
        if (idx !== -1) {
          let removeStart = indentEnd + idx;
          if (text[removeStart - 1] === " ") removeStart--;
          const removeEnd = indentEnd + idx + endMarker.length;
          candidate = {
            plan: {
              edits: [
                { offset: removeStart, length: removeEnd - removeStart, newText: "" },
              ],
            },
            action: "uncomment",
          };
        } else {
          continue; // middle line of a multi-line comment
        }
      } else if (state === TemplateState.LineComment) {
        continue;
      }
      if (state === TemplateState.TagStart || state === TemplateState.Tag) {
        let insertAt = indentEnd;
        let prefix = "// ";
        if (stateAtOffset(text, template, indentEnd) === TemplateState.Text) {
          // The tag opens mid-line (e.g. `<div class="x">`): `//` is only a
          // comment inside the tag, so insert after the tag name.
          const lt = text.indexOf("<", indentEnd);
          if (lt !== -1 && lt < contentEnd && !text.startsWith("<!--", lt)) {
            const after = tagInsertionPoint(text, lt, contentEnd);
            if (after !== null) {
              let p = after;
              while (p < contentEnd && isWhitespaceCode(text.charCodeAt(p))) p++;
              if (p > after) {
                insertAt = p;
              } else {
                insertAt = after;
                prefix = " // ";
              }
            }
          }
        }
        candidate = {
          plan: planLineComment(text, template, insertAt, prefix),
          action: "comment",
        };
      } else if (state === TemplateState.Text) {
        candidate = {
          plan: planJsxComment(indentEnd, contentEnd),
          action: "comment",
        };
      }
    }

    if (candidate) candidates.push(candidate);
  }

  if (candidates.length === 0) return null;

  // Uncomment when every candidate line is already commented; otherwise
  // comment the lines that aren't commented yet (mixed selections comment).
  const allCommented = candidates.every((c) => c.action === "uncomment");
  const edits: ToggleCommentEdit[] = [];
  for (const candidate of candidates) {
    if (allCommented || candidate.action === "comment") {
      edits.push(...candidate.plan.edits);
    }
  }
  return edits;
}

/** Markers for each comment state: [start marker, end marker]. */
function commentMarkers(state: TemplateState): [string, string] {
  switch (state) {
    case TemplateState.JsxComment:
      return ["{/*", "*/}"];
    case TemplateState.BlockComment:
      return ["/*", "*/"];
    case TemplateState.HtmlComment:
      return ["<!--", "-->"];
    default:
      return ["//", ""];
  }
}

/**
 * Remove a comment range's markers (and the single space after the start
 * marker / before the end marker when present).
 */
function unwrapCommentRange(
  text: string,
  range: CommentRange,
): ToggleCommentEdit[] {
  const [startMarker, endMarker] = commentMarkers(range.state);
  const edits: ToggleCommentEdit[] = [];
  let prefixLength = startMarker.length;
  if (text[range.start + prefixLength] === " ") prefixLength++;
  edits.push({ offset: range.start, length: prefixLength, newText: "" });
  if (endMarker) {
    let suffixStart = range.end - endMarker.length;
    let suffixLength = endMarker.length;
    if (
      suffixStart > range.start + prefixLength &&
      text[suffixStart - 1] === " "
    ) {
      suffixStart--;
      suffixLength++;
    }
    edits.push({ offset: suffixStart, length: suffixLength, newText: "" });
  }
  return edits;
}

/**
 * Wrap a span in the block comment appropriate for its start context. Returns
 * null when the span cannot carry a safe block comment (starts inside a tag
 * but crosses out of it, starts in an expression, or already contains a
 * closing sequence that would terminate the new comment early).
 */
function planSpanWrap(
  text: string,
  template: TemplateRange,
  selStart: number,
  selEnd: number,
): ToggleCommentEdit[] | null {
  const stateStart = stateAtOffset(text, template, selStart);
  const stateEnd = stateAtOffset(
    text,
    template,
    Math.max(selStart, selEnd - 1),
  );
  const selected = text.slice(selStart, selEnd);

  if (stateStart === TemplateState.Text) {
    // A JSX comment starting in text consumes everything up to the first
    // `*/}`, so the span must not contain one (including at its start).
    if (selected.includes("*/}") || selected.startsWith("*/")) {
      return null;
    }
    return [
      { offset: selStart, length: 0, newText: "{/* " },
      { offset: selEnd, length: 0, newText: " */}" },
    ];
  }

  const tagStart =
    stateStart === TemplateState.Tag || stateStart === TemplateState.TagStart;
  const tagEnd =
    stateEnd === TemplateState.Tag || stateEnd === TemplateState.TagStart;
  if (tagStart && tagEnd) {
    // A tag block comment must stay inside the tag and must not collide with
    // existing comment syntax.
    if (
      selected.includes("/*") ||
      selected.includes("*/") ||
      selected.includes("//")
    ) {
      return null;
    }
    return [
      { offset: selStart, length: 0, newText: "/* " },
      { offset: selEnd, length: 0, newText: " */" },
    ];
  }

  return null;
}

/**
 * Selection toggle, applied as a strict hierarchy:
 *  1. The trimmed selection is exactly one comment span → unwrap it.
 *  2. The selection lies entirely inside one comment → toggle that whole
 *     comment (so partial selections in a multi-line comment still remove
 *     both markers).
 *  3. The selection overlaps one or more tag names → block comment the whole
 *     element(s), outermost only.
 *  4. Otherwise → wrap the whole trimmed span in one block comment when the
 *     span can safely carry one (starts in text, or lies entirely inside a
 *     tag).
 *  5. Otherwise → null, and the caller falls back to per-line toggling.
 */
function computeSelectionToggle(
  text: string,
  template: TemplateRange,
  startOffset: number,
  endOffset: number,
): ToggleCommentEdit[] | null {
  let selStart = startOffset;
  let selEnd = endOffset;
  while (selStart < selEnd && isTemplateWhitespace(text[selStart])) selStart++;
  while (selEnd > selStart && isTemplateWhitespace(text[selEnd - 1])) selEnd--;
  if (selStart >= selEnd) return null;

  const ranges = findCommentRanges(text, template);
  const exact = ranges.find((r) => r.start === selStart && r.end === selEnd);
  if (exact) {
    return unwrapCommentRange(text, exact);
  }
  const containing = ranges.find(
    (r) => selStart >= r.start && selEnd <= r.end,
  );
  if (containing) {
    return unwrapCommentRange(text, containing);
  }

  // Selection overlaps a tag name → comment the whole element(s). Keep only
  // outermost elements (an inner one is covered by its ancestor's wrap).
  const infos = collectElementInfos(text, template);
  const overlapped = infos.filter(
    (info) =>
      info.nameStart !== -1 &&
      info.nameEnd > selStart &&
      info.nameStart < selEnd,
  );
  if (overlapped.length > 0) {
    const outermost = overlapped.filter(
      (info) =>
        !overlapped.some(
          (other) =>
            other !== info &&
            other.start <= info.start &&
            other.end >= info.end,
        ),
    );
    // A wrap is a JSX comment: it must not contain a closing sequence.
    const safe = outermost.every(
      (info) => !text.slice(info.start, info.end).includes("*/}"),
    );
    if (safe) {
      const edits: ToggleCommentEdit[] = [];
      for (const info of outermost) {
        edits.push({ offset: info.start, length: 0, newText: "{/* " });
        edits.push({ offset: info.end, length: 0, newText: " */}" });
      }
      return edits;
    }
  }

  return planSpanWrap(text, template, selStart, selEnd);
}

/**
 * Whole-element toggle for a cursor inside a tag name: wraps the innermost
 * containing element in a JSX comment, or unwraps it when it is already
 * wrapped. Returns null when the cursor is not in a tag name or no element
 * can be found.
 */
function computeElementToggle(
  text: string,
  template: TemplateRange,
  offset: number,
): ToggleCommentEdit[] | null {
  if (!isCursorInTagName(text, template, offset)) return null;

  const element = findEnclosingElementRange(text, template, offset);
  if (!element || element.end <= element.start) return null;

  // Already wrapped? Strip the surrounding markers.
  const hasPrefix4 = text.startsWith("{/* ", element.start - 4);
  const hasPrefix3 = !hasPrefix4 && text.startsWith("{/*", element.start - 3);
  const hasSuffix4 = text.startsWith(" */}", element.end);
  const hasSuffix3 = !hasSuffix4 && text.startsWith("*/}", element.end);
  if ((hasPrefix4 || hasPrefix3) && (hasSuffix4 || hasSuffix3)) {
    const prefixStart = element.start - (hasPrefix4 ? 4 : 3);
    const suffixLen = hasSuffix4 ? 4 : 3;
    return [
      { offset: prefixStart, length: hasPrefix4 ? 4 : 3, newText: "" },
      { offset: element.end, length: suffixLen, newText: "" },
    ];
  }

  return [
    { offset: element.start, length: 0, newText: "{/* " },
    { offset: element.end, length: 0, newText: " */}" },
  ];
}

/**
 * Toggle for a cursor sitting in a line's leading whitespace:
 *  - Line starts with an opening tag (`<h1`, not `</h1` or `<!--`): wrap the
 *    whole element in a JSX comment (same as a cursor in the tag name).
 *  - Line starts with a comment (`{/*`, `<!--`): unwrap that whole comment.
 * Returns null in every other case.
 */
function computeLineStartToggle(
  text: string,
  template: TemplateRange,
  offset: number,
): ToggleCommentEdit[] | null {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  if (offset < lineStart) return null;
  // The cursor must be inside the line's indentation.
  for (let i = lineStart; i < offset; i++) {
    if (!isTemplateWhitespace(text[i])) return null;
  }
  let contentStart = offset;
  while (
    contentStart < template.contentEnd &&
    isTemplateWhitespace(text[contentStart])
  ) {
    contentStart++;
  }
  if (contentStart >= template.contentEnd) return null;

  // Opening tag: `<` followed by a name character.
  if (
    text[contentStart] === "<" &&
    !text.startsWith("<!--", contentStart) &&
    isIdentifierStartCode(text.charCodeAt(contentStart + 1))
  ) {
    let outerStart = -1;
    let outerEnd = -1;
    for (const info of collectElementInfos(text, template)) {
      if (info.start !== contentStart) continue;
      if (outerStart === -1 || info.end > outerEnd) {
        outerStart = info.start;
        outerEnd = info.end;
      }
    }
    if (outerStart !== -1 && !text.slice(outerStart, outerEnd).includes("*/}")) {
      return [
        { offset: outerStart, length: 0, newText: "{/* " },
        { offset: outerEnd, length: 0, newText: " */}" },
      ];
    }
    return null;
  }

  // Line starts with a comment: unwrap the whole comment span.
  if (text.startsWith("{/*", contentStart) || text.startsWith("<!--", contentStart)) {
    const range = findCommentRanges(text, template).find(
      (r) => r.start === contentStart,
    );
    if (range) return unwrapCommentRange(text, range);
  }

  return null;
}

/**
 * Whole-attribute toggle for a cursor inside an attribute (name, equals sign,
 * value, or spread): a line comment when the attribute fits on one line, a
 * block comment wrap when it spans multiple lines. Returns null when the
 * cursor is not inside an attribute or sits inside a dollar-brace expression
 * (JS code keeps native comment semantics).
 */
function computeAttributeToggle(
  text: string,
  template: TemplateRange,
  offset: number,
): ToggleCommentEdit[] | null {
  if (stateAtOffset(text, template, offset) === TemplateState.Expression) {
    return null;
  }
  const prop = findPropRangeAtOffset(text, template, offset);
  if (!prop || prop.end <= prop.start) return null;

  const spansOneLine = !text
    .slice(prop.start, prop.end)
    .includes("\n");
  if (spansOneLine) {
    return [{ offset: prop.start, length: 0, newText: "// " }];
  }
  return [
    { offset: prop.start, length: 0, newText: "/* " },
    { offset: prop.end, length: 0, newText: " */" },
  ];
}

/**
 * Toggle the whole enclosing comment when the cursor sits inside a comment
 * that spans multiple lines (e.g. a wrapped element or block comment). This
 * removes both markers together, wherever their lines are. Returns null for
 * single-line comments (the per-line path handles those) and when the cursor
 * is not inside a comment.
 */
function computeEnclosingCommentToggle(
  text: string,
  template: TemplateRange,
  offset: number,
): ToggleCommentEdit[] | null {
  const ranges = findCommentRanges(text, template);
  const range = ranges.find(
    (r) => offset >= r.start && offset <= r.end,
  );
  if (!range) return null;

  if (range.state === TemplateState.LineComment) {
    // A line comment starting at the line's indent is the per-line path's
    // job. A mid-line comment (e.g. a commented attribute) is toggled whole:
    // strip its `//` prefix.
    const lineStart = text.lastIndexOf("\n", range.start - 1) + 1;
    for (let i = lineStart; i < range.start; i++) {
      if (!isTemplateWhitespace(text[i])) {
        return unwrapCommentRange(text, range);
      }
    }
    return null;
  }

  // Multi-line comments toggle whole; single-line ones stay per-line.
  const newline = text.indexOf("\n", range.start);
  if (newline === -1 || newline >= range.end) return null;

  return unwrapCommentRange(text, range);
}
