# Zen Folder Nest

Sine mod for manual, nestable folders in Zen Browser's native unpinned tab list. This repository is the source of truth; an installed Sine copy is for testing, not version control.

## Project layout

- `zen-tree-tabs.uc.js` — browser-chrome script: folder UI, drag-and-drop, and SessionStore persistence.
- `userChrome.css` — native-looking folder rows, open/closed icons, indentation, and drop indicators.
- `theme.json` and `preferences.json` — Sine manifest and preferences.
- `tests/order-tab.test.cjs` — tests for local AI tab organization.
- `README.md` — installation, usage, and limitations.

## Behavior to preserve

- Manage ordinary unpinned tabs only. Leave Zen's Favorites, Essentials, native groups, and split views alone. Do not pin or unpin tabs.
- Folders are scoped to one workspace in one window. Create them manually or through an explicit **Organize Tab with AI** action. Links opened from a tab inside a folder join it as siblings; do not auto-create child tabs.
- Persist folder names, nesting, order, and collapse state with the window session, including empty folders. Removing a folder must not close tabs. Reject drops that would create a cycle.
- Use Zen's existing colors and workspace background. Keep icons readable in light and dark themes.
- Keep privileged code limited to tab organization. Do not add direct network requests or telemetry. AI inference is on-device; Zen's ML engine may download models on first use.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/) with a [Gitmoji](https://gitmoji.dev/) immediately after the prefix, keeping the prefix first for tooling. Examples: `feat: ✨ add folder search` and `fix: 🐛 preserve folder order on restore`.

## Verification

Run from this repository:

```sh
node --check zen-tree-tabs.uc.js
node --test tests/*.test.cjs
jq empty theme.json preferences.json
git diff --check
```

For behavior changes, test in a disposable Zen profile: create and nest folders, drag tabs and folders in and out, collapse and expand, and restore the session after restarting. Check that Favorites and Essentials stay unchanged. Record the Zen version tested; browser internals can change between releases. Do not modify or restart the user's live profile without asking.
