# Pi 1.6.0 Upgrade Summary

## Result

Upgraded the root and seven extension package manifests and lockfiles from Pi 1.5.2 to 1.6.0, then upgraded the NVM-managed global Pi installation after local validation. Host-provided peer dependency ranges were left unchanged. Third-party Pi packages and user settings were not updated.

```bash
npm install -g --ignore-scripts --no-fund --no-audit @earendil-works/pi-coding-agent@1.6.0
```

## Compatibility review

The [Pi 1.6.0 release notes](https://github.com/earendil-works/pi/releases/tag/v1.6.0) describe a breaking TUI change: `render()` now returns `readonly string[]`, and components may reuse a cached array. The context view, Gemini CLI doctor panel, and todo manager needed type changes to accept or return those arrays as read-only. None of the three modifies the returned lines, so no copies or behavior changes were needed.

The configured default remains `openai-codex-work/gpt-6-luna`. GPT-6.2 Astra and Sol were visible in both Codex catalogs during the offline checks. The legacy Gemini patch was not applied.

## Verification

- All 171 tests passed: editor 29, Gemini CLI 19, Codex Work 5, permission gate 64, planning 48, usage 4, Vertex Anthropic 1, and Vertex MaaS 1.
- Root and all seven extension TypeScript checks passed. ESLint reported the same four pre-existing warnings and no errors.
- Offline RPC with the normal configuration passed against both the local and global 1.6.0 binaries: 46 unique commands, matching model catalogs, successful session replacement, no extension errors, and clean shutdown.
- Offline pseudo-terminal smoke checks opened and closed `/context`, a populated `/todos`, and `/gemini-cli-doctor` with both binaries. The checks used temporary working directories and profiles, and did not use Gemini's `--live` option.

No live inference, provider authentication refresh, or manual visual TUI review was performed.

## Rollback

A private snapshot of configuration files and extension symlinks was saved before global installation at `~/.local/state/pi-backups/pi-1.5.2-before-1.6.0-20261125T131924Z`. The snapshot excludes the auth store and session history.

To reinstall the previous global runtime:

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.5.2
```

Start a new Pi process to use the installed runtime. `/reload` does not replace the runtime in a running process.
