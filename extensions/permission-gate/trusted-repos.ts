import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

export type GateState = {
  mode: "default" | "trusted" | "enabled" | "disabled";
};

export function isGateEnabled(state: GateState) {
  return state.mode === "default" || state.mode === "enabled";
}

export function findRepoRoot(cwd: string): string | undefined {
  try {
    const directory = fs.realpathSync(cwd);
    let candidate = directory;
    while (!fs.existsSync(nodePath.join(candidate, ".git"))) {
      const parent = nodePath.dirname(candidate);
      if (parent === candidate) return undefined;
      candidate = parent;
    }

    // Repository discovery must not be redirected by inherited Git overrides.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: directory,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).replace(/\r?\n$/, "");
    return fs.realpathSync(root) === candidate ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function trustFilePath() {
  return nodePath.join(homedir(), ".pi", "agent", "permission-gate-trust.json");
}

function readTrustedRepos(path: string): string[] {
  let content: string;
  try {
    content = fs.readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const entries: unknown = JSON.parse(content);
  if (!Array.isArray(entries) || !entries.every(
    (entry) => typeof entry === "string" && nodePath.isAbsolute(entry),
  )) {
    throw new Error("Expected a JSON array of absolute repository paths.");
  }
  return entries;
}

export function isTrustedRepo(root: string) {
  return readTrustedRepos(trustFilePath()).includes(root);
}

export function setRepoTrust(root: string, trusted: boolean) {
  const path = trustFilePath();
  const entries = new Set(readTrustedRepos(path));
  if (entries.has(root) === trusted) return;
  if (trusted) entries.add(root);
  else entries.delete(root);

  fs.mkdirSync(nodePath.dirname(path), { recursive: true, mode: 0o700 });
  const temporaryDirectory = fs.mkdtempSync(`${path}.`);
  try {
    const temporaryFile = nodePath.join(temporaryDirectory, "trust.json");
    fs.writeFileSync(temporaryFile, `${JSON.stringify([...entries].sort(), null, 2)}\n`, {
      mode: 0o600,
    });
    fs.renameSync(temporaryFile, path);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
