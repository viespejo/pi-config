import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionHandler,
  SessionStartEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { expect, test, vi } from "vitest";
import promptHistory from "../extensions/prompt-history.ts";

const timestamp = "2025-01-01T00:00:00.000Z";
const colorControl = "\x1b[31m";
const savedPrompt = `${colorControl}Older parser\x1b[0m`;

function userMessage(content: unknown, id = "message-1") {
  return { type: "message", id, parentId: null, timestamp, message: { role: "user", content } };
}

function setup(directory: string, sessionDir: string, keys: string[], branchText: string | string[] = "Newest parser example") {
  const registerShortcut = vi.fn<ExtensionAPI["registerShortcut"]>();
  const registerCommand = vi.fn<ExtensionAPI["registerCommand"]>();
  let start!: ExtensionHandler<SessionStartEvent>;
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  try {
    promptHistory({
      registerShortcut,
      registerCommand,
      on: (event: string, handler: typeof start) => {
        if (event === "session_start") start = handler;
      },
    } as unknown as ExtensionAPI);
  } finally {
    vi.unstubAllEnvs();
  }

  const addToHistory = vi.fn();
  const setEditorText = vi.fn();
  let rendered: readonly string[] = [];
  const frames: string[] = [];
  const ui = {
    setEditorText,
    getEditorComponent: () => () => ({ addToHistory }),
    setEditorComponent: vi.fn((factory: () => unknown) => factory()),
    notify: vi.fn(),
    custom: vi.fn(async (factory: (
      tui: TUI,
      theme: Theme,
      keybindings: unknown,
      done: (value: string | null) => void,
    ) => Component) => {
      let selected: string | null = null;
      const component = factory(
        { terminal: { rows: 24 }, requestRender() {} } as unknown as TUI,
        { fg: (_color: string, text: string) => text } as Theme,
        {},
        (value) => { selected = value; },
      );
      rendered = component.render(60);
      frames.push(rendered.join("\n"));
      for (const key of keys) {
        component.handleInput?.(key);
        rendered = component.render(60);
        frames.push(rendered.join("\n"));
      }
      return selected;
    }),
  };
  const ctx = {
    mode: "tui",
    cwd: directory,
    sessionManager: {
      getBranch: () => [branchText].flat().map((text) => userMessage(text)),
      getSessionDir: () => sessionDir,
    },
    ui,
  } as unknown as ExtensionContext;
  const [shortcut, { handler }] = registerShortcut.mock.calls[0]!;
  const [, command] = registerCommand.mock.calls[0]!;
  return { ctx, shortcut, handler, command, ui, start, addToHistory, frames, rendered: () => rendered };
}

async function withHistory(run: (cwd: string, sessionDir: string, path: string, original: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "pi-prompt-history-test-"));
  const sessionDir = join(directory, "custom-sessions");
  const path = join(sessionDir, "legacy.jsonl");
  const original = [
    { type: "session", version: 2, id: "legacy-test", timestamp, cwd: directory },
    userMessage([
      { type: "text", text: savedPrompt },
      { type: "text", text: "example from a saved session" },
    ]),
    userMessage("Newest parser example", "message-2"),
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  try {
    await mkdir(sessionDir);
    await writeFile(path, original);
    await run(directory, sessionDir, path, original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("recalls saved prompts from a custom session directory without rewriting legacy files", async () => {
  await withHistory(async (directory, sessionDir, path, original) => {
    const search = setup(directory, sessionDir, []);
    expect(search.shortcut).toBe("ctrl+r");
    await search.start({ type: "session_start", reason: "startup" }, search.ctx);
    await search.handler(search.ctx);
    expect(search.addToHistory.mock.calls).toEqual([
      ["Older parser\nexample from a saved session"],
      ["Newest parser example"],
    ]);
    expect(await readFile(path, "utf8")).toBe(original);
  });
});

test("Ctrl+R filters and cycles to a saved prompt, then restores all safe text blocks", async () => {
  await withHistory(async (directory, sessionDir) => {
    const search = setup(directory, sessionDir, [..."PARSER", "\x12", "\r"]);
    await search.start({ type: "session_start", reason: "startup" }, search.ctx);
    await search.handler(search.ctx);
    expect(search.rendered().join("\n")).toContain("2/2");
    expect(search.rendered().join("\n")).not.toContain(colorControl);
    expect(search.ui.setEditorText).toHaveBeenCalledExactlyOnceWith("Older parser\nexample from a saved session");
  });
});

test("opens /prompt-history with its query and cancels without replacing the draft", async () => {
  await withHistory(async (directory, sessionDir) => {
    const search = setup(directory, sessionDir, ["\x1b"]);
    await search.start({ type: "session_start", reason: "startup" }, search.ctx);
    await search.command.handler("  saved session ", search.ctx as ExtensionCommandContext);
    expect(search.rendered().join("\n")).toContain("1/1");
    expect(search.ui.custom).toHaveBeenCalledOnce();
    expect(search.ui.setEditorText).not.toHaveBeenCalled();
  });
});

test("Tab switches between scattered fuzzy matches and precise matches without clearing the query", async () => {
  const search = setup("/unused", "/unused", [..."estamos", "\t", "\t"], "e s t a m o s");
  await search.handler(search.ctx);
  expect(search.frames.at(-3)).toContain("Fuzzy  [1/1]");
  expect(search.frames.at(-2)).toContain("Precise no match");
  expect(search.frames.at(-2)).toContain("estamos");
  expect(search.frames.at(-1)).toContain("Fuzzy  [1/1]");
});

test("Precise ranks literal phrases first and accepts only nearby reordered prefixes", async () => {
  const search = setup("/unused", "/unused", ["\t", "\x12", "\r"], [
    "Check conf auten now",
    "Review autenticación and configuración",
    `autenticación ${"x".repeat(90)} configuración`,
  ]);
  await search.command.handler("conf auten", search.ctx as ExtensionCommandContext);
  expect(search.frames[1]).toContain("[1/2]");
  expect(search.frames[1]).toContain("\x1b[4mconf auten\x1b[24m");
  expect(search.frames[2]).toContain("\x1b[4mauten\x1b[24m");
  expect(search.frames[2]).toContain("\x1b[4mconf\x1b[24m");
  expect(search.ui.setEditorText).toHaveBeenCalledExactlyOnceWith("Review autenticación and configuración");
});

test("matches and highlights literal punctuation in a phrase", async () => {
  const search = setup("/unused", "/unused", ["\t", "\r"], "Use C++ [ok] here");
  await search.command.handler("c++ [OK]", search.ctx as ExtensionCommandContext);
  expect(search.rendered().join("\n")).toContain("\x1b[4mC++ [ok]\x1b[24m");
  expect(search.ui.setEditorText).toHaveBeenCalledExactlyOnceWith("Use C++ [ok] here");
});

test("PageUp and PageDown scroll long previews without restoring the prompt", async () => {
  const text = Array.from({ length: 50 }, (_, index) => `Preview row ${index + 1}`).join("\n");
  const search = setup("/unused", "/unused", ["\x1b[6~", "\x1b[6~", "\x1b[5~", "\x1b[5~"], text);
  await search.handler(search.ctx);
  expect(search.frames[0]).toContain("lines 1–18/50");
  expect(search.frames[1]).toContain("lines 18–35/50");
  expect(search.frames[2]).toContain("Preview row 50");
  expect(search.frames[4]).toContain("lines 1–18/50");
  expect(search.ui.setEditorText).not.toHaveBeenCalled();
});

test("does not replace the editor or open a picker in RPC mode", async () => {
  const search = setup("/unused", "/unused", []);
  const ctx = { ...search.ctx, mode: "rpc" } as const;
  await search.start({ type: "session_start", reason: "startup" }, ctx);
  await search.handler(ctx);
  expect(search.ui.setEditorComponent).not.toHaveBeenCalled();
  expect(search.ui.custom).not.toHaveBeenCalled();
});
