/* global Zotero */
/* exported ReadingTime */

/**
 * Reading Time column for the Zotero item tree.
 *
 * Word counts come from Zotero's full-text cache file
 * (.zotero-ft-cache) for each indexed attachment. For a regular
 * item, the attachment with the most words is used, so a PDF plus a
 * web snapshot of the same article is not counted twice.
 */
ReadingTime = {
  id: null,
  version: null,
  rootURI: null,

  PREF_WPM: "extensions.readingtime.wpm",
  DEFAULT_WPM: 238,
  DATA_KEY: "readingtime",
  MAX_CONCURRENT: 4,

  // itemID -> { words, estimated } | null (no indexed text)
  _cache: new Map(),
  // itemID -> Promise
  _pending: new Map(),
  _queue: [],
  _active: 0,
  _refreshScheduled: false,
  _registeredKey: null,
  _notifierID: null,
  _prefObserverID: null,
  _shutdown: false,

  init({ id, version, rootURI }) {
    this.id = id;
    this.version = version;
    this.rootURI = rootURI;
  },

  log(msg) {
    Zotero.debug("Reading Time: " + msg);
  },

  async startup() {
    this._shutdown = false;

    Zotero.PreferencePanes.register({
      pluginID: this.id,
      src: this.rootURI + "preferences.xhtml",
      label: "Reading Time",
    });

    const column = {
      dataKey: this.DATA_KEY,
      label: "Reading Time",
      pluginID: this.id,
      dataProvider: (item) => this.getCellData(item),
      renderCell: (index, data, column, isFirstColumn, doc) =>
        this.renderCell(data, column, doc),
    };

    const mgr = Zotero.ItemTreeManager;
    if (typeof mgr.registerColumn === "function") {
      this._registeredKey = await mgr.registerColumn(column);
    } else {
      const keys = await mgr.registerColumns(column);
      this._registeredKey = Array.isArray(keys) ? keys[0] : keys;
    }

    this._notifierID = Zotero.Notifier.registerObserver(
      { notify: (event, type, ids) => this.onNotify(event, type, ids) },
      ["item"],
      "readingtime"
    );

    this._prefObserverID = Zotero.Prefs.registerObserver(
      this.PREF_WPM,
      () => this.refreshColumns(),
      true
    );

    this.log("started " + this.version);
  },

  shutdown() {
    this._shutdown = true;
    const mgr = Zotero.ItemTreeManager;
    if (this._registeredKey) {
      if (typeof mgr.unregisterColumn === "function") {
        mgr.unregisterColumn(this._registeredKey);
      } else {
        mgr.unregisterColumns(this._registeredKey);
      }
    }
    if (this._notifierID) {
      Zotero.Notifier.unregisterObserver(this._notifierID);
    }
    if (this._prefObserverID) {
      Zotero.Prefs.unregisterObserver(this._prefObserverID);
    }
    this._cache.clear();
    this._pending.clear();
    this._queue = [];
  },

  getWPM() {
    const wpm = parseInt(Zotero.Prefs.get(this.PREF_WPM, true), 10);
    return Number.isFinite(wpm) && wpm > 0 ? wpm : this.DEFAULT_WPM;
  },

  /**
   * Returns a sortable string: zero-padded minutes, with an "e"
   * suffix when the value is extrapolated. Empty string when unknown.
   * Must be synchronous; missing values are computed in the background.
   */
  getCellData(item) {
    if (!item.isRegularItem() && !item.isAttachment()) {
      return "";
    }
    if (!this._cache.has(item.id)) {
      this.requestItem(item);
      return "";
    }
    const entry = this._cache.get(item.id);
    if (!entry || !entry.words) {
      return "";
    }
    const minutes = Math.max(1, Math.ceil(entry.words / this.getWPM()));
    return String(minutes).padStart(7, "0") + (entry.estimated ? "e" : "");
  },

  renderCell(data, column, doc) {
    const span = doc.createElement("span");
    span.className = `cell ${column.className}`;
    // Right-align, like other numeric values (works whether the cell is
    // laid out as a block or as a flex container)
    span.style.textAlign = "right";
    span.style.justifyContent = "flex-end";
    span.textContent = this.formatCellData(data);
    return span;
  },

  formatCellData(data) {
    if (!data) {
      return "";
    }
    const estimated = data.endsWith("e");
    const minutes = parseInt(data, 10);
    if (!Number.isFinite(minutes)) {
      return "";
    }
    return (estimated ? "~" : "") + this.formatMinutes(minutes);
  },

  formatMinutes(minutes) {
    if (minutes < 60) {
      return `${minutes} min`;
    }
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  },

  // ---------------------------------------------------------------
  // Background computation
  // ---------------------------------------------------------------

  requestItem(item) {
    if (this._pending.has(item.id)) {
      return this._pending.get(item.id);
    }
    const promise = this.computeItem(item)
      .then((entry) => {
        this._cache.set(item.id, entry);
      })
      .catch((e) => {
        this.log(`failed for item ${item.id}: ${e}`);
        this._cache.set(item.id, null);
      })
      .finally(() => {
        this._pending.delete(item.id);
        this.scheduleRefresh();
      });
    this._pending.set(item.id, promise);
    return promise;
  },

  async computeItem(item) {
    if (item.isAttachment()) {
      return this.limit(() => this.computeAttachment(item));
    }
    let best = null;
    for (const attID of item.getAttachments()) {
      const att = Zotero.Items.get(attID);
      if (!att) {
        continue;
      }
      let entry;
      if (this._cache.has(attID)) {
        entry = this._cache.get(attID);
      } else {
        entry = await this.limit(() => this.computeAttachment(att));
        this._cache.set(attID, entry);
      }
      if (entry && (!best || entry.words > best.words)) {
        best = entry;
      }
    }
    return best;
  },

  async computeAttachment(att) {
    if (this._shutdown || att.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_URL) {
      return null;
    }

    const source = await this.readIndexedText(att);
    if (!source) {
      this.log(`item ${att.id}: no indexed text found`);
      return null;
    }
    let words = this.countWords(source.text);
    if (!words) {
      this.log(`item ${att.id}: indexed text is empty (${source.from})`);
      return null;
    }

    // Extrapolate when only part of the document was indexed. Failures
    // here must never discard the word count itself.
    let estimated = false;
    try {
      const ratio = await this.getIndexedRatio(att, source);
      if (ratio > 0 && ratio < 1) {
        words = Math.round(words / ratio);
        estimated = true;
      }
    } catch (e) {
      this.log(`item ${att.id}: could not check partial indexing: ${e}`);
    }

    this.log(`item ${att.id}: ${words} words from ${source.from}${estimated ? " (extrapolated)" : ""}`);
    return { words, estimated };
  },

  /**
   * Returns { text, from, meta } or null. Tries the regular full-text
   * cache first, then the unprocessed file used for full-text content
   * synced from another device that has not been indexed locally yet.
   */
  async readIndexedText(att) {
    const candidates = [];
    try {
      const f = Zotero.FullText.getItemCacheFile(att);
      if (f) {
        candidates.push({ path: f.path, from: ".zotero-ft-cache", json: false });
      }
    } catch (e) {
      this.log(`item ${att.id}: getItemCacheFile failed: ${e}`);
    }
    try {
      const dir = Zotero.Attachments.getStorageDirectory(att);
      const cache = dir.clone();
      cache.append(".zotero-ft-cache");
      const unprocessed = dir.clone();
      unprocessed.append(".zotero-ft-unprocessed");
      if (!candidates.some((c) => c.path === cache.path)) {
        candidates.push({ path: cache.path, from: ".zotero-ft-cache", json: false });
      }
      candidates.push({ path: unprocessed.path, from: ".zotero-ft-unprocessed", json: true });
    } catch (e) {
      this.log(`item ${att.id}: storage directory lookup failed: ${e}`);
    }

    for (const c of candidates) {
      let contents;
      try {
        if (!Zotero.File.pathToFile(c.path).exists()) {
          continue;
        }
        contents = await Zotero.File.getContentsAsync(c.path);
      } catch (e) {
        this.log(`item ${att.id}: could not read ${c.path}: ${e}`);
        continue;
      }
      if (!contents) {
        continue;
      }
      if (!c.json) {
        return { text: contents, from: c.from, meta: null };
      }
      try {
        const data = JSON.parse(contents);
        if (data && typeof data.text === "string" && data.text) {
          return { text: data.text, from: c.from, meta: data };
        }
      } catch (e) {
        this.log(`item ${att.id}: could not parse ${c.path}: ${e}`);
      }
    }
    return null;
  },

  /** Fraction of the document that was indexed (0..1), or 0 if unknown. */
  async getIndexedRatio(att, source) {
    const ratio = (indexed, total) =>
      total > 0 && indexed > 0 && indexed < total ? indexed / total : 0;

    if (source.meta) {
      const m = source.meta;
      const r = ratio(m.indexedPages, m.totalPages) || ratio(m.indexedChars, m.totalChars);
      if (r) {
        return r;
      }
    }

    let r = 0;
    try {
      const pages = await Zotero.FullText.getPages(att.id);
      if (pages) {
        r = ratio(pages.indexedPages, pages.total ?? pages.totalPages);
      }
    } catch (e) {
      this.log(`item ${att.id}: getPages failed: ${e}`);
    }
    // getChars was removed in Zotero 10
    if (r || typeof Zotero.FullText.getChars !== "function") {
      return r;
    }
    try {
      const chars = await Zotero.FullText.getChars(att.id);
      if (chars) {
        r = ratio(chars.indexedChars, chars.total ?? chars.totalChars);
      }
    } catch (e) {
      this.log(`item ${att.id}: getChars failed: ${e}`);
    }
    return r;
  },

  countWords(text) {
    let count = 0;
    let inWord = false;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      // ASCII whitespace/control, NBSP, and Unicode spaces
      const isSpace = c <= 32 || c === 160 || (c >= 0x2000 && c <= 0x200b)
        || c === 0x2028 || c === 0x2029 || c === 0x3000 || c === 0xfeff;
      if (isSpace) {
        inWord = false;
      } else if (!inWord) {
        inWord = true;
        count++;
      }
    }
    return count;
  },

  /** Simple concurrency limiter for file reads. */
  limit(fn) {
    return new Promise((resolve, reject) => {
      this._queue.push({ fn, resolve, reject });
      this._drain();
    });
  },

  _drain() {
    while (this._active < this.MAX_CONCURRENT && this._queue.length) {
      const { fn, resolve, reject } = this._queue.shift();
      this._active++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          this._active--;
          this._drain();
        });
    }
  },

  // ---------------------------------------------------------------
  // Refresh / invalidation
  // ---------------------------------------------------------------

  async scheduleRefresh() {
    if (this._refreshScheduled || this._shutdown) {
      return;
    }
    this._refreshScheduled = true;
    await Zotero.Promise.delay(300);
    this._refreshScheduled = false;
    if (!this._shutdown) {
      this.refreshColumns();
    }
  },

  refreshColumns() {
    const mgr = Zotero.ItemTreeManager;
    try {
      if (typeof mgr.refreshColumns === "function") {
        mgr.refreshColumns();
      } else {
        Zotero.Notifier.trigger("refresh", "itemtree", [], {}, true);
      }
    } catch (e) {
      this.log(`refreshColumns failed: ${e}`);
    }
    // Fallback: force the visible rows of every item list to redraw
    try {
      for (const win of Zotero.getMainWindows()) {
        const tree = win.ZoteroPane && win.ZoteroPane.itemsView && win.ZoteroPane.itemsView.tree;
        if (tree && typeof tree.invalidate === "function") {
          tree.invalidate();
        }
      }
    } catch (e) {
      this.log(`tree redraw failed: ${e}`);
    }
  },

  onNotify(event, type, ids) {
    if (type !== "item") {
      return;
    }
    let changed = false;
    for (const id of ids) {
      if (this._cache.delete(id)) {
        changed = true;
      }
      const item = Zotero.Items.get(id);
      if (item && item.parentItemID && this._cache.delete(item.parentItemID)) {
        changed = true;
      }
    }
    if (changed) {
      this.scheduleRefresh();
    }
  },
};
