// Adapted from pi-input-history 1.1.5 (a322044).
// Copyright (c) 2025 ouzhenkun. See ../extensions/prompt-history.LICENSE.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test, vi } from "vitest";

const agentDir = mkdtempSync(join(tmpdir(), "pi-input-history-test-"));
afterAll(() => rmSync(agentDir, { recursive: true, force: true }));

class Editor {
  text = "";
  cursor = 0;
  history = [];
  addToHistory(text) { this.history.unshift(text); }
}

const DEFAULT_MESSAGES = ["old prompt", "recent prompt"];
const EXPECTED_HISTORY = DEFAULT_MESSAGES.toReversed();

let listSessions;
vi.mock("@earendil-works/pi-coding-agent", () => ({
  CustomEditor: Editor,
  getAgentDir: () => agentDir,
  parseSessionEntries: (text) => text.split("\n").map((line) => JSON.parse(line)),
  SessionManager: {
    list: (...args) => listSessions(...args),
  },
}));
vi.mock("@earendil-works/pi-tui", () => ({
  Input: class {},
  Key: {},
  matchesKey: () => false,
  truncateToWidth: (text) => text,
  visibleWidth: (text) => text.length,
}));
const { default: inputHistory } = await import("../extensions/prompt-history.ts");

function fixture(previousFactory) {
  const { promise, resolve, reject } = Promise.withResolvers();
  // The fake listing can settle before the background task calls it.
  void promise.catch(() => {});
  listSessions = () => promise;
  const handlers = new Map();
  let search;
  inputHistory({
    on: (event, handler) => handlers.set(event, handler),
    registerShortcut: (_key, options) => { search = options.handler; },
    registerCommand: () => {},
  });
  const state = {
    editor: new Editor(),
    factory: previousFactory,
    view: undefined,
    focused: undefined,
    replacements: 0,
  };
  state.view = state.focused = state.editor;
  const ctx = {
    mode: "tui",
    cwd: "/test-project",
    sessionManager: { getSessionDir: () => agentDir, getBranch: () => [] },
    ui: {
      notify: () => {},
      custom: async () => null,
      getEditorComponent: () => state.factory,
      setEditorComponent: (factory) => {
        state.replacements++;
        state.factory = factory;
        const draft = state.editor.text;
        state.editor = factory({}, {}, {});
        state.editor.text = draft;
        // Pi's setter dismisses selectors and focuses the replacement editor.
        state.view = state.focused = state.editor;
      },
    },
  };
  const startSession = () => handlers.get("session_start")({}, ctx);
  return {
    state,
    startSession,
    waitForHistory: () => search(ctx),
    start: () => {
      startSession();
      return search(ctx);
    },
    openSelector: (selector = {}) => {
      state.view = state.focused = selector;
      return selector;
    },
    finish: (messages = DEFAULT_MESSAGES) => {
      const path = join(agentDir, "session.jsonl");
      writeFileSync(path, messages.map((text) => JSON.stringify({
        type: "message", message: { role: "user", content: text },
      })).join("\n"));
      resolve(messages.length ? [{ path, modified: new Date(0) }] : []);
    },
    fail: () => reject(new Error("unavailable history")),
  };
}

test("session_start does not wait for saved history", async () => {
  const f = fixture();
  assert.equal(f.startSession(), undefined);
  assert.deepEqual(f.state.editor.history, []);
  f.finish();
  await f.waitForHistory();
  assert.deepEqual(f.state.editor.history, EXPECTED_HISTORY);
});

test("history completion does not dismiss a model selector opened during startup", async () => {
  const f = fixture();
  const loading = f.start();
  const selector = f.openSelector({ query: "gpt", selectedIndex: 2 });
  f.finish();
  await loading;
  assert.equal(f.state.view, selector);
  assert.equal(f.state.focused, selector);
  assert.equal(selector.query, "gpt");
  assert.equal(selector.selectedIndex, 2);
});

test("install once before loading, then seed the same editor without resetting its draft", async () => {
  const f = fixture();
  const loading = f.start();
  assert.equal(f.state.replacements, 1);
  const editor = f.state.editor;
  editor.text = "partly typed draft";
  editor.cursor = 6;
  f.finish();
  await loading;
  assert.equal(f.state.replacements, 1);
  assert.equal(f.state.editor, editor);
  assert.equal(editor.text, "partly typed draft");
  assert.equal(editor.cursor, 6);
  assert.deepEqual(editor.history, EXPECTED_HISTORY);
});

test("preserve another extension's editor factory and seed later instances", async () => {
  const customEditor = new Editor();
  customEditor.marker = "custom editor";
  const create = vi.fn(() => customEditor);
  const f = fixture(create);
  const loading = f.start();
  assert.equal(f.state.editor, customEditor);
  f.finish();
  await loading;
  assert.equal(f.state.editor.marker, "custom editor");
  assert.equal(create.mock.calls.length, 1);
  assert.deepEqual(customEditor.history, EXPECTED_HISTORY);

  // A later factory invocation must seed its new editor from the loaded cache.
  create.mockImplementation(() => new Editor());
  const nextEditor = f.state.factory({}, {}, {});
  assert.deepEqual(nextEditor.history, EXPECTED_HISTORY);
});

test("seed a reused editor instance only once", async () => {
  const customEditor = new Editor();
  const f = fixture(() => customEditor);
  const loading = f.start();
  f.finish();
  await loading;
  assert.deepEqual(customEditor.history, EXPECTED_HISTORY);

  const reusedEditor = f.state.factory({}, {}, {});
  assert.equal(reusedEditor, customEditor);
  assert.deepEqual(reusedEditor.history, EXPECTED_HISTORY);
});

for (const outcome of ["empty", "failed"]) {
  test(`${outcome} history leaves an open selector and the editor unchanged`, async () => {
    const f = fixture();
    const loading = f.start();
    const editor = f.state.editor;
    const selector = f.openSelector();
    if (outcome === "failed") f.fail();
    else f.finish([]);
    await loading;
    assert.equal(f.state.view, selector);
    assert.equal(f.state.focused, selector);
    assert.equal(f.state.editor, editor);
    assert.deepEqual(editor.history, []);
  });
}

test("only the latest editor instance is seeded when loading finishes", async () => {
  const f = fixture();
  const loading = f.start();
  const firstEditor = f.state.editor;
  const nextEditor = f.state.factory({}, {}, {});
  f.finish();
  await loading;
  assert.deepEqual(firstEditor.history, []);
  assert.deepEqual(nextEditor.history, EXPECTED_HISTORY);
});

test("an editor without addToHistory remains supported", async () => {
  const customEditor = { text: "custom draft" };
  const f = fixture(() => customEditor);
  const loading = f.start();
  f.finish();
  await loading;
  assert.equal(f.state.editor, customEditor);
});
