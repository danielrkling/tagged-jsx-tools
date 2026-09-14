import { describe, it, expect } from "vitest";
import {
  computeToggleComment,
  findTaggedTemplateRanges,
  stateAtOffset,
  TemplateState,
} from "../src/toggle-comment";

function applyEdits(
  text: string,
  edits: { offset: number; length: number; newText: string }[],
): string {
  const sorted = [...edits].sort((a, b) => a.offset - b.offset);
  let result = "";
  let cursor = 0;
  for (const edit of sorted) {
    result += text.slice(cursor, edit.offset);
    result += edit.newText;
    cursor = edit.offset + edit.length;
  }
  result += text.slice(cursor);
  return result;
}

function toggle(
  text: string,
  startOffset: number,
  endOffset = startOffset,
): string | null {
  const edits = computeToggleComment(text, ["html", "jsx"], startOffset, endOffset);
  if (!edits) return null;
  return applyEdits(text, edits);
}

function offsetOf(text: string, needle: string): number {
  const index = text.indexOf(needle);
  if (index === -1) throw new Error(`not found: ${needle}`);
  return index;
}

/** Offset of the start of the line containing `needle`. */
function lineStartOf(text: string, needle: string): number {
  return text.lastIndexOf("\n", offsetOf(text, needle) - 1) + 1;
}

describe("findTaggedTemplateRanges", () => {
  it("finds template content ranges", () => {
    const text = "const a = html`<div>x</div>`;\nconst b = jsx`<span/>`;";
    const ranges = findTaggedTemplateRanges(text, ["html", "jsx"]);
    expect(ranges).toHaveLength(2);
    expect(text[ranges[0].openStart]).toBe("`");
    expect(text.slice(ranges[0].contentStart, ranges[0].contentEnd)).toBe(
      "<div>x</div>",
    );
    expect(text.slice(ranges[1].contentStart, ranges[1].contentEnd)).toBe(
      "<span/>",
    );
  });

  it("ignores lookalike identifiers and expression interpolation", () => {
    const text = "const nothtml = 1; html`<b>a${`x`}b</b>`;";
    const ranges = findTaggedTemplateRanges(text, ["html"]);
    expect(ranges).toHaveLength(1);
    expect(text.slice(ranges[0].contentStart, ranges[0].contentEnd)).toBe(
      "<b>a${`x`}b</b>",
    );
  });
});

describe("stateAtOffset", () => {
  it("detects text, tag and expression contexts", () => {
    const text = "html`<div class=${x}>hi</div>`";
    const template = findTaggedTemplateRanges(text, ["html"])[0];
    expect(stateAtOffset(text, template, offsetOf(text, "class"))).toBe(
      TemplateState.Tag,
    );
    expect(stateAtOffset(text, template, offsetOf(text, "hi"))).toBe(
      TemplateState.Text,
    );
    expect(stateAtOffset(text, template, offsetOf(text, "x"))).toBe(
      TemplateState.Expression,
    );
  });
});

describe("computeToggleComment", () => {
  it("comments a text line with a JSX comment", () => {
    const text = "html`\n  <div>\n    hello\n  </div>\n`;";
    const result = toggle(text, offsetOf(text, "hello"));
    expect(result).toBe("html`\n  <div>\n    {/* hello */}\n  </div>\n`;");
  });

  it("uncomments a JSX comment line", () => {
    const text = "html`\n  <div>\n    {/* hello */}\n  </div>\n`;";
    const result = toggle(text, offsetOf(text, "{/*"));
    expect(result).toBe("html`\n  <div>\n    hello\n  </div>\n`;");
  });

  it("comments a tag attribute line with a line comment", () => {
    const text = 'html`\n  <div\n    class="foo"\n  >\n  </div>\n`;';
    const result = toggle(text, offsetOf(text, "class"));
    expect(result).toBe('html`\n  <div\n    // class="foo"\n  >\n  </div>\n`;');
  });

  it("uncomments a tag line comment", () => {
    const text = 'html`\n  <div\n    // class="foo"\n  >\n  </div>\n`;';
    const result = toggle(text, offsetOf(text, "//"));
    expect(result).toBe('html`\n  <div\n    class="foo"\n  >\n  </div>\n`;');
  });

  it("comments multiple selected lines with one block comment", () => {
    const text = "html`\n  <div>\n    a\n    b\n  </div>\n`;";
    const start = offsetOf(text, "a");
    const end = lineStartOf(text, "</div>");
    const result = toggle(text, start, end);
    expect(result).toBe(
      "html`\n  <div>\n    {/* a\n    b */}\n  </div>\n`;",
    );
  });

  it("uncomments multiple selected comment lines per-line", () => {
    const text = "html`\n  <div>\n    {/* a */}\n    {/* b */}\n  </div>\n`;";
    const start = offsetOf(text, "{/* a */}");
    const end = lineStartOf(text, "</div>");
    const result = toggle(text, start, end);
    expect(result).toBe("html`\n  <div>\n    a\n    b\n  </div>\n`;");
  });

  it("mixes comment styles across text and tag lines", () => {
    const text = 'html`\n  <div\n    class="foo"\n  >hello</div>\n`;';
    const start = offsetOf(text, "class");
    const end = offsetOf(text, "</div>");
    const result = toggle(text, start, end);
    expect(result).toBe(
      'html`\n  <div\n    // class="foo"\n  // >hello</div>\n`;',
    );
  });

  it("returns null outside a tagged template", () => {
    const text = "const x = 1; // plain";
    expect(toggle(text, offsetOf(text, "x"))).toBeNull();
  });

  it("returns null inside an interpolation expression", () => {
    const text = "html`<div class=${someValue}/>`;";
    const start = offsetOf(text, "someValue");
    expect(toggle(text, start)).toBeNull();
  });

  it("terminates a line comment before the closing backtick", () => {
    const text = 'html`\n  <div class="foo">`;';
    const result = toggle(text, offsetOf(text, "class"));
    expect(result).toBe('html`\n  <div // class="foo">\n`;');
  });

  it("wraps a multi-line selection including blank lines in one block comment", () => {
    const text = "html`\n  <div>\n    a\n\n    b\n  </div>\n`;";
    const start = offsetOf(text, "a");
    const end = offsetOf(text, "b") + 1;
    const result = toggle(text, start, end);
    expect(result).toBe(
      "html`\n  <div>\n    {/* a\n\n    b */}\n  </div>\n`;",
    );
  });

  it("does not comment lines past the template end", () => {
    const text = "html`<div>x</div>`;\nconst y = 2;";
    const start = offsetOf(text, "<div");
    const end = offsetOf(text, "const y");
    const result = toggle(text, start, end);
    expect(result).toBe("html`{/* <div>x</div> */}`;\nconst y = 2;");
  });
});

describe("element commenting (cursor in tag name)", () => {
  it("wraps the whole element when the cursor is in the opening tag name", () => {
    const text = "html`\n  <div>\n    hello\n  </div>\n`;";
    const result = toggle(text, offsetOf(text, "<div") + 1);
    expect(result).toBe("html`\n  {/* <div>\n    hello\n  </div> */}\n`;");
  });

  it("wraps the whole element when the cursor is in the closing tag name", () => {
    const text = "html`\n  <div>\n    hello\n  </div>\n`;";
    const result = toggle(text, offsetOf(text, "</div>") + 2);
    expect(result).toBe("html`\n  {/* <div>\n    hello\n  </div> */}\n`;");
  });

  it("wraps a self-closing element", () => {
    const text = "html`\n  <img/>\n`;";
    const result = toggle(text, offsetOf(text, "img"));
    expect(result).toBe("html`\n  {/* <img/> */}\n`;");
  });

  it("wraps only the innermost element for nested tags", () => {
    const text = "html`\n  <section>\n    <div>x</div>\n  </section>\n`;";
    const result = toggle(text, offsetOf(text, "<div") + 1);
    expect(result).toBe(
      "html`\n  <section>\n    {/* <div>x</div> */}\n  </section>\n`;",
    );
  });

  it("unwraps an already element-commented template", () => {
    const text = "html`\n  {/* <div>x</div> */}\n`;";
    const result = toggle(text, offsetOf(text, "<div") + 1);
    expect(result).toBe("html`\n  <div>x</div>\n`;");
  });

  it("wraps elements that contain interpolations", () => {
    const text = "html`<div>${x}</div>`;";
    const result = toggle(text, offsetOf(text, "<div") + 1);
    expect(result).toBe("html`{/* <div>${x}</div> */}`;");
  });

  it("unwraps the whole multi-line element comment from any cursor position", () => {
    const text = "html`\n  {/* <div>\n    hello\n  </div> */}\n`;";
    // Cursor in the closing tag name.
    const result = toggle(text, offsetOf(text, "</div>") + 2);
    expect(result).toBe("html`\n  <div>\n    hello\n  </div>\n`;");
    // Cursor on the middle text line.
    const result2 = toggle(text, offsetOf(text, "hello"));
    expect(result2).toBe("html`\n  <div>\n    hello\n  </div>\n`;");
    // Cursor on the opening marker itself.
    const result3 = toggle(text, offsetOf(text, "{/*") + 1);
    expect(result3).toBe("html`\n  <div>\n    hello\n  </div>\n`;");
  });

  it("unwraps a whole multi-line block comment from the middle line", () => {
    const text = 'html`\n  <div\n    /* class="foo"\n       id="bar" */\n  />\n`;';
    const result = toggle(text, offsetOf(text, "id="));
    expect(result).toBe('html`\n  <div\n    class="foo"\n       id="bar"\n  />\n`;');
  });

  it("leaves single-line comments on the per-line path", () => {
    const text = "html`\n  <div>\n    {/* hello */}\n  </div>\n`;";
    const result = toggle(text, offsetOf(text, "hello"));
    expect(result).toBe("html`\n  <div>\n    hello\n  </div>\n`;");
  });

  it("does not treat attribute values as tag names", () => {
    const text = 'html`\n  <div class="foo">x</div>\n`;';
    const result = toggle(text, offsetOf(text, "foo"));
    // Cursor is in an attribute value: the whole attribute is commented.
    expect(result).toBe('html`\n  <div // class="foo">x</div>\n`;');
  });
});

describe("attribute commenting (cursor in attribute)", () => {
  it("comments a single-line attribute with a line comment", () => {
    const text = 'html`\n  <div\n    class="foo"\n  />\n`;';
    const result = toggle(text, offsetOf(text, "class"));
    expect(result).toBe('html`\n  <div\n    // class="foo"\n  />\n`;');
  });

  it("comments a single-line attribute starting from its name", () => {
    const text = 'html`<div id="x" class="foo"/>`;';
    const result = toggle(text, offsetOf(text, "class"));
    expect(result).toBe('html`<div id="x" // class="foo"/>`;');
  });

  it("uncomments a mid-line commented attribute", () => {
    const text = 'html`<div id="x" // class="foo"/>`;';
    const result = toggle(text, offsetOf(text, "class"));
    expect(result).toBe('html`<div id="x" class="foo"/>`;');
  });

  it("block comments a multi-line attribute", () => {
    const text = "html`\n  <div\n    class=${\n      { a: 1 }\n    }\n  />\n`;";
    const result = toggle(text, offsetOf(text, "class"));
    expect(result).toBe(
      "html`\n  <div\n    /* class=${\n      { a: 1 }\n    } */\n  />\n`;",
    );
  });

  it("unwraps a multi-line attribute comment from inside it", () => {
    const text = "html`\n  <div\n    /* class=${\n      { a: 1 }\n    } */\n  />\n`;";
    const result = toggle(text, offsetOf(text, "a: 1"));
    expect(result).toBe(
      "html`\n  <div\n    class=${\n      { a: 1 }\n    }\n  />\n`;",
    );
  });

  it("does not comment when the cursor is inside the attribute expression", () => {
    const text = "html`<div class=${someValue}/>`;";
    const result = toggle(text, offsetOf(text, "someValue"));
    expect(result).toBeNull();
  });

  it("comments boolean attributes", () => {
    const text = "html`<div disabled/>`;";
    const result = toggle(text, offsetOf(text, "disabled"));
    expect(result).toBe("html`<div // disabled/>`;");
  });
});

describe("line-start whitespace commenting", () => {
  it("comments the whole element when the cursor is in the indent before a tag-only line", () => {
    const text =
      "html`\n  <h1\n    style=${() => ({\n      color: theme.color\n    })}>\n    ${() => theme.title}\n  </h1>\n`;";
    const result = toggle(text, offsetOf(text, "\n  <h1") + 2);
    expect(result).toBe(
      "html`\n  {/* <h1\n    style=${() => ({\n      color: theme.color\n    })}>\n    ${() => theme.title}\n  </h1> */}\n`;",
    );
  });

  it("comments a self-closing element from its line indent", () => {
    const text = "html`\n  <img/>\n`;";
    const result = toggle(text, offsetOf(text, "\n  <img") + 2);
    expect(result).toBe("html`\n  {/* <img/> */}\n`;");
  });

  it("unwraps when the indent precedes a commented element", () => {
    const text = "html`\n  {/* <h1>\n    title\n  </h1> */}\n`;";
    const result = toggle(text, offsetOf(text, "\n  {/*") + 2);
    expect(result).toBe("html`\n  <h1>\n    title\n  </h1>\n`;");
  });

  it("ignores the cursor in indentation of non-tag lines", () => {
    const text = "html`\n  hello\n  <div>x</div>\n`;";
    // Cursor in indent of the "hello" text line: per-line JSX comment.
    const result = toggle(text, offsetOf(text, "\n  hello") + 2);
    expect(result).toBe("html`\n  {/* hello */}\n  <div>x</div>\n`;");
  });

  it("ignores indentation before a closing tag on its own line", () => {
    const text = "html`\n  <div>\n    x\n  </div>\n`;";
    const closeLine = offsetOf(text, "\n  </div>") + 2;
    const result = toggle(text, closeLine);
    // Indent before `</div>`: not an opening tag, falls to the per-line path.
    expect(result).toBe("html`\n  <div>\n    x\n  {/* </div> */}\n`;");
  });
});

describe("selection block commenting", () => {
  it("wraps a text selection in a JSX block comment", () => {
    const text = "html`\n  <div>\n    hello world\n  </div>\n`;";
    const start = offsetOf(text, "hello");
    const end = offsetOf(text, "world") + "world".length;
    const result = toggle(text, start, end);
    expect(result).toBe("html`\n  <div>\n    {/* hello world */}\n  </div>\n`;");
  });

  it("unwraps a selected JSX block comment", () => {
    const text = "html`\n  <div>\n    {/* hello */}\n  </div>\n`;";
    const start = offsetOf(text, "{/*");
    const end = offsetOf(text, "*/}") + 3;
    const result = toggle(text, start, end);
    expect(result).toBe("html`\n  <div>\n    hello\n  </div>\n`;");
  });

  it("wraps a tag selection in a block comment", () => {
    const text = 'html`\n  <div\n    class="foo"\n  />\n`;';
    const start = offsetOf(text, "class");
    const end = offsetOf(text, '"foo"') + '"foo"'.length;
    const result = toggle(text, start, end);
    expect(result).toBe('html`\n  <div\n    /* class="foo" */\n  />\n`;');
  });

  it("unwraps a selected tag block comment", () => {
    const text = 'html`\n  <div\n    /* class="foo" */\n  />\n`;';
    const start = offsetOf(text, "/*");
    const end = offsetOf(text, "*/") + 2;
    const result = toggle(text, start, end);
    expect(result).toBe('html`\n  <div\n    class="foo"\n  />\n`;');
  });

  it("falls back to per-line toggling when a selection crosses contexts", () => {
    const text = 'html`\n  <div class="x">hello</div>\n`;';
    const start = offsetOf(text, "class");
    const end = offsetOf(text, "hello") + "hello".length;
    const result = toggle(text, start, end);
    // Not a block comment: per-line behavior (line comment after tag name).
    expect(result).toBe('html`\n  <div // class="x">hello</div>\n`;');
  });

  it("wraps a whole element selected from its opening bracket", () => {
    const text = "html`\n  <div>\n    hello\n  </div>\n`;";
    const start = offsetOf(text, "<div");
    const end = offsetOf(text, "</div>") + 6;
    const result = toggle(text, start, end);
    expect(result).toBe("html`\n  {/* <div>\n    hello\n  </div> */}\n`;");
  });

  it("wraps only the element when the selection spans element plus text", () => {
    const text = "html`\n  <div>a</div> tail\n`;";
    const start = offsetOf(text, "<div");
    const end = offsetOf(text, "tail") + 4;
    const result = toggle(text, start, end);
    expect(result).toBe("html`\n  {/* <div>a</div> */} tail\n`;");
  });

  it("wraps the whole element when the selection overlaps the tag name", () => {
    const text = "html`\n  <div>a</div>\n`;";
    // Selection covering just "iv" inside the tag name.
    const start = offsetOf(text, "<div") + 2;
    const end = offsetOf(text, "<div") + 4;
    const result = toggle(text, start, end);
    expect(result).toBe("html`\n  {/* <div>a</div> */}\n`;");
  });

  it("wraps only the outermost element when nested tag names overlap", () => {
    const text = "html`\n  <section><div>x</div></section>\n`;";
    // Selection spans both tag names: <section><div
    const start = offsetOf(text, "<section") + 2;
    const end = offsetOf(text, "<div") + 2;
    const result = toggle(text, start, end);
    expect(result).toBe("html`\n  {/* <section><div>x</div></section> */}\n`;");
  });

  it("unwraps the whole comment when the selection sits inside one", () => {
    const text = "html`\n  {/* <div>\n    hello\n  </div> */}\n`;";
    // Selection is just "hello" inside the multi-line comment.
    const start = offsetOf(text, "hello");
    const end = start + "hello".length;
    const result = toggle(text, start, end);
    expect(result).toBe("html`\n  <div>\n    hello\n  </div>\n`;");
  });

  it("unwraps a multi-line element comment selected exactly", () => {
    const text = "html`\n  {/* <div>\n    hello\n  </div> */}\n`;";
    const start = offsetOf(text, "{/*");
    const end = offsetOf(text, "*/}") + 3;
    const result = toggle(text, start, end);
    expect(result).toBe("html`\n  <div>\n    hello\n  </div>\n`;");
  });

  it("unwraps an exactly selected line comment", () => {
    const text = 'html`\n  <div\n    // class="foo"\n  />\n`;';
    const start = offsetOf(text, "//");
    const end = offsetOf(text, '"foo"') + '"foo"'.length;
    const result = toggle(text, start, end);
    expect(result).toBe('html`\n  <div\n    class="foo"\n  />\n`;');
  });

  it("falls back to per-line when a text span would close the comment early", () => {
    const text = "html`\n  a */} b\n`;";
    const start = offsetOf(text, "a");
    const end = offsetOf(text, "b") + 1;
    const result = toggle(text, start, end);
    // `{/* a */} b */}` would terminate early, so per-line applies instead.
    expect(result).toBe("html`\n  {/* a */} b */}\n`;");
  });
});
