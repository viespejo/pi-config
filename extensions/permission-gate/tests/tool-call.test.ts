import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import nodePath from "node:path";
import { execFileSync } from "node:child_process";
import permissionGateExtension from "../index.ts";
import {
  APPROVAL_OPTION_NO,
  APPROVAL_OPTION_REVIEW_NVIM,
  APPROVAL_OPTION_VIEW_DIFF,
  APPROVAL_OPTION_YES,
  APPROVAL_OPTION_YES_SESSION,
  REVIEW_OPTION_APPLY,
  REVIEW_OPTION_BACK,
} from "../prompt-messages.ts";
import { clearPermissionStateCache } from "../permission-rules.ts";

type Handler = (event: any, ctx: any) => any | Promise<any>;

type CommandDef = {
  description?: string;
  handler: (args: string, ctx: any) => Promise<void>;
};

function setupExtension() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, CommandDef>();
  const userMessages: Array<{ message: string; options?: unknown }> = [];

  const pi = {
    on(event: string, fn: Handler) {
      const arr = handlers.get(event) ?? [];
      arr.push(fn);
      handlers.set(event, arr);
    },
    registerCommand(name: string, options: CommandDef) {
      commands.set(name, options);
    },
    sendUserMessage(message: string, options?: unknown) {
      userMessages.push({ message, options });
    },
  } as any;

  permissionGateExtension(pi);

  async function emit(eventName: string, event: any, ctx: any) {
    const arr = handlers.get(eventName) ?? [];
    let last: any;
    for (const fn of arr) {
      last = await fn(event, ctx);
    }
    return last;
  }

  async function runCommand(name: string, args: string, ctx: any) {
    const command = commands.get(name);
    if (!command) throw new Error(`Command not found: ${name}`);
    await command.handler(args, ctx);
  }

  return {
    emit,
    runCommand,
    hasCommand(name: string) {
      return commands.has(name);
    },
    get userMessages() {
      return userMessages;
    },
  };
}

function makeUI(params: {
  selectAnswers?: string[];
  inputAnswers?: string[];
  throwOnSelect?: boolean;
  throwOnInput?: boolean;
  throwOnCustom?: boolean;
  throwOnNotify?: boolean;
}) {
  const {
    selectAnswers = [],
    inputAnswers = [],
    throwOnSelect = false,
    throwOnInput = false,
    throwOnCustom = false,
    throwOnNotify = false,
  } = params;

  const prompts: string[] = [];
  const selectCalls: Array<{ prompt: string; options: string[] }> = [];
  const inputCalls: Array<{ label: string; placeholder?: string }> = [];
  const notifications: Array<{
    message: string;
    level?: "info" | "warning" | "error";
  }> = [];
  let customCalls = 0;
  let notifyCalls = 0;

  return {
    ui: {
      async select(prompt: string, options: string[]) {
        if (throwOnSelect) throw new Error("select failed");
        prompts.push(prompt);
        selectCalls.push({ prompt, options });
        return selectAnswers.shift() ?? "No";
      },
      async input(label: string, placeholder?: string) {
        if (throwOnInput) throw new Error("input failed");
        inputCalls.push({ label, placeholder });
        return inputAnswers.shift() ?? "";
      },
      async custom(factory: any) {
        customCalls++;
        if (throwOnCustom) throw new Error("custom failed");

        let result: any;
        const component = await factory(
          { requestRender() {} },
          {
            fg: (_color: string, text: string) => text,
            bg: (_color: string, text: string) => text,
            bold: (text: string) => text,
          },
          {},
          (value: any) => {
            result = value;
          },
        );

        if (component && typeof component.render === "function") {
          prompts.push(component.render(120).join("\n"));
        }

        const params = component?.params;
        if (params?.prompt && Array.isArray(params.options)) {
          selectCalls.push({ prompt: params.prompt, options: params.options });
          return result ?? { choice: selectAnswers.shift() ?? "No" };
        }

        return result;
      },
      notify(message: string, level?: "info" | "warning" | "error") {
        notifyCalls++;
        notifications.push({ message, level });
        if (throwOnNotify) throw new Error("notify failed");
      },
    },
    get prompts() {
      return prompts;
    },
    get selectCalls() {
      return selectCalls;
    },
    get inputCalls() {
      return inputCalls;
    },
    get notifications() {
      return notifications;
    },
    get customCalls() {
      return customCalls;
    },
    get notifyCalls() {
      return notifyCalls;
    },
  };
}

async function writeJson(path: string, value: unknown) {
  await fs.mkdir(nodePath.dirname(path), { recursive: true });
  await fs.writeFile(path, JSON.stringify(value, null, 2), "utf-8");
}

function initGitRepo(cwd: string) {
  execFileSync("git", ["init"], { cwd, stdio: "ignore" });
}

describe("permission-gate tool_call", () => {
  it("bypasses prompt for always-allow tools", async () => {
    const gate = setupExtension();
    const ui = makeUI({ selectAnswers: ["No"] });

    const res = await gate.emit(
      "tool_call",
      { toolName: "ls", input: { path: "." } },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );

    assert.equal(res, undefined);
    assert.equal(ui.selectCalls.length, 0);
  });

  it("blocks hard-deny read targets like .env", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    const ui = makeUI({ selectAnswers: ["Read once"] });

    const res = await gate.emit(
      "tool_call",
      { toolName: "read", input: { path: ".env" } },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );

    assert.equal(res?.block, true);
    assert.match(String(res?.reason), /hard-deny read policy/i);
    assert.equal(ui.selectCalls.length, 0);
  });

  it("allows read for .env example variants", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    const cwd = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-read-env-example-"));
    const ui = makeUI({});

    const res = await gate.emit(
      "tool_call",
      { toolName: "read", input: { path: ".env.local.example" } },
      { hasUI: true, ui: ui.ui, cwd },
    );

    assert.equal(res, undefined);
    assert.equal(ui.selectCalls.length, 0);
  });

  it("asks for read in operational secret locations", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    const ui = makeUI({ selectAnswers: ["Read once"] });

    const res = await gate.emit(
      "tool_call",
      { toolName: "read", input: { path: ".aws/credentials" } },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );

    assert.equal(res, undefined);
    assert.equal(ui.selectCalls.length, 1);
    assert.deepEqual(ui.selectCalls[0]!.options, ["Read once", "Block"]);
    assert.match(ui.selectCalls[0]!.prompt, /operational secrets directory/i);
  });

  it("asks for read when target is outside cwd", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    const ui = makeUI({ selectAnswers: ["Read once"] });

    const res = await gate.emit(
      "tool_call",
      { toolName: "read", input: { path: "../outside.txt" } },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );

    assert.equal(res, undefined);
    assert.equal(ui.selectCalls.length, 1);
    assert.match(ui.selectCalls[0]!.prompt, /outside current working directory/i);
  });

  it("asks for read when path is gitignored", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    const cwd = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-read-git-"));
    initGitRepo(cwd);
    await fs.writeFile(nodePath.join(cwd, ".gitignore"), "secret.txt\n", "utf-8");
    const ui = makeUI({ selectAnswers: ["Read once"] });

    const res = await gate.emit(
      "tool_call",
      { toolName: "read", input: { path: "secret.txt" } },
      { hasUI: true, ui: ui.ui, cwd },
    );

    assert.equal(res, undefined);
    assert.equal(ui.selectCalls.length, 1);
    assert.match(ui.selectCalls[0]!.prompt, /matches \.gitignore/i);
  });

  it("configured allow does not bypass outside-cwd ask for read", async () => {
    clearPermissionStateCache();
    const cwd = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-read-allow-"));
    await writeJson(nodePath.join(cwd, ".pi", "settings.json"), {
      permissionGate: {
        permissions: {
          allow: ["Read(*)"],
        },
      },
    });

    const gate = setupExtension();
    const ui = makeUI({ selectAnswers: ["Read once"] });
    const res = await gate.emit(
      "tool_call",
      { toolName: "read", input: { path: "../x.txt" } },
      { hasUI: true, ui: ui.ui, cwd },
    );

    assert.equal(res, undefined);
    assert.equal(ui.selectCalls.length, 1);
  });

  it("configured deny escalates read decision to block", async () => {
    clearPermissionStateCache();
    const cwd = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-read-deny-"));
    await writeJson(nodePath.join(cwd, ".pi", "settings.json"), {
      permissionGate: {
        permissions: {
          deny: ["Read(*)"],
        },
      },
    });

    const gate = setupExtension();
    const ui = makeUI({ selectAnswers: ["Read once"] });
    const res = await gate.emit(
      "tool_call",
      { toolName: "read", input: { path: "notes.txt" } },
      { hasUI: true, ui: ui.ui, cwd },
    );

    assert.equal(res?.block, true);
    assert.match(String(res?.reason), /configured read deny rule|Denied by configured rule/i);
    assert.equal(ui.selectCalls.length, 0);
  });

  it("blocks read calls with invalid input", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    const ui = makeUI({});

    const res = await gate.emit(
      "tool_call",
      { toolName: "read", input: {} },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );

    assert.equal(res?.block, true);
    assert.match(String(res?.reason), /invalid read input/i);
  });

  it("hard-deny blocks bash immediately without approval path", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    const ui = makeUI({ selectAnswers: ["Run once"], inputAnswers: ["RUN"] });

    const res = await gate.emit(
      "tool_call",
      { toolName: "bash", input: { command: "rm -rf /" } },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );

    assert.equal(res?.block, true);
    assert.match(String(res?.reason), /hard-deny/i);
    assert.equal(ui.selectCalls.length, 0);
    assert.equal(ui.inputCalls.length, 0);
  });

  it("uses local settings to fully replace global permissions", async () => {
    clearPermissionStateCache();
    const oldHome = process.env.HOME;
    const home = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-home-"));
    const cwd = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-cwd-"));
    process.env.HOME = home;

    try {
      await writeJson(nodePath.join(home, ".pi", "agent", "settings.json"), {
        permissionGate: {
          permissions: {
            deny: ["Bash(echo *)"],
          },
        },
      });

      await writeJson(nodePath.join(cwd, ".pi", "settings.json"), {
        permissionGate: {
          permissions: {
            ask: ["Bash(echo *)"],
          },
        },
      });

      clearPermissionStateCache(cwd);
      const gate = setupExtension();
      const ui = makeUI({ selectAnswers: ["Run once"] });

      const res = await gate.emit(
        "tool_call",
        { toolName: "bash", input: { command: "echo local override" } },
        { hasUI: true, ui: ui.ui, cwd },
      );

      assert.equal(res, undefined);
      assert.equal(ui.selectCalls.length, 1);
      assert.deepEqual(ui.selectCalls[0]!.options, [
        "Run once",
        "Explain command",
        "Block",
      ]);
    } finally {
      process.env.HOME = oldHome;
      clearPermissionStateCache();
    }
  });

  it("enforces deny > ask > allow precedence", async () => {
    clearPermissionStateCache();
    const cwd = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-precedence-"));
    await writeJson(nodePath.join(cwd, ".pi", "settings.json"), {
      permissionGate: {
        permissions: {
          deny: ["Bash(git *)"],
          ask: ["Bash(git *)"],
          allow: ["Bash(git *)"],
        },
      },
    });

    const gate = setupExtension();
    const ui = makeUI({ selectAnswers: ["Run once"] });
    const res = await gate.emit(
      "tool_call",
      { toolName: "bash", input: { command: "git status" } },
      { hasUI: true, ui: ui.ui, cwd },
    );

    assert.equal(res?.block, true);
    assert.match(String(res?.reason), /Denied by configured rule/i);
    assert.equal(ui.selectCalls.length, 0);
  });

  it("ask rule uses simple one-step confirmation when not high-risk", async () => {
    clearPermissionStateCache();
    const cwd = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-ask-"));
    await writeJson(nodePath.join(cwd, ".pi", "settings.json"), {
      permissionGate: {
        permissions: {
          ask: ["Bash(echo *)"],
        },
      },
    });

    const gate = setupExtension();
    const ui = makeUI({ selectAnswers: ["Run once"] });

    const res = await gate.emit(
      "tool_call",
      { toolName: "bash", input: { command: "echo safe" } },
      { hasUI: true, ui: ui.ui, cwd },
    );

    assert.equal(res, undefined);
    assert.equal(ui.selectCalls.length, 1);
    assert.equal(ui.inputCalls.length, 0);
    assert.match(ui.prompts[0]!, /Run this command once\?/i);
  });

  it("high-risk bash requires typed RUN confirmation", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    const ui = makeUI({
      selectAnswers: ["Run high-risk once"],
      inputAnswers: ["RUN"],
    });

    const res = await gate.emit(
      "tool_call",
      { toolName: "bash", input: { command: "sudo echo hi" } },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );

    assert.equal(res, undefined);
    assert.equal(ui.selectCalls.length, 1);
    assert.deepEqual(ui.selectCalls[0]!.options, [
      "Run high-risk once",
      "Explain command",
      "Block",
    ]);
    assert.equal(ui.inputCalls.length, 1);
    assert.equal(ui.inputCalls[0]!.label, "Type RUN to confirm");
  });

  it("blocks when high-risk typed confirmation is not RUN/run", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    const ui = makeUI({
      selectAnswers: ["Run high-risk once"],
      inputAnswers: ["yes"],
    });

    const res = await gate.emit(
      "tool_call",
      { toolName: "bash", input: { command: "sudo echo hi" } },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );

    assert.equal(res?.block, true);
    assert.match(String(res?.reason), /high-risk confirmation failed/i);
  });

  it("allow rule does not bypass high-risk confirmation", async () => {
    clearPermissionStateCache();
    const cwd = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-allow-risk-"));
    await writeJson(nodePath.join(cwd, ".pi", "settings.json"), {
      permissionGate: {
        permissions: {
          allow: ["Bash(sudo *)"],
        },
      },
    });

    const gate = setupExtension();
    const ui = makeUI({
      selectAnswers: ["Run high-risk once"],
      inputAnswers: ["run"],
    });

    const res = await gate.emit(
      "tool_call",
      { toolName: "bash", input: { command: "sudo ls" } },
      { hasUI: true, ui: ui.ui, cwd },
    );

    assert.equal(res, undefined);
    assert.equal(ui.selectCalls.length, 1);
    assert.equal(ui.inputCalls.length, 1);
  });

  it("matches composed bash commands by segment", async () => {
    clearPermissionStateCache();
    const cwd = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-segment-"));
    await writeJson(nodePath.join(cwd, ".pi", "settings.json"), {
      permissionGate: {
        permissions: {
          deny: ["Bash(git push *)"],
        },
      },
    });

    const gate = setupExtension();
    const ui = makeUI({ selectAnswers: ["Run once"] });
    const res = await gate.emit(
      "tool_call",
      {
        toolName: "bash",
        input: { command: "echo ok && git push origin main" },
      },
      { hasUI: true, ui: ui.ui, cwd },
    );

    assert.equal(res?.block, true);
    assert.match(String(res?.reason), /Denied by configured rule/i);
    assert.equal(ui.selectCalls.length, 0);
  });

  it("registers /pgate and executes status/test/reload/clear-session", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    assert.equal(gate.hasCommand("pgate"), true);

    const cwd = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-command-"));
    await writeJson(nodePath.join(cwd, ".pi", "settings.json"), {
      permissionGate: {
        permissions: {
          ask: ["Bash(git push *)"],
        },
      },
    });

    const ui = makeUI({});
    const cmdCtx = { cwd, ui: ui.ui };

    await gate.runCommand("pgate", "status", cmdCtx);
    await gate.runCommand("pgate", "test Bash(git push origin main)", cmdCtx);
    await gate.runCommand("pgate", "test Read(.env)", cmdCtx);
    await gate.runCommand("pgate", "reload", cmdCtx);
    await gate.runCommand("pgate", "clear-session", cmdCtx);

    assert.equal(ui.notifications.length, 5);
    assert.match(ui.notifications[0]!.message, /permission-gate status/i);
    assert.match(ui.notifications[1]!.message, /pgate test => tool=bash, action=ask/i);
    assert.match(ui.notifications[2]!.message, /pgate test => tool=read, action=deny\(hard-deny\)/i);
    assert.match(ui.notifications[3]!.message, /permission-gate reloaded/i);
    assert.match(ui.notifications[4]!.message, /session allow-list cleared/i);
  });

  it("uses personal repo trust for YOLO and keeps manual overrides session-scoped", async (t) => {
    const fixture = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-trust-"));
    const oldHome = process.env.HOME;
    t.after(async () => {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      clearPermissionStateCache();
      await fs.rm(fixture, { recursive: true, force: true });
    });
    process.env.HOME = nodePath.join(fixture, "home");

    const repo = nodePath.join(fixture, "repo");
    const cwd = nodePath.join(repo, "subdirectory");
    await fs.mkdir(cwd, { recursive: true });
    initGitRepo(repo);
    const root = await fs.realpath(repo);
    const trustFile = nodePath.join(process.env.HOME, ".pi", "agent", "permission-gate-trust.json");
    await writeJson(nodePath.join(cwd, ".pi", "settings.json"), {
      permissionGate: { trustedRepos: [root] },
    });
    await writeJson(nodePath.join(cwd, ".pi", "permission-gate-trust.json"), [root]);

    const ui = makeUI({});
    const ctx = { cwd, hasUI: false, ui: ui.ui };
    const readSecret = { toolName: "read", input: { path: ".env" } };
    const gate = setupExtension();
    await gate.emit("session_start", {}, ctx);
    assert.match((await gate.emit("tool_call", readSecret, ctx))?.reason, /hard-deny/);
    await gate.runCommand("pgate", "disable", ctx);
    assert.equal(await gate.emit("tool_call", readSecret, ctx), undefined);
    await assert.rejects(fs.access(trustFile), { code: "ENOENT" });

    await gate.runCommand("pgate", "trust", ctx);
    assert.deepEqual(JSON.parse(await fs.readFile(trustFile, "utf8")), [root]);
    const restarted = setupExtension();
    await restarted.emit("session_start", {}, ctx);
    await restarted.runCommand("pgate", "status", ctx);
    assert.match(ui.notifications.at(-1)!.message, /enabled=false, mode=YOLO \(trusted repo\)/);
    assert.equal(await restarted.emit("tool_call", readSecret, ctx), undefined);

    await restarted.runCommand("pgate", "enable", ctx);
    await restarted.runCommand("pgate", "status", ctx);
    assert.match(ui.notifications.at(-1)!.message, /enabled=true, mode=Enabled \(session override\)/);
    assert.match((await restarted.emit("tool_call", readSecret, ctx))?.reason, /hard-deny/);
    assert.deepEqual(JSON.parse(await fs.readFile(trustFile, "utf8")), [root]);
    await restarted.emit("session_start", {}, ctx);
    assert.equal(await restarted.emit("tool_call", readSecret, ctx), undefined);

    const nested = nodePath.join(repo, "nested");
    await fs.mkdir(nested);
    initGitRepo(nested);
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Test"], { cwd: repo, stdio: "ignore" });
    const worktree = nodePath.join(fixture, "worktree");
    execFileSync("git", ["worktree", "add", "--detach", worktree], { cwd: repo, stdio: "ignore" });
    for (const otherCwd of [nested, worktree, fixture]) {
      const other = { ...ctx, cwd: otherCwd };
      await gate.emit("session_start", {}, other);
      assert.match((await gate.emit("tool_call", readSecret, other))?.reason, /hard-deny/);
    }

    await restarted.runCommand("pgate", "untrust", ctx);
    assert.deepEqual(JSON.parse(await fs.readFile(trustFile, "utf8")), []);
    assert.match((await restarted.emit("tool_call", readSecret, ctx))?.reason, /hard-deny/);

    await fs.writeFile(trustFile, "not JSON");
    await restarted.emit("session_start", {}, ctx);
    await restarted.runCommand("pgate", "trust", ctx);
    assert.equal(ui.notifications.at(-1)!.level, "error");
    assert.equal(await fs.readFile(trustFile, "utf8"), "not JSON");
    assert.match((await restarted.emit("tool_call", readSecret, ctx))?.reason, /hard-deny/);
  });

  it("/pgate reload keeps session allow-list, /pgate clear-session clears it", async () => {
    clearPermissionStateCache();
    const gate = setupExtension();
    const ui = makeUI({
      selectAnswers: ["Yes, always this session", "Yes"],
    });

    const first = await gate.emit(
      "tool_call",
      { toolName: "write", input: { path: "a", content: "b" } },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );
    assert.equal(first, undefined);
    assert.equal(ui.selectCalls.length, 1);

    await gate.runCommand("pgate", "reload", { cwd: process.cwd(), ui: ui.ui });

    const second = await gate.emit(
      "tool_call",
      { toolName: "write", input: { path: "a", content: "c" } },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );
    assert.equal(second, undefined);
    assert.equal(ui.selectCalls.length, 1);

    await gate.runCommand("pgate", "clear-session", {
      cwd: process.cwd(),
      ui: ui.ui,
    });

    const third = await gate.emit(
      "tool_call",
      { toolName: "write", input: { path: "a", content: "d" } },
      { hasUI: true, ui: ui.ui, cwd: process.cwd() },
    );
    assert.equal(third, undefined);
    assert.equal(ui.selectCalls.length, 2);
  });

  it("keeps existing write diff preview flow unchanged", async () => {
    const gate = setupExtension();
    const tmp = await fs.mkdtemp(nodePath.join(os.tmpdir(), "pg-flow-write-"));
    const ui = makeUI({ selectAnswers: ["View diff", "Yes"] });

    const res = await gate.emit(
      "tool_call",
      {
        toolName: "write",
        input: { path: "new.txt", content: "hello\nworld\n" },
      },
      { hasUI: true, ui: ui.ui, cwd: tmp },
    );

    assert.equal(res, undefined);
    assert.equal(ui.selectCalls.length, 2);
    assert.deepEqual(ui.selectCalls[0]!.options, [
      APPROVAL_OPTION_YES,
      APPROVAL_OPTION_VIEW_DIFF,
      APPROVAL_OPTION_REVIEW_NVIM,
      APPROVAL_OPTION_YES_SESSION,
      APPROVAL_OPTION_NO,
    ]);
  });

  it("keeps existing edit review-in-neovim flow unchanged", async () => {
    const gate = setupExtension();
    const tmp = await fs.mkdtemp(
      nodePath.join(os.tmpdir(), "pg-nvim-back-flow-"),
    );
    const ui = makeUI({
      selectAnswers: ["Review in Neovim", "Back to approval menu", "No"],
    });

    const res = await gate.emit(
      "tool_call",
      {
        toolName: "write",
        input: { path: "file.txt", content: "hello\n" },
      },
      {
        hasUI: true,
        ui: ui.ui,
        cwd: tmp,
        neovimReviewAdapters: {
          spawnNvim: async (args: string[]) => {
            await fs.writeFile(args[2]!, "hello reviewed\n", "utf-8");
            return { ok: true };
          },
        },
      },
    );

    assert.equal(res?.block, true);
    assert.deepEqual(ui.selectCalls[1]!.options, [
      REVIEW_OPTION_APPLY,
      REVIEW_OPTION_BACK,
    ]);
  });

  it("blocks if no UI is available for non-auto-allowed tools", async () => {
    const gate = setupExtension();
    const res = await gate.emit(
      "tool_call",
      { toolName: "write", input: { path: "x", content: "y" } },
      { hasUI: false },
    );

    assert.equal(res?.block, true);
    assert.match(String(res?.reason), /no UI available/i);
  });

  it("warms up once on session_start and notify errors are best-effort", async () => {
    const gate = setupExtension();
    const ui = makeUI({ throwOnNotify: true });

    await gate.emit("session_start", {}, { hasUI: true, ui: ui.ui });
    await gate.emit("session_start", {}, { hasUI: true, ui: ui.ui });

    assert.ok(ui.notifyCalls <= 1);
  });
});
