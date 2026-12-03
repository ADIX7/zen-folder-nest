// Manual folders for Zen's unpinned tabs. Never change a tab's native pin or group state.
(() => {
  const { SessionStore } = ChromeUtils.importESModule(
    "moz-src:///browser/components/sessionstore/SessionStore.sys.mjs"
  );
  const PREF = "zen.tree-tabs.";
  const STATE_KEY = "ztt-folders-v1";
  const TAB_ID = "ztt-id";
  const TAB_DRAG = "application/x-moz-tabbrowser-tab";
  const FOLDER_DRAG = "application/x-ztt-folder";
  const uuid = () => Services.uuid.generateUUID().toString();
  const childrenOf = (state, parent) => state.order.filter(id => state.items[id]?.parent === parent);

  const ORDER_LABEL = "Organize Tab with AI";
  const ORDERING_ATTR = "ztt-ordering";
  const MATCH_THRESHOLD = 0.68;
  const MATCH_MARGIN = 0.04;
  const AI_TIMEOUT = 120_000;

  function tabTopic(tab) {
    const title = tab.label?.replace(/\s+/g, " ").trim().slice(0, 180);
    const uri = tab.linkedBrowser?.currentURI;
    const host = uri?.schemeIs("https") || uri?.schemeIs("http") ? uri.displayHost : "";
    return [title, host].filter(Boolean).join(" — ");
  }

  function embeddingRows(result, count) {
    const output = result?.output ?? result;
    let rows = output;
    const { data, dims } = output ?? {};
    if (dims?.length === 2 && dims[0] === count && dims[1] > 0 && data?.length === count * dims[1]) {
      rows = Array.from({ length: count }, (_, i) => data.slice(i * dims[1], (i + 1) * dims[1]));
    }
    if (count === 1 && (typeof rows?.[0] === "number" || dims?.length === 1)) rows = [data ?? rows];
    if (!Array.isArray(rows) || rows.length !== count) throw new Error("Unexpected embeddings");
    const vectors = rows.map(row => {
      let values = row?.embedding ?? row?.data ?? row;
      if (values?.length === 1 && typeof values[0] !== "number") values = values[0];
      const vector = Array.from(values ?? []);
      const norm = Math.hypot(...vector);
      if (!vector.every(Number.isFinite) || !Number.isFinite(norm) || norm === 0) {
        throw new Error("Invalid embedding");
      }
      return vector.map(value => value / norm);
    });
    if (vectors.some(vector => vector.length !== vectors[0].length)) throw new Error("Mismatched embeddings");
    return vectors;
  }

  class TabOrderAI {
    #engines = new Map();

    async #run(taskName, modelId, args, options) {
      const { createEngine } = ChromeUtils.importESModule("chrome://global/content/ml/EngineProcess.sys.mjs");
      if (!this.#engines.has(taskName)) {
        this.#engines.set(taskName, createEngine({ taskName, modelId, modelHub: "huggingface", engineId: `ztt-${taskName}` }));
      }
      let timer;
      try {
        const run = this.#engines.get(taskName).then(engine => engine.run({ args, options }));
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Local AI timed out")), AI_TIMEOUT);
        });
        return await Promise.race([run, timeout]);
      } catch (error) {
        this.#engines.delete(taskName);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }

    async match(topic, folders) {
      if (!folders.length) return null;
      const texts = [topic, ...folders.map(folder => folder.text)];
      const result = await this.#run("feature-extraction", "Mozilla/smart-tab-embedding", [texts], {
        pooling: "mean", normalize: true,
      });
      const [source, ...vectors] = embeddingRows(result, texts.length);
      const ranked = vectors.map((vector, i) => ({
        id: folders[i].id,
        score: vector.reduce((sum, value, j) => sum + value * source[j], 0),
      })).sort((a, b) => b.score - a.score);
      const [best, second] = ranked;
      if (best.score < MATCH_THRESHOLD || (second && best.score - second.score < MATCH_MARGIN)) return null;
      return best.id;
    }

    async name(topic) {
      const input = `Topic from keywords: titles: \n${topic}`;
      const result = await this.#run("text2text-generation", "Mozilla/smart-tab-topic", [input], { max_new_tokens: 12 });
      const raw = (result?.output ?? result)?.[0]?.generated_text;
      const name = raw?.split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 64).trim();
      if (!name || !/[\p{L}\p{N}]/u.test(name)) throw new Error("No usable folder name");
      return name;
    }
  }

  class ZenTreeTabs {
    #listeners = new AbortController();
    #headers = new Map();
    #ids = new WeakMap();
    #states = {};
    #frame = 0;
    #dropRow = null;
    #drag = null;
    #folderMenu;
    #newFolder;
    #orderTabItem;
    #orderAI = new TabOrderAI();
    #orderingTab = null;
    #revision = 0;

    constructor() {
      try {
        this.#states = JSON.parse(SessionStore.getCustomWindowValue(window, STATE_KEY) || "{}");
      } catch (error) {
        console.error("[ztt] Could not restore folders", error);
      }
      this.#setupMenus();
      Services.prefs.addObserver(`${PREF}enabled`, this.#prefChanged);
      this.#on(window, "TabOpen", event => this.#onOpen(event.target));
      for (const event of ["TabClose", "TabMove", "TabPinned", "TabUnpinned", "SSTabRestoring", "ZenWorkspacesUIUpdate"]) {
        this.#on(window, event, () => this.#schedule());
      }
      this.#on(window, "TabSelect", event => this.#reveal(event.target));
      this.#on(window, "dragover", event => this.#onDrop(event, false), true);
      this.#on(window, "drop", event => this.#onDrop(event, true), true);
      this.#on(window, "dragend", () => this.#clearDrag(), true);
      this.#on(window, "dragleave", event => {
        if (!event.relatedTarget || !this.#strip()?.contains(event.relatedTarget)) this.#clearDropRow();
      }, true);
      this.#on(window, "unload", () => this.destroy());
      this.#schedule();
      if (Services.prefs.getBoolPref("zen.tree-tabs.debug", false)) {
        console.log("[ztt] initialised manual folders");
      }
    }

    get enabled() {
      return Services.prefs.getBoolPref(`${PREF}enabled`, true);
    }

    #prefChanged = () => this.#schedule();

    #on(target, type, listener, capture = false) {
      target.addEventListener(type, listener, { capture, signal: this.#listeners.signal });
    }

    #strip() {
      return gZenWorkspaces.activeWorkspaceElement?.tabsContainer;
    }

    #eligible(tab, strip = this.#strip()) {
      return !!strip && !!tab && gBrowser.isTab(tab) && tab.parentElement === strip &&
        !tab.pinned && !tab.closing && !tab.hasAttribute("zen-empty-tab") &&
        !tab.hasAttribute("zen-glance-tab");
    }

    #state(strip = this.#strip()) {
      if (!strip) return null;
      const workspace = strip.getAttribute("zen-workspace-id") || gZenWorkspaces.activeWorkspace;
      return this.#states[workspace] ??= { items: {}, order: [] };
    }

    #id(tab) {
      if (!this.#ids.has(tab)) {
        const id = SessionStore.getCustomTabValue(tab, TAB_ID) || uuid();
        this.#ids.set(tab, id);
        SessionStore.setCustomTabValue(tab, TAB_ID, id);
      }
      return this.#ids.get(tab);
    }

    #save() {
      this.#revision++;
      SessionStore.setCustomWindowValue(window, STATE_KEY, JSON.stringify(this.#states));
      this.#schedule();
    }

    #schedule() {
      if (this.#frame) return;
      this.#frame = window.requestAnimationFrame(() => {
        this.#frame = 0;
        this.#render();
      });
    }

    #onOpen(tab) {
      const opener = tab.openerTab;
      if (!opener || !this.enabled) return;
      Services.tm.dispatchToMainThread(() => {
        const strip = this.#strip();
        if (this.#listeners.signal.aborted || !this.#eligible(tab, strip) || !this.#eligible(opener, strip)) return;
        const state = this.#state(strip);
        const openerId = this.#ids.get(opener) || SessionStore.getCustomTabValue(opener, TAB_ID);
        const parent = state.items[openerId]?.parent;
        if (!parent || !state.items[parent]?.folder) return;
        const id = this.#id(tab);
        state.items[id] = { parent };
        this.#insert(state, id, openerId, "after");
        if (tab.selected) this.#reveal(tab);
        this.#save();
      });
    }

    #reveal(tab) {
      if (!this.enabled || !this.#eligible(tab)) return;
      const state = this.#state();
      if (this.#expandAncestors(state, state.items[this.#ids.get(tab)]?.parent)) this.#save();
    }

    #expandAncestors(state, folder) {
      let changed = false;
      while (state.items[folder]?.folder) {
        const item = state.items[folder];
        if (item.collapsed) {
          item.collapsed = false;
          changed = true;
        }
        folder = item.parent;
      }
      return changed;
    }

    // Seed untracked tabs in native order, preserving the position of existing folder rows.
    #collect(strip, state) {
      const tabs = new Map();
      let previous = null;
      for (const tab of strip.children) {
        if (!this.#eligible(tab, strip)) continue;
        let id = this.#id(tab);
        if (tabs.has(id)) {
          // Duplicate Tab can copy the source's custom session values.
          id = uuid();
          this.#ids.set(tab, id);
          SessionStore.setCustomTabValue(tab, TAB_ID, id);
        }
        tabs.set(id, tab);
        if (!state.items[id]) {
          state.items[id] = { parent: null };
          this.#insert(state, id, previous, previous ? "after" : "start");
        }
        if (state.items[id].parent === null) previous = id;
      }
      return tabs;
    }

    #rows(state, tabs) {
      const siblings = new Map();
      for (const id of state.order) {
        const item = state.items[id];
        if (!item || !(item.folder || tabs.has(id))) continue;
        const parent = state.items[item.parent]?.folder ? item.parent : null;
        if (!siblings.has(parent)) siblings.set(parent, []);
        siblings.get(parent).push(id);
      }
      const rows = [];
      const visit = (parent, depth, hidden) => {
        for (const id of siblings.get(parent) ?? []) {
          const item = state.items[id];
          rows.push({ id, item, depth, hidden });
          if (item.folder) visit(id, depth + 1, hidden || item.collapsed);
        }
      };
      visit(null, 0, false);
      return rows;
    }

    #render() {
      const strip = this.#strip();
      const state = this.#state(strip);
      const active = this.enabled && state && !PrivateBrowsingUtils.isWindowPrivate(window);
      for (const tab of gBrowser.tabs) {
        if (tab.hasAttribute("ztt-folder-member") && (!active || !this.#eligible(tab, strip))) {
          this.#clearTab(tab);
        }
      }
      if (!active) {
        for (const header of this.#headers.values()) header.remove();
        this.#headers.clear();
        return;
      }
      if (!Object.values(state.items).some(item => item.folder) && !this.#headers.size) return;
      const tabs = this.#collect(strip, state);
      const rows = this.#rows(state, tabs);
      const folderIds = new Set(rows.filter(row => row.item.folder).map(row => row.id));
      for (const [id, header] of this.#headers) {
        if (!folderIds.has(id)) {
          header.remove();
          this.#headers.delete(id);
        }
      }
      // Keep native keyboard/tab order consistent with the tree. Never move a native group.
      const actual = [...tabs.values()];
      const desired = rows.map(row => tabs.get(row.id)).filter(Boolean);
      for (let i = desired.length - 1; i >= 0; i--) {
        const tab = desired[i];
        if (tab === actual[i]) continue;
        if (desired[i + 1]) gBrowser.moveTabBefore(tab, desired[i + 1]);
        else if (actual[i]) gBrowser.moveTabAfter(tab, actual[i]);
        actual.splice(actual.indexOf(tab), 1);
        actual.splice(i, 0, tab);
      }
      let anchor = null;
      for (const { id, item, depth, hidden } of rows.toReversed()) {
        if (!item.folder) {
          const tab = tabs.get(id);
          tab.style.setProperty("--ztt-indent", `${depth * 14}px`);
          tab.toggleAttribute("ztt-folder-member", depth > 0);
          tab.toggleAttribute("ztt-folder-concealed", hidden);
          anchor = tab;
          continue;
        }
        const header = this.#header(id);
        header.lastElementChild.textContent = item.name;
        header.setAttribute("aria-expanded", String(!item.collapsed));
        header.hidden = hidden;
        header.style.setProperty("--ztt-indent", `${depth * 14}px`);
        if (header.parentElement !== strip || header.nextElementSibling !== anchor) {
          strip.insertBefore(header, anchor);
        }
        anchor = header;
      }
    }

    #header(id) {
      if (this.#headers.has(id)) return this.#headers.get(id);
      const row = document.createElementNS("http://www.w3.org/1999/xhtml", "button");
      row.className = "ztt-folder";
      row.dataset.zttFolder = id;
      row.draggable = true;
      row.append(document.createElementNS(row.namespaceURI, "span"), document.createElementNS(row.namespaceURI, "span"));
      row.addEventListener("click", () => {
        const state = this.#state();
        const item = state?.items[id];
        if (!item) return;
        item.collapsed = !item.collapsed;
        this.#save();
      });
      row.addEventListener("contextmenu", event => {
        event.preventDefault();
        event.stopPropagation();
        this.#folderMenu.folderId = id;
        this.#folderMenu.openPopupAtScreen(event.screenX, event.screenY, true);
      });
      row.addEventListener("dragstart", event => {
        const token = uuid();
        this.#drag = { token, id };
        event.dataTransfer.setData(FOLDER_DRAG, token);
        event.dataTransfer.effectAllowed = "move";
        event.stopPropagation();
      });
      this.#headers.set(id, row);
      return row;
    }

    #insert(state, id, target, position) {
      const old = state.order.indexOf(id);
      if (old >= 0) state.order.splice(old, 1);
      const next = target === null ? -1 : state.order.indexOf(target);
      const index = position === "start" ? 0 : next < 0 ? state.order.length : next + Number(position === "after");
      state.order.splice(index, 0, id);
    }

    #clearDropRow() {
      this.#dropRow?.removeAttribute("data-ztt-drop");
      this.#dropRow = null;
    }

    #clearDrag() {
      this.#clearDropRow();
      this.#drag = null;
    }

    #onDrop(event, commit) {
      this.#clearDropRow();
      const strip = this.#strip();
      if (!this.enabled || !strip || !strip.contains(event.target) || !this.#headers.size) return;
      const state = this.#state(strip);
      const dt = event.dataTransfer;
      let source;
      if (dt.types.includes(FOLDER_DRAG)) {
        if (this.#drag && (!commit || dt.getData(FOLDER_DRAG) === this.#drag.token)) source = this.#drag.id;
      } else if (dt.mozItemCount === 1 && Array.from(dt.mozTypesAt(0)).includes(TAB_DRAG)) {
        const tab = dt.mozGetDataAt(TAB_DRAG, 0);
        if (this.#eligible(tab, strip)) source = this.#id(tab);
      }
      if (!source || !state.items[source]) return;
      const row = event.target.closest?.("[data-ztt-folder], .tabbrowser-tab");
      if (row && !row.dataset.zttFolder && !this.#eligible(row, strip)) return;
      const target = row ? row.dataset.zttFolder || this.#id(row) : null;
      if (target && !state.items[target]) return;
      const bounds = row?.getBoundingClientRect();
      const fraction = bounds?.height ? (event.clientY - bounds.top) / bounds.height : 1;
      const inside = !!row?.dataset.zttFolder && fraction >= 0.25 && fraction <= 0.75;
      const parent = inside ? target : state.items[target]?.parent ?? null;
      event.preventDefault();
      event.stopImmediatePropagation();
      for (let cursor = target; cursor; cursor = state.items[cursor]?.parent) {
        if (cursor === source) {
          dt.dropEffect = "none";
          return;
        }
      }
      const position = inside ? "inside" : fraction < 0.5 ? "before" : "after";
      dt.dropEffect = "move";
      if (!commit) {
        this.#dropRow = row || strip;
        this.#dropRow.setAttribute("data-ztt-drop", position);
        return;
      }
      state.items[source].parent = parent;
      this.#insert(state, source, inside ? null : target, position);
      if (inside) state.items[target].collapsed = false;
      this.#clearDrag();
      this.#save();
    }

    #prompt(title, initial = "") {
      const value = { value: initial };
      return Services.prompt.prompt(window, title, "Folder name:", value, null, {}) ? value.value.trim() : "";
    }

    #createFolder({ tab, parent = null } = {}) {
      const name = this.#prompt(parent ? "New Subfolder" : "New Folder");
      if (!name) return;
      const strip = this.#strip();
      if (!strip || !this.enabled || PrivateBrowsingUtils.isWindowPrivate(window)) return;
      const state = this.#state(strip);
      this.#collect(strip, state);
      const tabId = this.#eligible(tab, strip) ? this.#id(tab) : null;
      if (tabId) parent = state.items[tabId].parent;
      if (parent && !state.items[parent]?.folder) return;
      const id = uuid();
      state.items[id] = { folder: true, name, parent, collapsed: false };
      this.#insert(state, id, tabId, "before");
      if (tabId) state.items[tabId].parent = id;
      if (parent) state.items[parent].collapsed = false;
      this.#save();
    }

    #folderTopics(strip, state, source) {
      const samples = new Map();
      for (const tab of strip.children) {
        if (tab === source || !this.#eligible(tab, strip)) continue;
        const id = this.#ids.get(tab) || SessionStore.getCustomTabValue(tab, TAB_ID);
        const parent = state.items[id]?.parent;
        if (!state.items[parent]?.folder) continue;
        if (!samples.has(parent)) samples.set(parent, new Set());
        const topics = samples.get(parent);
        if (topics.size >= 3) continue;
        const topic = tabTopic(tab);
        if (topic) topics.add(topic);
      }
      return state.order.filter(id => state.items[id]?.folder).map(id => {
        const path = [];
        for (let cursor = id; state.items[cursor]?.folder; cursor = state.items[cursor].parent) {
          path.unshift(state.items[cursor].name);
        }
        const text = [path.join(" > "), ...(samples.get(id) ?? [])].filter(Boolean).join("\n");
        return { id, text };
      });
    }

    async #orderTab(tab) {
      const strip = this.#strip();
      if (this.#orderingTab || !this.enabled || PrivateBrowsingUtils.isWindowPrivate(window) || !this.#eligible(tab, strip)) return;
      if (!Services.prefs.getBoolPref("browser.ml.enable", false)) {
        Services.prompt.alert(window, ORDER_LABEL, "Enable browser.ml.enable in about:config to use local AI.");
        return;
      }
      const state = this.#state(strip);
      const revision = this.#revision;
      const url = tab.linkedBrowser?.currentURI?.spec;
      const title = tab.label;
      const topic = tabTopic(tab);
      if (!topic) return;
      const isCurrent = () => !this.#listeners.signal.aborted && this.enabled && this.#revision === revision &&
        strip === this.#strip() && this.#eligible(tab, strip) && tab.linkedBrowser?.currentURI?.spec === url && tab.label === title;

      this.#orderingTab = tab;
      tab.setAttribute(ORDERING_ATTR, "");
      try {
        let destination = await this.#orderAI.match(topic, this.#folderTopics(strip, state, tab));
        if (!isCurrent()) return;
        const name = destination ? null : await this.#orderAI.name(topic);
        if (!isCurrent()) return;

        this.#collect(strip, state);
        const id = this.#id(tab);
        // Reuse an identically named root folder rather than creating a duplicate.
        if (name) {
          destination = childrenOf(state, null).find(child => state.items[child].folder &&
            state.items[child].name.toLowerCase() === name.toLowerCase());
        }
        if (destination && destination === state.items[id].parent) return;
        if (!destination) {
          let root = id;
          while (state.items[state.items[root].parent]?.folder) root = state.items[root].parent;
          destination = uuid();
          state.items[destination] = { folder: true, name, parent: null, collapsed: false };
          this.#insert(state, destination, root, "before");
        }
        state.items[id].parent = destination;
        this.#insert(state, id, null, "inside");
        if (tab.selected) this.#expandAncestors(state, destination);
        this.#save();
        return;
      } catch (error) {
        if (!isCurrent()) return;
        console.error(`[ztt] ${ORDER_LABEL} failed`, error);
      } finally {
        this.#clearOrderingTab();
      }
      Services.prompt.alert(window, ORDER_LABEL, "Local AI couldn't organize this tab. Try again or check the Browser Console.");
    }

    #clearOrderingTab() {
      this.#orderingTab?.removeAttribute(ORDERING_ATTR);
      this.#orderingTab = null;
    }

    #setupMenus() {
      const addItem = (menu, label, action) => {
        const item = document.createXULElement("menuitem");
        item.setAttribute("label", label);
        item.addEventListener("command", action);
        menu.append(item);
        return item;
      };
      const tabMenu = document.getElementById("tabContextMenu");
      this.#newFolder = addItem(tabMenu, "New Unpinned Folder…", () => this.#createFolder({ tab: TabContextMenu.contextTab }));
      this.#newFolder.id = "ztt-new-unpinned-folder";
      this.#orderTabItem = addItem(tabMenu, ORDER_LABEL, () => this.#orderTab(TabContextMenu.contextTab));
      this.#orderTabItem.id = "ztt-order-tab";
      this.#on(tabMenu, "popupshowing", () => {
        const hidden = !this.enabled || PrivateBrowsingUtils.isWindowPrivate(window) || !this.#eligible(TabContextMenu.contextTab);
        this.#newFolder.hidden = hidden;
        this.#orderTabItem.hidden = hidden;
        this.#orderTabItem.disabled = !!this.#orderingTab;
      });
      this.#folderMenu = document.createXULElement("menupopup");
      this.#folderMenu.id = "ztt-folder-menu";
      document.getElementById("mainPopupSet").append(this.#folderMenu);
      addItem(this.#folderMenu, "New Subfolder…", () => this.#createFolder({ parent: this.#folderMenu.folderId }));
      addItem(this.#folderMenu, "New Unpinned Folder…", () => this.#createFolder());
      addItem(this.#folderMenu, "Rename Folder…", () => {
        const item = this.#state()?.items[this.#folderMenu.folderId];
        if (!item) return;
        const name = this.#prompt("Rename Folder", item.name);
        if (name) {
          item.name = name;
          this.#save();
        }
      });
      addItem(this.#folderMenu, "Remove Folder (Keep Tabs)", () => {
        const state = this.#state();
        const id = this.#folderMenu.folderId;
        const item = state?.items[id];
        if (!item) return;
        const children = childrenOf(state, id);
        for (const child of children) {
          state.items[child].parent = item.parent;
          this.#insert(state, child, id, "before");
        }
        state.order.splice(state.order.indexOf(id), 1);
        delete state.items[id];
        this.#save();
      });
    }

    #clearTab(tab) {
      tab.removeAttribute("ztt-folder-concealed");
      tab.removeAttribute("ztt-folder-member");
      tab.style.removeProperty("--ztt-indent");
    }

    destroy() {
      this.#listeners.abort();
      this.#clearOrderingTab();
      Services.prefs.removeObserver(`${PREF}enabled`, this.#prefChanged);
      window.cancelAnimationFrame(this.#frame);
      this.#clearDrag();
      for (const header of this.#headers.values()) header.remove();
      this.#folderMenu?.remove();
      this.#newFolder?.remove();
      this.#orderTabItem?.remove();
      for (const tab of gBrowser.tabs) this.#clearTab(tab);
    }
  }

  const start = () => {
    window.gZenTreeTabs?.destroy();
    window.gZenTreeTabs = new ZenTreeTabs();
  };
  if (gBrowserInit.delayedStartupFinished) start();
  else {
    const observer = subject => {
      if (subject !== window) return;
      Services.obs.removeObserver(observer, "browser-delayed-startup-finished");
      start();
    };
    Services.obs.addObserver(observer, "browser-delayed-startup-finished");
  }
})();
