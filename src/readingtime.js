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
    const cacheFile = Zotero.FullText.getItemCacheFile(att);
    if (!cacheFile || !(await IOUtils.exists(cacheFile.path))) {
      return null;
    }
    const text = await Zotero.File.getContentsAsync(cacheFile.path);
    let words = this.countWords(text);
    if (!words) {
      return null;
    }

    // Extrapolate when only part of the document was indexed
    let estimated = false;
    const pages = await Zotero.FullText.getPages(att.id);
    if (pages && pages.total > 0 && pages.indexedPages > 0 && pages.indexedPages < pages.total) {
      words = Math.round(words * (pages.total / pages.indexedPages));
      estimated = true;
    } else {
      const chars = await Zotero.FullText.getChars(att.id);
      if (chars && chars.total > 0 && chars.indexedChars > 0 && chars.indexedChars < chars.total) {
        words = Math.round(words * (chars.total / chars.indexedChars));
        estimated = true;
      }
    }
    return { words, estimated };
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
    if (typeof mgr.refreshColumns === "function") {
      mgr.refreshColumns();
    } else {
      Zotero.Notifier.trigger("refresh", "itemtree", [], {}, true);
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
