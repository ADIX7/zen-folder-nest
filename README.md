# Zen Folder Nest

A [Sine](https://github.com/CosmoCreeper/Sine) mod for named, nested folders in Zen's native **unpinned** tab list. The mod does not create Zen Favorites or pin tabs.

## Usage

- Right-click an unpinned tab and choose **New Unpinned Folder…**. The tab becomes the first item in the folder.
- Click the folder header to collapse or expand it. Right-click it to make a subfolder, rename it, or remove it without closing its tabs.
- Drag one tab or a folder at a time. Drop on the center of a folder to put it inside. Drop at a row's top or bottom edge to place it beside that row. To take a tab out of a folder, drop it above a top-level folder or beside a top-level tab.
- A link opened from a tab in a folder joins that folder at the same level. Links opened elsewhere do not create children.
- Right-click an unpinned tab and choose **Organize Tab with AI** to move just that tab into a matching manual folder. A spinner around its favicon shows progress. If there is no clear match, the mod names and creates a top-level folder. Native tab groups, other workspaces, and private windows are excluded.

Folders are stored with the window's session data and scoped to one Zen workspace. Restore the previous session to reopen its folders. Empty folders are supported. Moving a tree between windows or workspaces, multi-tab drops, and native tab groups are outside the mod's scope.

## Installation and compatibility

In Sine’s custom mod installer, paste `https://github.com/ADIX7/zen-folder-nest`. Sine installs from GitHub, so it won’t pick up unpushed local changes.

This mod requires Sine's browser-chrome JavaScript loader, not the official CSS-only Zen Mods store. For direct GitHub installs, Sine requires **Allow unofficial JavaScript**. Only enable it for code you trust, and restart Zen after installation. Don't run this mod alongside the original Tree Style Tabs mod: they use the same browser hooks and preferences.

**Organize Tab with AI** requires `browser.ml.enable` in `about:config`. Zen’s ML engine may download Mozilla’s models on first use; inference runs on-device using tab titles, hostnames, and manual folder names. Tidy Tabs is not required.

Targets the current Zen `moz-src:///browser/components/sessionstore/SessionStore.sys.mjs` layout. To diagnose loading, enable `zen.tree-tabs.debug` and look for `[ztt] initialised manual folders` in the Browser Console.

## Credits

Based on [Tree Style Tabs](https://github.com/hodgea/zen-tree-tabs) by [hodgea](https://github.com/hodgea).
