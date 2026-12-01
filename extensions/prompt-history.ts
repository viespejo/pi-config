/**
 * Persistent History + Reverse Search
 *
 * Based on pi-input-history 1.1.5 (a322044):
 * https://github.com/ouzhenkun/pi-input-history
 * Copyright (c) 2025 ouzhenkun. See prompt-history.LICENSE.
 *
 * - Loads recent prompts from previous sessions into up/down history on startup.
 * - Configurable reverse search overlay with fuzzy and precise matching.
 *
 * Config: ~/.pi/agent/pi-input-history.json
 *   { "searchShortcut": "ctrl+r", "newerShortcut": "ctrl+s" }
 *
 * Hotkeys while searching (defaults):
 * - searchShortcut / ↑ : older match
 * - newerShortcut / ↓  : newer match
 * - Tab                : switch between fuzzy and precise matching
 * - PageUp/PageDown    : scroll preview by one page
 * - Enter              : accept match (fills editor)
 * - Esc/Ctrl+G         : cancel
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import {
  CustomEditor,
  SessionManager,
  getAgentDir,
  parseSessionEntries,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
  Input,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type EditorComponent,
  type Focusable,
  type KeyId,
  type TUI,
} from "@earendil-works/pi-tui";

const MAX_MESSAGES = 100;
const DEFAULT_SEARCH_SHORTCUT: KeyId = "ctrl+r";
const DEFAULT_NEWER_SHORTCUT: KeyId = "ctrl+s";
const DEFAULT_SCROLL_UP_SHORTCUT: KeyId = "ctrl+k";
const DEFAULT_SCROLL_DOWN_SHORTCUT: KeyId = "ctrl+j";
/** Visible preview lines in the reverse-search viewport. */
const PREVIEW_LINES = 3;

type Config = {
  searchShortcut: KeyId;
  newerShortcut: KeyId;
  scrollUpShortcut: KeyId;
  scrollDownShortcut: KeyId;
};

function normalizeKey(value: unknown, fallback: KeyId): KeyId {
  if (typeof value !== "string") return fallback;
  const s = value.trim().toLowerCase();
  return s.length > 0 ? (s as KeyId) : fallback;
}

function loadConfig(): Config {
  try {
    const path = join(getAgentDir(), "pi-input-history.json");
    if (!existsSync(path)) {
      return {
        searchShortcut: DEFAULT_SEARCH_SHORTCUT,
        newerShortcut: DEFAULT_NEWER_SHORTCUT,
        scrollUpShortcut: DEFAULT_SCROLL_UP_SHORTCUT,
        scrollDownShortcut: DEFAULT_SCROLL_DOWN_SHORTCUT,
      };
    }
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    return {
      searchShortcut: normalizeKey(raw.searchShortcut, DEFAULT_SEARCH_SHORTCUT),
      newerShortcut: normalizeKey(raw.newerShortcut, DEFAULT_NEWER_SHORTCUT),
      scrollUpShortcut: normalizeKey(raw.scrollUpShortcut, DEFAULT_SCROLL_UP_SHORTCUT),
      scrollDownShortcut: normalizeKey(raw.scrollDownShortcut, DEFAULT_SCROLL_DOWN_SHORTCUT),
    };
  } catch {
    return {
      searchShortcut: DEFAULT_SEARCH_SHORTCUT,
      newerShortcut: DEFAULT_NEWER_SHORTCUT,
      scrollUpShortcut: DEFAULT_SCROLL_UP_SHORTCUT,
      scrollDownShortcut: DEFAULT_SCROLL_DOWN_SHORTCUT,
    };
  }
}

// ─── Extension Entry ───────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  const config = loadConfig();
  let historyCache: string[] = [];
  let pendingHistory: Promise<void> | undefined;
  let historyLoad: AbortController | undefined;

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    historyLoad?.abort();
    const load = new AbortController();
    historyLoad = load;
    historyCache = [];
    let currentEditor: EditorComponent | undefined;
    const seededEditors = new WeakSet<EditorComponent>();
    const seedHistory = (editor: EditorComponent) => {
      if (historyCache.length === 0 || seededEditors.has(editor)) return;
      for (let i = historyCache.length - 1; i >= 0; i--) {
        editor.addToHistory?.(historyCache[i]!);
      }
      seededEditors.add(editor);
    };

    // Install before starting history IO. Calling setEditorComponent after the
    // load would dismiss a selector (e.g. /model) opened while it was pending.
    const prevComponentFactory = ctx.ui.getEditorComponent();
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor =
        prevComponentFactory?.(tui, theme, keybindings) ??
        new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
      currentEditor = editor;
      seedHistory(editor);
      return editor;
    });

    const cwd = ctx.cwd;
    const sessionDir = ctx.sessionManager.getSessionDir();
    pendingHistory = setImmediate().then(async () => {
      if (load.signal.aborted) return;
      const history = await loadRecentPrompts(cwd, sessionDir, MAX_MESSAGES, load.signal);
      if (load.signal.aborted) return;
      historyCache = history;
      if (currentEditor) seedHistory(currentEditor);
    }).catch(() => {
      // A custom editor may reject history entries; search can still use the cache.
    }).finally(() => {
      if (historyLoad === load) pendingHistory = undefined;
    });
  });

  pi.on("session_shutdown", () => {
    historyLoad?.abort();
  });

  async function search(ctx: ExtensionContext, query = ""): Promise<void> {
    if (ctx.mode !== "tui") return;
    const load = historyLoad;
    if (pendingHistory) {
      ctx.ui.notify("Loading prompt history…", "info");
      await pendingHistory;
      if (load?.signal.aborted) return;
    }
    const branchHistory = collectBranchHistory(ctx);
    const merged = mergeHistory(branchHistory, historyCache);

    if (merged.length === 0) {
      ctx.ui.notify("No prompt history yet.", "info");
      return;
    }

    let overlayTui: TUI | undefined;
    const selected = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
      overlayTui = tui;
      return new ReverseSearchComponent(tui, theme, merged, done, config, query);
    }, { overlay: true, overlayOptions: { anchor: "bottom-center", width: "100%" } });

    if (selected === null) return;
    ctx.ui.setEditorText(selected);
    // setEditorText does not repaint, and the render triggered by hiding the overlay
    // runs before this continuation (nextTick queue drains before promise microtasks).
    overlayTui?.requestRender();
  }

  pi.registerShortcut(config.searchShortcut, {
    description: "Reverse search through prompt history",
    handler: (ctx) => search(ctx),
  });
  pi.registerCommand("prompt-history", {
    description: "Search recent prompts in this project",
    handler: (args, ctx) => search(ctx, args.trim()),
  });
}

// ─── Reverse Search Component ──────────────────────────────────────────────────

type Done = (value: string | null) => void;
type SearchMode = "fuzzy" | "precise";
const NEARBY_SPAN = 80;

function searchableText(text: string): string {
  return text.replace(/\t/g, "    ");
}

function literalPattern(query: string, global = false): RegExp {
  return new RegExp(searchableText(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), global ? "giu" : "iu");
}

function subsequencePositions(text: string, token: string): number[] {
  let best: number[] = [];
  let start = 0;
  while (start < text.length) {
    let cursor = start;
    for (let i = 0; i < token.length; i++) {
      cursor = text.indexOf(token[i]!, cursor);
      if (cursor === -1) return best;
      cursor++;
    }
    const positions = new Array<number>(token.length);
    for (let i = token.length - 1; i >= 0; i--) {
      cursor = text.lastIndexOf(token[i]!, cursor - 1);
      positions[i] = cursor;
    }
    if (!best.length || positions.at(-1)! - positions[0]! < best.at(-1)! - best[0]!) best = positions;
    if (best.at(-1)! - best[0]! === token.length - 1) break;
    start = positions[0]! + 1;
  }
  return best;
}

function nearbyPositions(text: string, patterns: RegExp[]): number[] | undefined {
  const hits: { term: number; offset: number; length: number }[] = [];
  const counts = new Array<number>(patterns.length).fill(0);
  let left = 0;
  let covered = 0;
  for (const word of text.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) {
    for (const [term, pattern] of patterns.entries()) {
      const prefix = pattern.exec(word[0]);
      if (!prefix) continue;
      const length = prefix[0].length;
      hits.push({ term, offset: word.index, length });
      if (++counts[term]! === 1) covered++;
      while (word.index + length - hits[left]!.offset > NEARBY_SPAN) {
        if (--counts[hits[left++]!.term]! === 0) covered--;
        if (left === hits.length) break;
      }
      if (covered === patterns.length) {
        return hits.slice(left).flatMap(({ offset, length }) =>
          Array.from({ length }, (_, i) => offset + i));
      }
    }
  }
}

function createSearch(query: string, mode: SearchMode) {
  const tokens = query.trim().split(/\s+/).filter(Boolean);
  const literal = literalPattern(query);
  const prefixes = [...new Set(tokens.map((token) => token.toLowerCase()))]
    .filter((token) => /^[\p{L}\p{M}\p{N}_]+$/u.test(token))
    .map((token) => new RegExp(`^${literalPattern(token).source}`, "iu"));
  const allowNearby = prefixes.length >= 2 && tokens.every((token) => /^[\p{L}\p{M}\p{N}_]+$/u.test(token));
  return (record: string, highlight = false): { rank: number; positions: number[] } | undefined => {
    if (!tokens.length) return { rank: 0, positions: [] };
    const text = searchableText(record);
    if (mode === "fuzzy") {
      const lower = text.toLowerCase();
      const positions: number[] = [];
      for (const token of tokens) {
        const needle = token.toLowerCase();
        if (highlight) {
          const match = subsequencePositions(lower, needle);
          if (!match.length) return;
          positions.push(...match);
        } else {
          let cursor = 0;
          for (let i = 0; i < needle.length; i++) {
            cursor = lower.indexOf(needle[i]!, cursor) + 1;
            if (cursor === 0) return;
          }
        }
      }
      return { rank: 0, positions };
    }
    if (literal.test(text)) {
      const positions = highlight ? [...text.matchAll(literalPattern(query, true))].flatMap((match) =>
        Array.from({ length: match[0].length }, (_, i) => match.index + i)) : [];
      return { rank: 0, positions };
    }
    const positions = allowNearby ? nearbyPositions(text, prefixes) : undefined;
    if (positions) return { rank: 1, positions };
  };
}

/** Underline + accent-highlight matched characters; plain text for the rest. */
function highlightSegments(text: string, positions: Set<number>, theme: any): string {
  let result = "";
  let i = 0;
  while (i < text.length) {
    if (positions.has(i)) {
      let j = i;
      while (j < text.length && positions.has(j)) j++;
      result += `\x1b[4m${theme.fg("accent", text.slice(i, j))}\x1b[24m`;
      i = j;
    } else {
      let j = i;
      while (j < text.length && !positions.has(j)) j++;
      result += theme.fg("text", text.slice(i, j));
      i = j;
    }
  }
  return result;
}

const GRAPHEME_SEGMENTER =
  typeof Intl !== "undefined" && typeof (Intl as any).Segmenter === "function"
    ? new (Intl as any).Segmenter(undefined, { granularity: "grapheme" })
    : null;

type WrappedLine = { text: string; start: number; end: number };

/** Soft-wrap `text` to `maxWidth` columns; `\n` forces a hard break; content is never truncated. */
function wrapText(text: string, maxWidth: number): WrappedLine[] {
  if (maxWidth <= 0) return [{ text: "", start: 0, end: 0 }];
  const lines: WrappedLine[] = [];
  let cur = "";
  let curW = 0;
  let curStart = 0;
  const push = (wLine: WrappedLine) => lines.push(wLine);
  if (GRAPHEME_SEGMENTER) {
    for (const { segment, index } of GRAPHEME_SEGMENTER.segment(text)) {
      if (segment === "\n") {
        push({ text: cur, start: curStart, end: index });
        cur = "";
        curW = 0;
        curStart = index + 1;
        continue;
      }
      const w = visibleWidth(segment);
      if (curW + w > maxWidth && curW > 0) {
        push({ text: cur, start: curStart, end: index });
        cur = segment;
        curW = w;
        curStart = index;
      } else {
        cur += segment;
        curW += w;
      }
    }
  } else {
    for (let idx = 0; idx < text.length; ) {
      const cp = text.codePointAt(idx)!;
      const ch = String.fromCodePoint(cp);
      if (ch === "\n") {
        push({ text: cur, start: curStart, end: idx });
        cur = "";
        curW = 0;
        curStart = idx + 1;
        idx += 1;
        continue;
      }
      const w = visibleWidth(ch);
      if (curW + w > maxWidth && curW > 0) {
        push({ text: cur, start: curStart, end: idx });
        cur = ch;
        curW = w;
        curStart = idx;
      } else {
        cur += ch;
        curW += w;
      }
      idx += ch.length;
    }
  }
  if (curW > 0 || text.length === 0) {
    push({ text: cur, start: curStart, end: text.length });
  } else if (text.endsWith("\n") && lines.length > 0) {
    push({ text: "", start: text.length, end: text.length });
  }
  return lines;
}

/** Highlight the matched positions within one wrapped line. */
function renderWrappedLine(line: WrappedLine, matchPositions: Set<number>, theme: any): string {
  const local = new Set<number>();
  for (const p of matchPositions) {
    if (p >= line.start && p < line.end) local.add(p - line.start);
  }
  return local.size === 0 ? theme.fg("text", line.text) : highlightSegments(line.text, local, theme);
}

/** Render the viewport over wrapped lines; mark the first matched line with `▸`. */
function renderWrappedLines(
  lines: WrappedLine[],
  scroll: number,
  viewportLines: number,
  markIndex: number,
  matchPositions: Set<number>,
  theme: any,
): string[] {
  const out: string[] = [];
  for (let k = 0; k < viewportLines; k++) {
    const ln = lines[scroll + k];
    const text = ln ? renderWrappedLine(ln, matchPositions, theme) : "";
    const arrow = ln && scroll + k === markIndex ? "▸ " : "";
    out.push(arrow + text);
  }
  return out;
}

/** Wrap a record, locate the first matched line, and collect match positions. */
function buildWrappedMatch(
  record: string,
  matchPositions: readonly number[],
  maxWidth: number,
): { lines: WrappedLine[]; anchor: number; positions: Set<number> } {
  const normalized = searchableText(record);
  const lines = wrapText(normalized, maxWidth);
  const positions = new Set(matchPositions);
  let anchor = 0;
  const first = matchPositions.reduce<number | undefined>((min, pos) => min === undefined ? pos : Math.min(min, pos), undefined);
  if (first !== undefined) {
    for (let i = 0; i < lines.length; i++) {
      if (first >= lines[i]!.start && first < lines[i]!.end) {
        anchor = i;
        break;
      }
    }
  }
  return { lines, anchor, positions };
}

class ReverseSearchComponent implements Component, Focusable {
  private _focused = false;
  private readonly input = new Input();

  private query = "";
  private mode: SearchMode = "fuzzy";
  private search = createSearch("", this.mode);
  private matchIndices: number[] = [];
  private matchPointer = 0;
  private previewScroll = 0;
  private previewPageSize = PREVIEW_LINES;
  private previewAutoLocate = true;

  constructor(
    private readonly tui: TUI,
    private readonly theme: any,
    private readonly history: string[],
    private readonly done: Done,
    private readonly config: Config,
    initialQuery: string,
  ) {
    this.query = initialQuery;
    this.input.setValue(initialQuery);
    this.input.onEscape = () => this.done(null);
    this.input.onSubmit = () => {
      const match = this.getCurrentMatch();
      this.done(match ?? null);
    };
    this.recomputeMatches(true);
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.input.focused = value;
  }

  private recomputeMatches(resetPointer: boolean): void {
    this.search = createSearch(this.query, this.mode);
    const primary: number[] = [];
    const nearby: number[] = [];
    for (let i = 0; i < this.history.length; i++) {
      const match = this.search(this.history[i]!);
      if (match) (match.rank === 0 ? primary : nearby).push(i);
    }
    this.matchIndices = primary.concat(nearby);
    if (resetPointer) this.matchPointer = 0;
    if (this.matchPointer >= this.matchIndices.length) {
      this.matchPointer = Math.max(0, this.matchIndices.length - 1);
    }
    this.previewAutoLocate = true;
  }

  private getCurrentMatch(): string | undefined {
    if (this.matchIndices.length === 0) return undefined;
    const index = this.matchIndices[this.matchPointer];
    return this.history[index!];
  }

  private cycleOlder(): void {
    if (this.matchIndices.length === 0) return;
    this.matchPointer = (this.matchPointer + 1) % this.matchIndices.length;
    this.previewAutoLocate = true;
  }

  private cycleNewer(): void {
    if (this.matchIndices.length === 0) return;
    this.matchPointer = (this.matchPointer - 1 + this.matchIndices.length) % this.matchIndices.length;
    this.previewAutoLocate = true;
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.tab)) {
      this.mode = this.mode === "fuzzy" ? "precise" : "fuzzy";
      this.recomputeMatches(true);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, this.config.searchShortcut) || matchesKey(data, Key.up)) {
      this.cycleOlder();
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, this.config.newerShortcut) || matchesKey(data, Key.down)) {
      this.cycleNewer();
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, Key.ctrl("g"))) {
      this.done(null);
      return;
    }

    const pageUp = matchesKey(data, Key.pageUp);
    const pageDown = matchesKey(data, Key.pageDown);
    const scrollUp = pageUp || matchesKey(data, this.config.scrollUpShortcut);
    const scrollDown = pageDown || matchesKey(data, this.config.scrollDownShortcut);
    if (scrollUp || scrollDown) {
      const step = pageUp || pageDown ? Math.max(1, this.previewPageSize - 1) : 1;
      this.previewAutoLocate = false;
      this.previewScroll = Math.max(0, this.previewScroll + (scrollUp ? -step : step));
      this.tui.requestRender();
      return;
    }

    const before = this.input.getValue();
    this.input.handleInput(data);
    const after = this.input.getValue();

    if (after !== before) {
      this.query = after;
      this.recomputeMatches(true);
    }

    this.tui.requestRender();
  }

  render(width: number): string[] {
    const t = this.theme;
    const currentMatch = this.getCurrentMatch();

    const prefix = `(reverse-search) ${this.mode === "fuzzy" ? "Fuzzy" : "Precise"} `;
    const maxCounterWidth = 10;
    const availableWidth = Math.max(10, width - prefix.length - maxCounterWidth);

    const counterText = this.matchIndices.length > 0
      ? ` [${this.matchPointer + 1}/${this.matchIndices.length}]`
      : " [0/0]";

    const counter = t.fg("dim", counterText);

    const lines: string[] = [];
    if (currentMatch) {
      const sep = t.fg("dim", "─".repeat(Math.max(1, width)));
      const match = this.search(currentMatch, true);
      const { lines: wl, anchor, positions } = buildWrappedMatch(currentMatch, match?.positions ?? [], availableWidth);
      const terminalRows = this.tui.terminal.rows;
      const maxVp = Math.max(PREVIEW_LINES, terminalRows - 6);
      const viewportLines = Math.max(PREVIEW_LINES, Math.min(wl.length, maxVp));
      const maxScroll = Math.max(0, wl.length - viewportLines);
      const scroll = this.previewAutoLocate
        ? Math.min(maxScroll, Math.max(0, anchor - Math.floor(viewportLines / 2)))
        : Math.min(maxScroll, Math.max(0, this.previewScroll));
      this.previewScroll = scroll;
      this.previewPageSize = viewportLines;
      const range = maxScroll > 0 ? t.fg("dim", ` · lines ${scroll + 1}–${scroll + viewportLines}/${wl.length}`) : "";
      lines.push(t.fg("accent", prefix) + counter + range, sep);
      lines.push(...renderWrappedLines(wl, scroll, viewportLines, anchor, positions, t));
      lines.push(sep);
    } else {
      lines.push(t.fg("accent", prefix) + t.fg("warning", "no match") + counter);
    }

    const inputLine = truncateToWidth(this.input.render(width)[0] ?? "", width);
    const help = truncateToWidth(
      t.fg(
        "dim",
        `Tab mode • ${this.config.searchShortcut}/↑ older • ${this.config.newerShortcut}/↓ newer • PgUp/PgDn scroll (${this.config.scrollUpShortcut}/${this.config.scrollDownShortcut} line) • enter accept • esc cancel`,
      ),
      width,
    );

    lines.push(inputLine, help);
    return lines.map((l) => truncateToWidth(l, width));
  }

  invalidate(): void {
    this.input.invalidate();
  }
}

// ─── History Collection ────────────────────────────────────────────────────────

/** Collect user messages from the current session branch (for up-to-date search). */
function collectBranchHistory(ctx: ExtensionContext): string[] {
  const history: string[] = [];
  try {
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message.role !== "user") continue;
      const text = extractText(message.content)?.trim();
      if (text && text.length > 0) history.push(text);
    }
  } catch {}
  return history.reverse(); // newest first
}

/** Merge branch history (current session) with cached cross-session history, deduplicated. */
function mergeHistory(branchHistory: string[], cached: string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const item of branchHistory) {
    if (!seen.has(item)) {
      seen.add(item);
      merged.push(item);
    }
  }
  for (const item of cached) {
    if (!seen.has(item)) {
      seen.add(item);
      merged.push(item);
    }
  }
  return merged;
}

async function loadRecentPrompts(
  cwd: string,
  sessionDir: string | undefined,
  maxMessages: number,
  signal: AbortSignal,
): Promise<string[]> {
  try {
    const sessions = await SessionManager.list(cwd, sessionDir, undefined, signal);
    const sorted = sessions.sort(
      (a, b) => b.modified.getTime() - a.modified.getTime(),
    );
    const allMessages: string[] = [];
    const seen = new Set<string>();

    for (const session of sorted) {
      if (allMessages.length >= maxMessages || signal.aborted) break;
      const userMessages = await extractUserMessages(session.path, signal);
      for (const msg of userMessages) {
        if (allMessages.length >= maxMessages) break;
        const trimmed = msg.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          allMessages.push(trimmed);
        }
      }
    }
    return allMessages;
  } catch {
    return [];
  }
}

async function extractUserMessages(sessionPath: string, signal: AbortSignal): Promise<string[]> {
  try {
    // Opening a session through SessionManager.open can rewrite legacy sessions.
    const entries = parseSessionEntries(await readFile(sessionPath, { encoding: "utf8", signal }));
    const messages: string[] = [];
    for (const entry of entries) {
      if (entry?.type !== "message" || entry.message?.role !== "user") continue;
      const text = extractText(entry.message.content);
      if (text) messages.push(text);
    }
    return messages.reverse();
  } catch {
    return [];
  }
}

function extractText(content: UserMessage["content"]): string | null {
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.flatMap((block) => block?.type === "text" && typeof block.text === "string" && block.text ? [block.text] : []).join("\n")
      : "";
  // The text can be rendered both in the picker and in the main editor.
  return stripVTControlCharacters(text)
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "") || null;
}
