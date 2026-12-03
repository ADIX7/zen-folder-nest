const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const source = readFileSync(`${__dirname}/../zen-tree-tabs.uc.js`, "utf8");

function fixture({ items = {}, embed, name = "Gardening", ml = true, pinned = false } = {}) {
  const menu = () => ({
    children: [], events: {},
    append(item) { this.children.push(item); },
    remove() {},
    addEventListener(type, callback) { this.events[type] = callback; },
    setAttribute(key, value) { this[key] = value; },
  });
  const elements = { tabContextMenu: menu(), mainPopupSet: menu() };
  const window = menu();
  const strip = { children: [], getAttribute: () => "main" };
  const uri = { spec: "https://example.test/roses?private=1", displayHost: "example.test", schemeIs: scheme => scheme === "https" };
  const attrs = new Map();
  const tab = {
    parentElement: strip, label: "Growing Roses", pinned, linkedBrowser: { currentURI: uri },
    hasAttribute: key => attrs.has(key),
    setAttribute: (key, value) => attrs.set(key, value),
    removeAttribute: key => attrs.delete(key),
  };
  strip.children.push(tab);
  let saved = JSON.stringify({ main: { items, order: Object.keys(items) } });
  let saves = 0;
  let uuid = 0;
  const alerts = [];
  const calls = [];
  const SessionStore = {
    getCustomWindowValue: () => saved,
    getCustomTabValue: () => "tab",
    setCustomTabValue() {},
    setCustomWindowValue(_window, _key, value) { saved = value; saves++; },
  };
  const createEngine = async ({ taskName }) => ({
    async run({ args }) {
      calls.push({ taskName, args });
      if (taskName === "feature-extraction") return embed(args[0]);
      return [{ generated_text: name }];
    },
  });
  runInNewContext(source, {
    ChromeUtils: { importESModule: path => path.includes("SessionStore") ? { SessionStore } : { createEngine } },
    Services: {
      prefs: { getBoolPref: (key, fallback) => key === "browser.ml.enable" ? ml : fallback, addObserver() {}, removeObserver() {} },
      uuid: { generateUUID: () => `new-${++uuid}` },
      prompt: { alert: (...args) => alerts.push(args[2]) },
    },
    document: { createXULElement: menu, getElementById: id => elements[id] },
    window: Object.assign(window, { requestAnimationFrame: () => 1, cancelAnimationFrame() {} }),
    gBrowser: { isTab: item => item === tab, tabs: [] },
    gBrowserInit: { delayedStartupFinished: true },
    gZenWorkspaces: { activeWorkspaceElement: { tabsContainer: strip } },
    PrivateBrowsingUtils: { isWindowPrivate: () => false },
    TabContextMenu: { contextTab: tab },
    AbortController, setTimeout, clearTimeout, console: { error() {} },
  });
  const action = elements.tabContextMenu.children.find(item => item.id === "ztt-order-tab");
  return {
    order: action.events.command,
    refreshMenu: elements.tabContextMenu.events.popupshowing,
    action, alerts, calls, uri,
    busy: () => tab.hasAttribute("ztt-ordering"),
    destroy: () => window.gZenTreeTabs.destroy(),
    state: () => JSON.parse(saved).main,
    saves: () => saves,
  };
}

const folder = (name, parent = null, collapsed = false) => ({ folder: true, name, parent, collapsed });

test("creates a root folder immediately and doesn't send the URL path or query to AI", async () => {
  const f = fixture();
  assert.equal(f.action.label, "Organize Tab with AI");
  const order = f.order();
  assert.equal(f.busy(), true);
  await order;
  assert.equal(f.busy(), false);
  assert.deepEqual(f.state(), {
    items: { tab: { parent: "new-1" }, "new-1": folder("Gardening") },
    order: ["new-1", "tab"],
  });
  assert.match(f.calls[0].args[0], /\nGrowing Roses — example\.test$/);
  assert.equal(f.alerts.length, 0);
});

test("matches an existing nested folder and no-ops when already there", async () => {
  const f = fixture({
    items: { root: folder("Hobbies"), nested: folder("Gardening", "root") },
    embed: () => ({ output: { dims: [3, 2], data: new Float32Array([1, 0, 0, 1, 1, 0]) } }),
  });
  await f.order();
  assert.equal(f.calls[0].args[0][2], "Hobbies > Gardening");
  assert.deepEqual(f.state().items.tab, { parent: "nested" });
  assert.equal(f.state().items["new-1"], undefined);
  await f.order();
  assert.equal(f.saves(), 1);
});

test("names a new folder instead of choosing between tied matches", async () => {
  const f = fixture({ items: { a: folder("Outdoors"), b: folder("Plants") }, embed: () => [[1, 0], [1, 0], [1, 0]] });
  await f.order();
  assert.equal(f.state().items.tab.parent, "new-1");
  assert.equal(f.state().items["new-1"].name, "Gardening");
});

test("reuses an existing root folder when the generated name matches", async () => {
  const f = fixture({ items: { a: folder("gardening") }, embed: () => [[1, 0], [0, 1]] });
  await f.order();
  assert.deepEqual(f.state().items, { a: folder("gardening"), tab: { parent: "a" } });
});

test("an inference failure doesn't write folder state", async () => {
  const f = fixture({ items: { a: folder("Outdoors") }, embed: () => { throw new Error("offline"); } });
  await f.order();
  assert.equal(f.saves(), 0);
  assert.equal(f.alerts.length, 1);
  assert.equal(f.busy(), false);
});

test("ignores a second request and aborts a pending move after navigation", async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const f = fixture({ items: { a: folder("Gardening") }, embed: () => pending });
  const first = f.order();
  f.refreshMenu();
  assert.equal(f.action.disabled, true);
  await f.order();
  f.uri.spec = "https://example.test/new-page";
  finish([[1, 0], [1, 0]]);
  await first;
  assert.equal(f.calls.length, 1);
  assert.equal(f.saves(), 0);
  assert.equal(f.busy(), false);
});

test("clears the spinner on unload before inference finishes", async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const f = fixture({ items: { a: folder("Gardening") }, embed: () => pending });
  const order = f.order();
  assert.equal(f.busy(), true);
  f.destroy();
  assert.equal(f.busy(), false);
  finish([[1, 0], [1, 0]]);
  await order;
  assert.equal(f.saves(), 0);
});

test("prompts for the local AI preference without running models; pinned tabs stay excluded", async () => {
  const f = fixture({ ml: false });
  await f.order();
  assert.match(f.alerts[0], /browser\.ml\.enable/);
  assert.equal(f.calls.length, 0);
  const pinned = fixture({ pinned: true });
  pinned.refreshMenu();
  await pinned.order();
  assert.equal(pinned.action.hidden, true);
  assert.equal(pinned.calls.length, 0);
});
