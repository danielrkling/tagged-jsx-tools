// Reproduce extension activation AND command execution with a stubbed vscode.
// The stub validates edit shapes the way real VS Code does, so malformed edits
// (e.g. the piece-tree-corrupting kind) fail loudly here.
const Module = require("module");
const path = require("path");

const calls = [];
const registeredCommands = new Map();
const eventHandlers = new Map();
const contextValues = new Map();
let formatProvider = null;

class Position {
  constructor(line, character) {
    if (typeof line !== "number" || line < 0) throw new Error("invalid Position line: " + line);
    if (typeof character !== "number" || character < 0) throw new Error("invalid Position character: " + character);
    this.line = line;
    this.character = character;
  }
}

class Range {
  constructor(startOrLine, endOrChar, endLine, endChar) {
    if (typeof startOrLine === "number") {
      // Real API: new Range(startLine, startChar, endLine, endChar)
      this.start = new Position(startOrLine, endOrChar);
      this.end = new Position(endLine, endChar);
    } else {
      if (!(startOrLine instanceof Position) || !(endOrChar instanceof Position)) {
        throw new Error("Range requires Position instances, got: " + JSON.stringify(startOrLine) + ", " + JSON.stringify(endOrChar));
      }
      this.start = startOrLine;
      this.end = endOrChar;
    }
  }
}

const vscodeStub = {
  OutputChannel: class {
    appendLine(msg) { calls.push(["log", msg]); }
    show() {}
    dispose() {}
  },
  window: {
    createOutputChannel: () => new vscodeStub.OutputChannel(),
    activeTextEditor: null,
    showInformationMessage: async () => undefined,
    showErrorMessage: async (msg) => { calls.push(["error", msg]); },
    onDidChangeActiveTextEditor: (fn) => registerEvent("onDidChangeActiveTextEditor", fn),
    onDidChangeTextEditorSelection: (fn) => registerEvent("onDidChangeTextEditorSelection", fn),
  },
  workspace: {
    getConfiguration: () => ({
      get: (key, dflt) => dflt,
    }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
    onDidChangeTextDocument: (fn) => registerEvent("onDidChangeTextDocument", fn),
    onDidCloseTextDocument: (fn) => registerEvent("onDidCloseTextDocument", fn),
    openTextDocument: async () => { throw new Error("no doc"); },
    applyEdit: async (edit) => {
      for (const edits of edit._edits.values()) {
        for (const e of edits) calls.push(["applyEdit", e.newText]);
      }
      return true;
    },
    fs: {
      readFile: async (uri) => { throw new Error("not found"); },
    },
  },
  commands: {
    registerCommand: (id, fn) => {
      registeredCommands.set(id, fn);
      return { id, fn };
    },
    executeCommand: async (id, ...args) => {
      calls.push(["exec", id, ...args]);
      if (id === "setContext") contextValues.set(args[0], args[1]);
    },
  },
  languages: {
    registerDocumentFormattingEditProvider: (selector, provider) => {
      formatProvider = provider;
      return {};
    },
  },
  Uri: {
    file: (p) => ({ fsPath: p, path: p, toString: () => p }),
  },
  TextEdit: class {
    constructor(range, newText) { this.range = range; this.newText = newText; }
  },
  WorkspaceEdit: class {
    constructor() { this._edits = new Map(); }
    set(uri, edits) { this._edits.set(uri, edits); }
  },
  Range,
  Position,
};

function registerEvent(name, fn) {
  if (!eventHandlers.has(name)) eventHandlers.set(name, []);
  eventHandlers.get(name).push(fn);
  return { dispose() {} };
}

const extPath = path.resolve(__dirname, "../packages/vs-code");

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return vscodeStub;
  return originalLoad.apply(this, arguments);
};

const context = {
  extensionPath: extPath,
  subscriptions: [],
};

const SAMPLE = `const ui = html\`
  <div>
    hello
  </div>
\`;
`;

function makeDocument(text, version = 1) {
  return {
    getText: () => text,
    lineCount: text.split("\n").length,
    version,
    uri: { fsPath: "sample.tsx", path: "sample.tsx", toString: () => "sample.tsx" },
    languageId: "typescriptreact",
    offsetAt: (pos) => {
      const lines = text.split("\n");
      let offset = 0;
      for (let i = 0; i < pos.line && i < lines.length; i++) {
        offset += lines[i].length + 1;
      }
      return offset + (pos.character || 0);
    },
    positionAt: (offset) => {
      const lines = text.split("\n");
      let line = 0;
      let remaining = offset;
      while (line < lines.length && remaining > lines[line].length) {
        remaining -= lines[line].length + 1;
        line++;
      }
      return new Position(line, Math.max(0, remaining));
    },
  };
}

/** Editor stub whose edit() validates args like the real TextEditorEdit. */
function makeEditor(doc, selections) {
  return {
    document: doc,
    selections,
    edit: async (fn) => {
      const applied = [];
      const builder = {
        replace(location, value) {
          // Real signature: replace(location: Position | Range, value: string)
          if (!(location instanceof Range) && !(location instanceof Position)) {
            throw new Error("MALFORMED EDIT: replace() location must be Range/Position, got " + JSON.stringify(location));
          }
          if (typeof value !== "string") {
            throw new Error("MALFORMED EDIT: replace() value must be a string, got " + JSON.stringify(value));
          }
          applied.push({ location, value });
        },
        insert(position, value) {
          if (!(position instanceof Position)) throw new Error("MALFORMED EDIT: insert() position");
          if (typeof value !== "string") throw new Error("MALFORMED EDIT: insert() value");
          applied.push({ location: position, value });
        },
        delete(location) {
          if (!(location instanceof Range)) throw new Error("MALFORMED EDIT: delete() location");
          applied.push({ location, value: "" });
        },
      };
      fn(builder);
      // Overlap check across applied edits (converted to offsets).
      const spans = applied
        .map((a) => {
          const start = doc.offsetAt(a.location.start ?? a.location);
          const end = a.location.end ? doc.offsetAt(a.location.end) : start;
          return { start, end };
        })
        .sort((a, b) => a.start - b.start);
      for (let i = 1; i < spans.length; i++) {
        if (spans[i].start < spans[i - 1].end) {
          throw new Error("OVERLAPPING EDITS");
        }
      }
      calls.push(["editCount", String(applied.length)]);
      return true;
    },
  };
}

require(extPath + "/dist/extension.js")
  .activate(context)
  .then(async () => {
    console.log("ACTIVATION OK");
    console.log("commands:", [...registeredCommands.keys()].join(", "));

    // --- context key tracking ---
    const doc = makeDocument(SAMPLE);
    const editor = makeEditor(doc, [{ start: new Position(2, 4), end: new Position(2, 4), active: new Position(2, 4) }]);
    vscodeStub.window.activeTextEditor = editor;
    const selHandler = eventHandlers.get("onDidChangeTextEditorSelection")?.[0];
    await selHandler?.({ textEditor: editor });
    console.log("context inTemplate (cursor on text line):", contextValues.get("taggedJsx.inTemplate"));

    const outsideEditor = makeEditor(doc, [{ start: new Position(0, 0), end: new Position(0, 0), active: new Position(0, 0) }]);
    vscodeStub.window.activeTextEditor = outsideEditor;
    await selHandler?.({ textEditor: outsideEditor });
    console.log("context inTemplate (cursor outside template):", contextValues.get("taggedJsx.inTemplate"));

    // --- commands run against a template ---
    vscodeStub.window.activeTextEditor = editor;
    for (const id of ["tagged-jsx.toggle", "tagged-jsx.convertToJsx", "tagged-jsx.convertToTagged", "tagged-jsx.toggleComment"]) {
      const fn = registeredCommands.get(id);
      if (!fn) { console.log(id, ": NOT REGISTERED"); continue; }
      try {
        await fn();
        console.log(id, ": OK");
      } catch (err) {
        console.log(id, ": FAILED -", err && err.message);
        console.log(err && err.stack && err.stack.split("\n").slice(0, 6).join("\n"));
      }
    }

    // --- multi-cursor on the same line ---
    calls.length = 0;
    const doc2 = makeDocument(SAMPLE);
    const multi = makeEditor(doc2, [
      { start: new Position(2, 4), end: new Position(2, 4) },
      { start: new Position(2, 7), end: new Position(2, 7) },
    ]);
    vscodeStub.window.activeTextEditor = multi;
    await registeredCommands.get("tagged-jsx.toggleComment")();
    const count = calls.find(([k]) => k === "editCount");
    console.log("multi-cursor same-line edits applied:", count ? count[1] : "0 (fallback)");

    // --- formatter (bundled prettier + plugin) against a real temp file ---
    const fs = require("fs");
    const os = require("os");
    const pathMod = require("path");
    const tmpFile = pathMod.join(os.tmpdir(), "tagged-jsx-format-test.tsx");
    fs.writeFileSync(tmpFile, SAMPLE, "utf-8");
    const formatDoc = makeDocument(SAMPLE);
    formatDoc.uri = { fsPath: tmpFile, path: tmpFile, toString: () => tmpFile };
    let formatResult = null;
    let formatError = null;
    try {
      const edits = await formatProvider.provideDocumentFormattingEdits(
        formatDoc,
        { tabSize: 2, insertSpaces: true },
        { isCancellationRequested: false },
      );
      formatResult = edits && edits.length > 0 ? edits[0].newText : "(no edits)";
    } catch (err) {
      formatError = err;
    }
    if (formatError) {
      console.log("formatter: FAILED -", formatError.message);
    } else {
      const ok = formatResult.includes("html`") && formatResult.includes("<div>");
      console.log("formatter:", ok ? "OK (prettier + plugin ran)" : "SUSPICIOUS OUTPUT: " + String(formatResult).slice(0, 120));
    }
    fs.unlinkSync(tmpFile);
  })
  .catch((err) => {
    console.error("ACTIVATION FAILED:", err && err.message);
    console.error(err && err.stack);
  });
