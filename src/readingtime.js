/* global Zotero */
/* exported ReadingTime */

/**
 * Reading Time for Zotero.
 *
 * Adds two optional item-list columns ("Reading Time" and "Time Left")
 * and shows the combined reading time when several items are selected.
 *
 * Word counts come from Zotero's full-text cache file (.zotero-ft-cache)
 * for each indexed attachment. A regular item uses the attachment with
 * the most words, so a PDF plus a snapshot of the same article is not
 * counted twice. Items without indexed text can fall back to an estimate
 * from the Pages / # of Pages field.
 */
ReadingTime = {
  id: null,
  version: null,
  rootURI: null,

  PREF_WPM: "extensions.readingtime.wpm",
  PREF_EXCLUDE_REFS: "extensions.readingtime.excludeRefs",
  PREF_WORDS_PER_PAGE: "extensions.readingtime.wordsPerPage",
  DEFAULT_WPM: 238,
  DEFAULT_WORDS_PER_PAGE: 400,

  COLUMN_TOTAL: "readingtime",
  COLUMN_LEFT: "readingtimeleft",
  MAX_CONCURRENT: 4,
  CACHE_FILE: "readingtime-cache.json",
  CACHE_VERSION: 1,
  // Reading position at or beyond this fraction counts as finished
  DONE_FRACTION: 0.99,

  REFERENCE_HEADING: new RegExp(
    "^[ \\t]*(?:[0-9IVX]+\\.?[ \\t]*)?(?:references?|reference list|bibliography|"
      + "works cited|literature cited|cited literature|literature|sources|"
      + "referanser|litteratur|litteraturliste|kilder|kildeliste|bibliografi|"
      + "literaturverzeichnis|bibliographie|références)[ \\t]*:?[ \\t]*$",
    "gim"
  ),

  // itemID -> entry | null. Entry fields:
  //   words        word count of the whole document (extrapolated if partial)
  //   wordsNoRefs  word count before the reference list, or null
  //   estimated    true when extrapolated from a partial index
  //   totalPages, indexedPages   from the full-text index, when known
  //   from         ".zotero-ft-cache" | ".zotero-ft-unprocessed" | "pages"
  //   pageEstimate number of pages, for estimates from the Pages field
  //   attID        attachment the entry describes (regular items)
  _cache: new Map(),
  // attachmentID -> progress | null
  _progress: new Map(),
  _pending: new Map(),
  _pendingProgress: new Map(),
  // attachmentID -> { fp: { path, mtime, size }, entry }
  _persisted: new Map(),
  _persistDirty: false,
  _persistScheduled: false,
  _queue: [],
  _active: 0,
  _refreshScheduled: false,
  _columnKeys: [],
  _notifierID: null,
  _prefObserverIDs: [],
  _windows: new Map(),
  // libraryView (Zotero 11) or window (Zotero 7-10) -> selection state
  _views: new Map(),
  _sectionKey: null,
  _shutdown: false,

  init({ id, version, rootURI }) {
    this.id = id;
    this.version = version;
    this.rootURI = rootURI;
  },

  log(msg) {
    Zotero.debug("Reading Time: " + msg);
  },

  // ---------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------

  async startup() {
    this._shutdown = false;

    Zotero.PreferencePanes.register({
      pluginID: this.id,
      src: this.rootURI + "preferences.xhtml",
      label: "Reading Time",
    });

    await this.loadPersisted();
    this.registerSection();

    await this.registerColumn({
      dataKey: this.COLUMN_TOTAL,
      label: "Reading Time",
      pluginID: this.id,
      dataProvider: (item) => this.getTotalCellData(item),
      renderCell: (index, data, column, isFirstColumn, doc) =>
        this.renderCell(data, column, doc),
    });
    await this.registerColumn({
      dataKey: this.COLUMN_LEFT,
      label: "Time Left",
      pluginID: this.id,
      dataProvider: (item) => this.getLeftCellData(item),
      renderCell: (index, data, column, isFirstColumn, doc) =>
        this.renderCell(data, column, doc),
    });

    this._notifierID = Zotero.Notifier.registerObserver(
      { notify: (event, type, ids, extraData) => this.onNotify(event, type, ids, extraData) },
      ["item", "setting", "tab"],
      "readingtime"
    );

    for (const pref of [this.PREF_WPM, this.PREF_EXCLUDE_REFS, this.PREF_WORDS_PER_PAGE]) {
      this._prefObserverIDs.push(
        Zotero.Prefs.registerObserver(pref, () => this.onSettingsChanged(), true)
      );
    }

    for (const win of Zotero.getMainWindows()) {
      this.onMainWindowLoad(win);
    }

    this.log("started " + this.version);
  },

  shutdown() {
    this._shutdown = true;
    for (const win of [...this._windows.keys()]) {
      this.onMainWindowUnload(win);
    }
    for (const key of [...this._views.keys()]) {
      this.detachView(key);
    }
    const mgr = Zotero.ItemTreeManager;
    for (const key of this._columnKeys) {
      try {
        if (typeof mgr.unregisterColumn === "function") {
          mgr.unregisterColumn(key);
        } else {
          mgr.unregisterColumns(key);
        }
      } catch (e) {
        this.log(`could not unregister column ${key}: ${e}`);
      }
    }
    this._columnKeys = [];
    if (this._sectionKey) {
      try {
        Zotero.ItemPaneManager.unregisterSection(this._sectionKey);
      } catch (e) {
        this.log(`could not unregister section: ${e}`);
      }
      this._sectionKey = null;
    }
    if (this._notifierID) {
      Zotero.Notifier.unregisterObserver(this._notifierID);
      this._notifierID = null;
    }
    for (const id of this._prefObserverIDs) {
      Zotero.Prefs.unregisterObserver(id);
    }
    this._prefObserverIDs = [];
    if (this._persistDirty) {
      this.savePersisted();
    }
    this._cache.clear();
    this._progress.clear();
    this._pending.clear();
    this._pendingProgress.clear();
    this._queue = [];
  },

  async registerColumn(options) {
    const mgr = Zotero.ItemTreeManager;
    let key;
    if (typeof mgr.registerColumn === "function") {
      key = await mgr.registerColumn(options);
    } else {
      const keys = await mgr.registerColumns(options);
      key = Array.isArray(keys) ? keys[0] : keys;
    }
    if (key) {
      this._columnKeys.push(key);
    }
  },

  onSettingsChanged() {
    // Cheap to rebuild: attachment word counts come back from the
    // persistent cache without re-reading the text.
    this._cache.clear();
    this.refreshColumns();
    for (const key of this._views.keys()) {
      this.updateSelectionTotal(key);
    }
  },

  // ---------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------

  getIntPref(pref, fallback) {
    const value = parseInt(Zotero.Prefs.get(pref, true), 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  },

  getWPM() {
    return this.getIntPref(this.PREF_WPM, this.DEFAULT_WPM);
  },

  getWordsPerPage() {
    return this.getIntPref(this.PREF_WORDS_PER_PAGE, this.DEFAULT_WORDS_PER_PAGE);
  },

  excludeRefs() {
    return !!Zotero.Prefs.get(this.PREF_EXCLUDE_REFS, true);
  },

  /** Words used for the reading time, honouring the settings. */
  effectiveWords(entry) {
    if (!entry) {
      return 0;
    }
    if (entry.pageEstimate) {
      return entry.pageEstimate * this.getWordsPerPage();
    }
    if (this.excludeRefs() && entry.wordsNoRefs !== null && entry.wordsNoRefs !== undefined) {
      return entry.wordsNoRefs;
    }
    return entry.words || 0;
  },

  /** Words of the whole document, used to place the reading position. */
  wholeWords(entry) {
    if (!entry) {
      return 0;
    }
    return entry.pageEstimate ? entry.pageEstimate * this.getWordsPerPage() : (entry.words || 0);
  },

  minutesFor(words) {
    return words > 0 ? Math.max(1, Math.ceil(words / this.getWPM())) : 0;
  },

  // ---------------------------------------------------------------
  // Cell data (synchronous; missing values are computed in the background)
  //
  // Cell data format: "<7-digit minutes><flags>|<tooltip>"
  //   flags: e = extrapolated (~), p = estimate from pages (≈), d = done
  // The zero-padded prefix keeps the column sortable by minutes.
  // ---------------------------------------------------------------

  getEntry(item) {
    if (!item || (!item.isRegularItem() && !item.isAttachment())) {
      return undefined;
    }
    if (!this._cache.has(item.id)) {
      this.requestItem(item);
      return undefined;
    }
    return this._cache.get(item.id);
  },

  getTotalCellData(item) {
    const entry = this.getEntry(item);
    if (entry === undefined) {
      return "";
    }
    const est = this.estimate(item, entry);
    return est ? this.encode(est.minutes, est.flags, est.tooltip) : "";
  },

  getLeftCellData(item) {
    const entry = this.getEntry(item);
    if (entry === undefined) {
      return "";
    }
    const est = this.estimate(item, entry);
    if (!est || !entry) {
      return "";
    }
    const progress = this.getProgress(entry);
    const left = this.estimateLeft(item, entry, progress, est);
    if (!left) {
      return "";
    }
    if (left.done) {
      return this.encode(0, "d", `Finished (${left.label})`);
    }
    return this.encode(left.minutes, est.flags,
      `${left.label} · ${this.formatMinutes(left.minutes)} of ${this.formatMinutes(est.minutes)} left`);
  },

  /**
   * Reading time for an item: { words, minutes, flags, tooltip, selection }
   * or null. Honours the pages chosen in the item's Extra field.
   *   flags: s = chosen pages (§), p = estimate from pages (≈),
   *          e = extrapolated from a partial index (~)
   */
  estimate(item, entry) {
    const sel = this.getSelection(item);
    if (sel) {
      let words;
      let how;
      if (entry && !entry.pageEstimate && entry.totalPages && entry.words) {
        const share = Math.min(1, sel.count / entry.totalPages);
        words = entry.words * share;
        how = `${this.formatNumber(sel.count)} of ${this.formatNumber(entry.totalPages)} pages`
          + ` · ${this.formatNumber(words)} of ${this.formatNumber(entry.words)} words`;
      } else {
        words = sel.count * this.getWordsPerPage();
        how = `${this.formatNumber(sel.count)} pages × ${this.formatNumber(this.getWordsPerPage())} words per page`;
      }
      return {
        words,
        minutes: this.minutesFor(words),
        flags: "s",
        selection: sel,
        tooltip: `Chosen pages ${sel.text}: ${how} · ${this.getWPM()} wpm`,
      };
    }
    const words = this.effectiveWords(entry);
    if (!words) {
      return null;
    }
    return {
      words,
      minutes: this.minutesFor(words),
      flags: entry.pageEstimate ? "p" : (entry.estimated ? "e" : ""),
      selection: null,
      tooltip: this.describeEntry(entry, words),
    };
  },

  /**
   * Time left from the reading position: { done, minutes, label } or null
   * when the item has not been opened (or the position can't be used).
   */
  estimateLeft(item, entry, progress, est) {
    if (!progress || !est) {
      return null;
    }
    if (est.selection) {
      if (progress.pageIndex === null || progress.pageIndex === undefined) {
        return null;
      }
      const sel = est.selection;
      const offset = this.getOffset(item, entry, sel).offset;
      const printed = progress.pageIndex + 1 - offset;
      const lastPage = sel.ranges[sel.ranges.length - 1][1];
      const label = offset
        ? `printed page ${printed} (PDF page ${progress.pageIndex + 1})`
        : `page ${printed}`;
      if (printed >= lastPage) {
        return { done: true, minutes: 0, label };
      }
      let remainingPages = 0;
      for (const [a, b] of sel.ranges) {
        const from = Math.max(a, printed);
        if (b >= from) {
          remainingPages += b - from + 1;
        }
      }
      const minutes = this.minutesFor(est.words * remainingPages / sel.count);
      return { done: minutes === 0, minutes, label };
    }
    if (!entry || entry.pageEstimate) {
      return null;
    }
    if (progress.done) {
      return { done: true, minutes: 0, label: progress.label };
    }
    if (progress.fraction === null || progress.fraction === undefined) {
      return null;
    }
    const readWords = progress.fraction * this.wholeWords(entry);
    const remaining = Math.max(0, est.words - readWords);
    const minutes = this.minutesFor(remaining);
    return { done: minutes === 0, minutes, label: progress.label };
  },

  // ---------------------------------------------------------------
  // Chosen pages (stored in the item's Extra field)
  //
  //   Reading pages: 45-89, 120-150
  //   Reading pages offset: 16        (optional: PDF page = printed + 16)
  // ---------------------------------------------------------------

  EXTRA_PAGES: /^Reading pages:[ \t]*(.*)$/im,
  EXTRA_OFFSET: /^Reading pages offset:[ \t]*(-?\d+)[ \t]*$/im,

  getExtra(item) {
    try {
      return item.getField("extra") || "";
    } catch (e) {
      return "";
    }
  },

  /** { text, ranges, count, offset } from the Extra field, or null. */
  getSelection(item) {
    if (!item || !item.isRegularItem || !item.isRegularItem()) {
      return null;
    }
    const extra = this.getExtra(item);
    const m = this.EXTRA_PAGES.exec(extra);
    if (!m) {
      return null;
    }
    const ranges = this.parseRanges(m[1]);
    if (!ranges) {
      return null;
    }
    const o = this.EXTRA_OFFSET.exec(extra);
    return {
      text: this.formatRanges(ranges),
      ranges,
      count: ranges.reduce((n, [a, b]) => n + b - a + 1, 0),
      offset: o ? parseInt(o[1], 10) : null,
    };
  },

  /**
   * "45-89, 120-150, 200" -> [[45, 89], [120, 150], [200, 200]], sorted
   * and merged. Returns null for empty or invalid input.
   */
  parseRanges(text) {
    const parts = String(text || "").split(/[,;]/).map((p) => p.trim()).filter(Boolean);
    if (!parts.length) {
      return null;
    }
    const ranges = [];
    for (const part of parts) {
      let m = /^(\d+)\s*[-‐-―]\s*(\d+)$/.exec(part);
      if (m) {
        const a = parseInt(m[1], 10);
        const b = parseInt(m[2], 10);
        if (!a || b < a || b - a > 10000) {
          return null;
        }
        ranges.push([a, b]);
        continue;
      }
      m = /^(\d+)$/.exec(part);
      if (m && parseInt(m[1], 10) > 0) {
        ranges.push([parseInt(m[1], 10), parseInt(m[1], 10)]);
        continue;
      }
      return null;
    }
    ranges.sort((x, y) => x[0] - y[0]);
    const merged = [ranges[0].slice()];
    for (const [a, b] of ranges.slice(1)) {
      const last = merged[merged.length - 1];
      if (a <= last[1] + 1) {
        last[1] = Math.max(last[1], b);
      } else {
        merged.push([a, b]);
      }
    }
    return merged;
  },

  formatRanges(ranges) {
    return ranges.map(([a, b]) => (a === b ? `${a}` : `${a}–${b}`)).join(", ");
  },

  /**
   * How printed page numbers map to PDF pages, as
   * { offset, source } with PDF page = printed page + offset.
   */
  getOffset(item, entry, sel) {
    if (sel && sel.offset !== null && sel.offset !== undefined) {
      return { offset: sel.offset, source: "set for this item" };
    }
    // Annotations store both the printed page label and the PDF page
    try {
      const att = entry && entry.attID ? Zotero.Items.get(entry.attID) : null;
      const annotations = att && typeof att.getAnnotations === "function" ? att.getAnnotations() : [];
      const counts = new Map();
      for (const a of annotations) {
        const labelText = String(a.annotationPageLabel || "").trim();
        if (!/^\d+$/.test(labelText)) {
          continue;
        }
        let pos = a.annotationPosition;
        if (typeof pos === "string") {
          pos = JSON.parse(pos);
        }
        if (pos && Number.isInteger(pos.pageIndex)) {
          const offset = pos.pageIndex + 1 - parseInt(labelText, 10);
          counts.set(offset, (counts.get(offset) || 0) + 1);
        }
      }
      if (counts.size) {
        const [offset] = [...counts.entries()].sort((x, y) => y[1] - x[1])[0];
        return { offset, source: "detected from annotations" };
      }
    } catch (e) {
      this.log(`offset from annotations failed: ${e}`);
    }
    // Articles and chapters: the PDF starts at the first page in Pages
    try {
      const m = /^\s*(\d+)/.exec(item.getField("pages") || "");
      if (m && parseInt(m[1], 10) > 1) {
        return { offset: 1 - parseInt(m[1], 10), source: "from the Pages field" };
      }
    } catch (e) {
      // Pages is not valid for this item type
    }
    return { offset: 0, source: "assumed" };
  },

  /** Writes the chosen pages and offset to the item's Extra field. */
  async saveSelection(item, pagesText, offsetText) {
    const pages = String(pagesText || "").trim();
    const ranges = pages ? this.parseRanges(pages) : null;
    if (pages && !ranges) {
      throw new Error("Use page numbers like 45-89, 120-150");
    }
    const offsetStr = String(offsetText === undefined || offsetText === null ? "" : offsetText).trim();
    if (offsetStr && !/^-?\d+$/.test(offsetStr)) {
      throw new Error("The offset must be a whole number");
    }
    const lines = this.getExtra(item).split("\n")
      .filter((l) => !/^Reading pages( offset)?:/i.test(l));
    while (lines.length && !lines[lines.length - 1].trim()) {
      lines.pop();
    }
    if (ranges) {
      lines.push(`Reading pages: ${this.formatRanges(ranges).replace(/–/g, "-")}`);
      if (offsetStr) {
        lines.push(`Reading pages offset: ${parseInt(offsetStr, 10)}`);
      }
    }
    const extra = lines.join("\n");
    if (extra === this.getExtra(item)) {
      return false;
    }
    item.setField("extra", extra);
    await item.saveTx();
    return true;
  },

  encode(minutes, flags, tooltip) {
    return String(minutes).padStart(7, "0") + flags + "|" + (tooltip || "");
  },

  decode(data) {
    if (!data) {
      return null;
    }
    const sep = data.indexOf("|");
    const key = sep >= 0 ? data.slice(0, sep) : data;
    const tooltip = sep >= 0 ? data.slice(sep + 1) : "";
    const m = /^(\d+)([a-z]*)$/.exec(key);
    if (!m) {
      return null;
    }
    return { minutes: parseInt(m[1], 10), flags: m[2], tooltip };
  },

  formatCellData(data) {
    const d = this.decode(data);
    if (!d) {
      return "";
    }
    if (d.flags.includes("d")) {
      return "Done";
    }
    const prefix = d.flags.includes("s") ? "\u00a7"
      : d.flags.includes("p") ? "\u2248"
        : d.flags.includes("e") ? "~" : "";
    return prefix + this.formatMinutes(d.minutes);
  },

  renderCell(data, column, doc) {
    const span = doc.createElement("span");
    span.className = `cell ${column.className}`;
    // Right-align, like other numeric values (works whether the cell is
    // laid out as a block or as a flex container)
    span.style.textAlign = "right";
    span.style.justifyContent = "flex-end";
    span.textContent = this.formatCellData(data);
    const d = this.decode(data);
    if (d && d.tooltip) {
      span.title = d.tooltip;
    }
    return span;
  },

  formatMinutes(minutes) {
    if (minutes < 60) {
      return `${minutes} min`;
    }
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
  },

  formatNumber(n) {
    try {
      return Math.round(n).toLocaleString();
    } catch (e) {
      return String(Math.round(n));
    }
  },

  /** Tooltip text for the Reading Time column. */
  describeEntry(entry, words) {
    const fmt = (n) => this.formatNumber(n);
    if (entry.pageEstimate) {
      return `Estimate from the Pages field: ${fmt(entry.pageEstimate)} pages × `
        + `${fmt(this.getWordsPerPage())} words per page · ${this.getWPM()} wpm`;
    }
    const parts = [`${fmt(words)} words`];
    if (entry.totalPages) {
      parts.push(`${fmt(entry.totalPages)} pages`);
    }
    if (entry.estimated) {
      parts.push(entry.indexedPages && entry.totalPages
        ? `partly indexed (${fmt(entry.indexedPages)} of ${fmt(entry.totalPages)} pages), extrapolated`
        : "partly indexed, extrapolated");
    } else {
      parts.push("fully indexed");
    }
    if (this.excludeRefs()) {
      if (entry.estimated) {
        parts.push("references not excluded (partly indexed)");
      } else if (entry.wordsNoRefs !== null && entry.wordsNoRefs !== undefined) {
        parts.push(`reference list excluded (−${fmt(entry.words - entry.wordsNoRefs)} words)`);
      } else {
        parts.push("no reference list found");
      }
    }
    if (entry.from === ".zotero-ft-unprocessed") {
      parts.push("synced text");
    }
    parts.push(`${this.getWPM()} wpm`);
    return parts.join(" · ");
  },

  // ---------------------------------------------------------------
  // Word counts (background)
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

  async ensureEntry(item) {
    if (!this._cache.has(item.id)) {
      await this.requestItem(item);
    }
    return this._cache.get(item.id);
  },

  async computeItem(item) {
    if (item.isAttachment()) {
      const entry = await this.limit(() => this.computeAttachment(item));
      return entry ? Object.assign(entry, { attID: item.id }) : null;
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
        if (entry) {
          entry.attID = attID;
        }
        this._cache.set(attID, entry);
      }
      if (entry && (!best || entry.words > best.words)) {
        best = entry;
      }
    }
    if (best) {
      return Object.assign({}, best);
    }
    const pages = this.getPageCount(item);
    const pdf = item.getAttachments().map((id) => Zotero.Items.get(id))
      .find((a) => a && a.attachmentContentType === "application/pdf");
    if (pages) {
      return { pageEstimate: pages, from: "pages", words: 0, wordsNoRefs: null, estimated: true,
        attID: pdf ? pdf.id : null };
    }
    // Nothing to count, but remember the PDF so chosen pages can use it
    return pdf ? { words: 0, wordsNoRefs: null, estimated: false, from: "none", attID: pdf.id } : null;
  },

  async computeAttachment(att) {
    if (this._shutdown || att.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_URL) {
      return null;
    }

    const file = this.findIndexedFile(att);
    if (!file) {
      this.log(`item ${att.id}: no indexed text found`);
      this.forgetPersisted(att.id);
      return null;
    }

    const saved = this._persisted.get(att.id);
    if (saved && this.sameFingerprint(saved.fp, file.fp)) {
      return Object.assign({}, saved.entry);
    }

    const text = await this.readIndexedText(att, file);
    if (!text) {
      return null;
    }
    const entry = await this.analyseText(att, text, file);
    if (entry) {
      this._persisted.set(att.id, { fp: file.fp, entry: Object.assign({}, entry) });
      this.schedulePersist();
    }
    return entry;
  },

  /** First existing indexed-text file for an attachment, with its fingerprint. */
  findIndexedFile(att) {
    const candidates = [];
    try {
      const f = Zotero.FullText.getItemCacheFile(att);
      if (f) {
        candidates.push({ file: f, from: ".zotero-ft-cache", json: false });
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
      if (!candidates.some((c) => c.file.path === cache.path)) {
        candidates.push({ file: cache, from: ".zotero-ft-cache", json: false });
      }
      candidates.push({ file: unprocessed, from: ".zotero-ft-unprocessed", json: true });
    } catch (e) {
      this.log(`item ${att.id}: storage directory lookup failed: ${e}`);
    }
    for (const c of candidates) {
      try {
        if (c.file.exists() && c.file.fileSize > 0) {
          return {
            path: c.file.path,
            from: c.from,
            json: c.json,
            fp: { path: c.file.path, mtime: c.file.lastModifiedTime, size: c.file.fileSize },
          };
        }
      } catch (e) {
        this.log(`item ${att.id}: could not check ${c.file.path}: ${e}`);
      }
    }
    return null;
  },

  async readIndexedText(att, file) {
    let contents;
    try {
      contents = await Zotero.File.getContentsAsync(file.path);
    } catch (e) {
      this.log(`item ${att.id}: could not read ${file.path}: ${e}`);
      return null;
    }
    if (!file.json) {
      return { text: contents || "", meta: null };
    }
    try {
      const data = JSON.parse(contents);
      if (data && typeof data.text === "string") {
        return { text: data.text, meta: data };
      }
    } catch (e) {
      this.log(`item ${att.id}: could not parse ${file.path}: ${e}`);
    }
    return null;
  },

  async analyseText(att, source, file) {
    const totalWords = this.countWords(source.text);
    if (!totalWords) {
      this.log(`item ${att.id}: indexed text is empty (${file.from})`);
      return null;
    }

    let pages = null;
    try {
      pages = await this.getIndexedPages(att, source);
    } catch (e) {
      this.log(`item ${att.id}: could not check partial indexing: ${e}`);
    }

    const entry = {
      words: totalWords,
      wordsNoRefs: null,
      estimated: false,
      totalPages: pages ? pages.total : null,
      indexedPages: pages ? pages.indexed : null,
      from: file.from,
    };

    if (pages && pages.ratio > 0 && pages.ratio < 1) {
      entry.words = Math.round(totalWords / pages.ratio);
      entry.estimated = true;
    } else {
      const cut = this.findReferenceStart(source.text);
      if (cut > 0) {
        entry.wordsNoRefs = this.countWords(source.text.slice(0, cut));
      }
    }

    this.log(`item ${att.id}: ${entry.words} words from ${file.from}`
      + (entry.estimated ? " (extrapolated)" : "")
      + (entry.wordsNoRefs !== null ? `, ${entry.wordsNoRefs} before references` : ""));
    return entry;
  },

  /**
   * Position where the reference list starts: the last heading such as
   * "References" or "Bibliography" in the second half of the text.
   * Returns -1 when none is found.
   */
  findReferenceStart(text) {
    const re = new RegExp(this.REFERENCE_HEADING.source, this.REFERENCE_HEADING.flags);
    let last = -1;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index >= text.length / 2) {
        last = m.index;
      }
      if (m[0].length === 0) {
        re.lastIndex++;
      }
    }
    return last;
  },

  /**
   * Indexed and total pages, plus the indexed fraction (0 if unknown).
   * Zotero 10 removed getChars, so characters are only used when the
   * function exists.
   */
  async getIndexedPages(att, source) {
    const ratio = (indexed, total) =>
      total > 0 && indexed > 0 && indexed < total ? indexed / total : 0;
    const result = { indexed: null, total: null, ratio: 0 };

    if (source.meta) {
      const m = source.meta;
      result.indexed = m.indexedPages || null;
      result.total = m.totalPages || null;
      result.ratio = ratio(m.indexedPages, m.totalPages) || ratio(m.indexedChars, m.totalChars);
      if (result.ratio || result.total) {
        return result;
      }
    }

    try {
      const pages = await Zotero.FullText.getPages(att.id);
      if (pages) {
        result.indexed = pages.indexedPages || null;
        result.total = pages.total || null;
        result.ratio = ratio(pages.indexedPages, pages.total);
      }
    } catch (e) {
      this.log(`item ${att.id}: getPages failed: ${e}`);
    }
    if (result.ratio || typeof Zotero.FullText.getChars !== "function") {
      return result;
    }
    try {
      const chars = await Zotero.FullText.getChars(att.id);
      if (chars) {
        result.ratio = ratio(chars.indexedChars, chars.total);
      }
    } catch (e) {
      this.log(`item ${att.id}: getChars failed: ${e}`);
    }
    return result;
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

  // ---------------------------------------------------------------
  // Page-count fallback
  // ---------------------------------------------------------------

  getPageCount(item) {
    const field = (name) => {
      try {
        return item.getField(name) || "";
      } catch (e) {
        return "";
      }
    };
    const numPages = this.parseNumPages(field("numPages"));
    if (numPages) {
      return numPages;
    }
    return this.parsePageRange(field("pages"));
  },

  /** "# of Pages" field: the largest number, e.g. "xii, 320" -> 320. */
  parseNumPages(value) {
    const nums = String(value).match(/\d+/g);
    if (!nums) {
      return 0;
    }
    const n = Math.max(...nums.map(Number));
    return n > 0 && n <= 10000 ? n : 0;
  },

  /** "Pages" field: "123-145" -> 23, "1234-56" -> 23, "5-7, 9" -> 4. */
  parsePageRange(value) {
    let total = 0;
    for (const part of String(value).split(/[,;]/)) {
      const range = /(\d+)\s*[-‐-―]\s*(\d+)/.exec(part);
      if (range) {
        const a = parseInt(range[1], 10);
        let b = parseInt(range[2], 10);
        if (b < a && range[2].length < range[1].length) {
          b = parseInt(range[1].slice(0, range[1].length - range[2].length) + range[2], 10);
        }
        if (b >= a) {
          total += b - a + 1;
        }
      } else if (/^\s*\d+\s*$/.test(part)) {
        total += 1;
      }
    }
    return total > 0 && total <= 10000 ? total : 0;
  },

  // ---------------------------------------------------------------
  // Reading position (Time Left)
  // ---------------------------------------------------------------

  getProgress(entry) {
    const attID = entry.attID;
    if (!attID) {
      return null;
    }
    if (!this._progress.has(attID)) {
      this.requestProgress(attID, entry);
      return null;
    }
    return this._progress.get(attID);
  },

  requestProgress(attID, entry) {
    if (this._pendingProgress.has(attID)) {
      return this._pendingProgress.get(attID);
    }
    const promise = this.computeProgress(attID, entry)
      .then((p) => this._progress.set(attID, p))
      .catch((e) => {
        this.log(`progress failed for item ${attID}: ${e}`);
        this._progress.set(attID, null);
      })
      .finally(() => {
        this._pendingProgress.delete(attID);
        this.scheduleRefresh();
      });
    this._pendingProgress.set(attID, promise);
    return promise;
  },

  async ensureProgress(entry) {
    if (!entry || !entry.attID) {
      return null;
    }
    if (!this._progress.has(entry.attID)) {
      await this.requestProgress(entry.attID, entry);
    }
    return this._progress.get(entry.attID);
  },

  /**
   * Returns { fraction, done, label } or null when the attachment has
   * not been opened in Zotero's reader.
   */
  async computeProgress(attID, entry) {
    const att = Zotero.Items.get(attID);
    if (!att || !att.isAttachment()) {
      return null;
    }
    const state = await this.readReaderState(att);
    const type = att.attachmentContentType || "";

    if (type === "application/pdf") {
      let pageIndex = null;
      try {
        const last = att.getAttachmentLastPageIndex();
        if (Number.isInteger(last)) {
          pageIndex = last;
        }
      } catch (e) {
        // fall back to the reader state file
      }
      if (pageIndex === null && state && Number.isInteger(state.pageIndex)) {
        pageIndex = state.pageIndex;
      }
      if (pageIndex === null) {
        return null;
      }
      const total = entry.totalPages;
      if (!total) {
        return { pageIndex, fraction: null, done: false, label: `page ${pageIndex + 1}` };
      }
      const page = Math.min(pageIndex + 1, total);
      return {
        pageIndex,
        fraction: pageIndex / total,
        done: page >= total,
        label: `page ${page} of ${total}`,
      };
    }

    if (type === "text/html" && state && typeof state.scrollYPercent === "number") {
      const pct = Math.max(0, Math.min(100, state.scrollYPercent));
      return {
        pageIndex: null,
        fraction: pct / 100,
        done: pct / 100 >= this.DONE_FRACTION,
        label: `scrolled ${Math.round(pct)}%`,
      };
    }

    // EPUB positions (CFI) can't be turned into a fraction reliably
    return null;
  },

  async readReaderState(att) {
    try {
      const file = Zotero.Attachments.getStorageDirectory(att);
      file.append(".zotero-reader-state");
      if (!file.exists()) {
        return null;
      }
      return JSON.parse(await Zotero.File.getContentsAsync(file.path));
    } catch (e) {
      return null;
    }
  },

  // ---------------------------------------------------------------
  // Item pane section (details and chosen pages for one item)
  // ---------------------------------------------------------------

  SECTION_BODY: `
    <html:div class="readingtime-section" style="display: flex; flex-direction: column; gap: 8px; padding-block: 4px;">
      <html:div class="rt-summary" style="font-weight: 600;"></html:div>
      <html:div class="rt-details" style="opacity: 0.8; line-height: 1.4;"></html:div>
      <html:div class="rt-edit" style="display: flex; flex-direction: column; gap: 6px;">
        <html:label style="display: flex; flex-direction: column; gap: 2px;">
          <html:span>Pages to read (printed page numbers)</html:span>
          <html:input class="rt-pages" type="text" placeholder="All pages, or e.g. 45-89, 120-150"/>
        </html:label>
        <html:label class="rt-offset-row" style="display: flex; flex-direction: column; gap: 2px;">
          <html:span>PDF page offset (PDF page = printed page + offset)</html:span>
          <html:input class="rt-offset" type="text" inputmode="numeric" placeholder="Automatic"/>
        </html:label>
        <html:div class="rt-note" style="opacity: 0.7; font-size: 0.9em;"></html:div>
        <html:div class="rt-error" style="color: var(--accent-red, #d00); font-size: 0.9em;"></html:div>
      </html:div>
    </html:div>`,

  registerSection() {
    if (!Zotero.ItemPaneManager || typeof Zotero.ItemPaneManager.registerSection !== "function") {
      this.log("item pane sections not supported");
      return;
    }
    this._sectionKey = Zotero.ItemPaneManager.registerSection({
      paneID: "readingtime-section",
      pluginID: this.id,
      header: { l10nID: "readingtime-section-header", icon: this.rootURI + "icon.svg" },
      sidenav: { l10nID: "readingtime-section-sidenav", icon: this.rootURI + "icon.svg" },
      bodyXHTML: this.SECTION_BODY,
      onInit: ({ body, refresh }) => this.initSection(body, refresh),
      onItemChange: ({ item, setEnabled }) => {
        setEnabled(!!item && (item.isRegularItem() || item.isAttachment()));
      },
      onRender: (props) => this.renderSection(props),
      onAsyncRender: (props) => this.renderSectionAsync(props),
    });
  },

  initSection(body, refresh) {
    const save = async () => {
      const item = body._readingTimeItem;
      if (!item || !item.isRegularItem() || !body._readingTimeEditable) {
        return;
      }
      const error = body.querySelector(".rt-error");
      error.textContent = "";
      try {
        await this.saveSelection(item,
          body.querySelector(".rt-pages").value,
          body.querySelector(".rt-offset").value);
      } catch (e) {
        error.textContent = e.message;
        return;
      }
      await refresh();
    };
    for (const cls of [".rt-pages", ".rt-offset"]) {
      const input = body.querySelector(cls);
      input.addEventListener("change", save);
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          input.blur();
        }
      });
    }
  },

  renderSection({ body, item, editable, setSectionSummary }) {
    body._readingTimeItem = item;
    body._readingTimeEditable = editable;
    const isRegular = item.isRegularItem();
    const edit = body.querySelector(".rt-edit");
    edit.hidden = !isRegular;
    edit.style.display = isRegular ? "flex" : "none";
    const pagesInput = body.querySelector(".rt-pages");
    const offsetInput = body.querySelector(".rt-offset");
    pagesInput.disabled = !editable;
    offsetInput.disabled = !editable;
    body.querySelector(".rt-error").textContent = "";
    const sel = this.getSelection(item);
    const doc = body.ownerDocument;
    if (doc.activeElement !== pagesInput) {
      pagesInput.value = sel ? sel.text.replace(/–/g, "-") : "";
    }
    if (doc.activeElement !== offsetInput) {
      offsetInput.value = sel && sel.offset !== null ? String(sel.offset) : "";
    }
    body.querySelector(".rt-offset-row").style.display = sel ? "flex" : "none";
    body.querySelector(".rt-summary").textContent = "Calculating…";
    body.querySelector(".rt-details").textContent = "";
    body.querySelector(".rt-note").textContent = "";
    if (setSectionSummary) {
      setSectionSummary("");
    }
  },

  async renderSectionAsync({ body, item, setSectionSummary }) {
    let entry = null;
    try {
      entry = await this.ensureEntry(item);
    } catch (e) {
      entry = null;
    }
    if (body._readingTimeItem !== item) {
      return;
    }
    const est = this.estimate(item, entry);
    const summary = body.querySelector(".rt-summary");
    const details = body.querySelector(".rt-details");
    const note = body.querySelector(".rt-note");
    if (!est) {
      summary.textContent = "No estimate";
      details.textContent = item.isRegularItem()
        ? "No indexed text and no page count. Enter the pages to read, or index the attachment."
        : "This attachment has no indexed text.";
      return;
    }
    const time = this.formatCellData(this.encode(est.minutes, est.flags, ""));
    let text = `Reading time: ${time}`;
    let progress = null;
    try {
      progress = await this.ensureProgress(entry);
    } catch (e) {
      progress = null;
    }
    if (body._readingTimeItem !== item) {
      return;
    }
    const left = this.estimateLeft(item, entry, progress, est);
    if (left) {
      text += left.done ? " · Done" : ` · ${this.formatMinutes(left.minutes)} left`;
    }
    summary.textContent = text;
    if (setSectionSummary) {
      setSectionSummary(time);
    }
    const lines = [est.tooltip];
    if (left) {
      lines.push(`Reading position: ${left.label}`);
    }
    details.textContent = lines.join("\n");
    details.style.whiteSpace = "pre-line";
    if (est.selection) {
      const off = this.getOffset(item, entry, est.selection);
      note.textContent = `Offset ${off.offset >= 0 ? "+" : ""}${off.offset} (${off.source}). `
        + "Only used for Time Left."
        + (off.source === "assumed"
          ? " Add an annotation in the PDF, or enter the offset, if the printed page numbers differ from the PDF's."
          : "");
    } else if (item.isRegularItem()) {
      note.textContent = "Leave empty to count the whole item. Saved in the Extra field.";
    }
  },

  // ---------------------------------------------------------------
  // Total for selected items
  //
  // Zotero 11 has library tabs: each tab is a "library view" with its own
  // items list and item pane, created after the window has loaded and
  // reported through onLibraryViewLoad / onLibraryViewUnload. Zotero 7-10
  // have a single items list per window (ZoteroPane.itemsView).
  // ---------------------------------------------------------------

  hasLibraryViews() {
    return parseInt(Zotero.version, 10) >= 11;
  },

  onMainWindowLoad(win) {
    if (this._windows.has(win) || this._shutdown) {
      return;
    }
    this._windows.set(win, {});
    try {
      win.MozXULElement.insertFTLIfNeeded("readingtime.ftl");
    } catch (e) {
      this.log(`could not load strings: ${e}`);
    }
    if (this.hasLibraryViews()) {
      // Views that already exist (e.g. the plugin was enabled while Zotero
      // was running); later ones arrive through onLibraryViewLoad
      const current = win.ZoteroPane && win.ZoteroPane.libraryView;
      if (current) {
        this.onLibraryViewLoad(win, current);
      }
      return;
    }
    this.attachLegacyWindow(win);
  },

  onMainWindowUnload(win) {
    for (const [key, state] of [...this._views]) {
      if (state.win === win) {
        this.detachView(key);
      }
    }
    try {
      const ftl = win.document.querySelector('link[href="readingtime.ftl"]');
      if (ftl) {
        ftl.remove();
      }
    } catch (e) {
      this.log(`window cleanup failed: ${e}`);
    }
    this._windows.delete(win);
  },

  async onLibraryViewLoad(win, libraryView) {
    if (!libraryView || this._views.has(libraryView) || this._shutdown) {
      return;
    }
    const state = this.newViewState(win, libraryView);
    this._views.set(libraryView, state);
    // The items list may still be initialising when the view is reported
    let itemsView = this.itemsViewOf(win, libraryView);
    for (let i = 0; i < 20 && !itemsView; i++) {
      await Zotero.Promise.delay(250);
      if (this._shutdown || this._views.get(libraryView) !== state) {
        return;
      }
      itemsView = this.itemsViewOf(win, libraryView);
    }
    if (!itemsView || !itemsView.onSelect || typeof itemsView.onSelect.addListener !== "function") {
      this.log("library view has no item selection hook; selection total disabled there");
      return;
    }
    state.itemsView = itemsView;
    state.listener = () => this.updateSelectionTotal(libraryView);
    itemsView.onSelect.addListener(state.listener);
  },

  onLibraryViewUnload(win, libraryView) {
    this.detachView(libraryView);
  },

  /** Zotero 7-10: one items list per window. */
  async attachLegacyWindow(win) {
    const state = this.newViewState(win, null);
    this._views.set(win, state);
    // The item list is created asynchronously after the window loads
    for (let i = 0; i < 20 && !(win.ZoteroPane && win.ZoteroPane.itemsView); i++) {
      await Zotero.Promise.delay(500);
      if (this._shutdown || this._views.get(win) !== state) {
        return;
      }
    }
    const zp = win.ZoteroPane;
    const itemsView = zp && zp.itemsView;
    if (itemsView && itemsView.onSelect && typeof itemsView.onSelect.addListener === "function") {
      state.itemsView = itemsView;
      state.listener = () => this.updateSelectionTotal(win);
      itemsView.onSelect.addListener(state.listener);
    } else if (zp && typeof zp.itemSelected === "function") {
      // Fallback: wrap ZoteroPane.itemSelected
      const original = zp.itemSelected;
      state.original = original;
      zp.itemSelected = function (...args) {
        const result = original.apply(this, args);
        Promise.resolve(result).finally(() => ReadingTime && ReadingTime.updateSelectionTotal(win));
        return result;
      };
    } else {
      this.log("no item selection hook found; selection total disabled");
    }
  },

  newViewState(win, libraryView) {
    return {
      win, libraryView, itemsView: null, listener: null, original: null,
      token: 0, observer: null, observedContainer: null, box: null, active: false,
    };
  },

  detachView(key) {
    const state = this._views.get(key);
    if (!state) {
      return;
    }
    state.token++;
    try {
      if (state.itemsView && state.listener && state.itemsView.onSelect) {
        state.itemsView.onSelect.removeListener(state.listener);
      }
      if (state.original && state.win.ZoteroPane) {
        state.win.ZoteroPane.itemSelected = state.original;
      }
      if (state.observer) {
        state.observer.disconnect();
      }
      if (state.box) {
        state.box.remove();
      }
    } catch (e) {
      this.log(`view cleanup failed: ${e}`);
    }
    this._views.delete(key);
  },

  /** Items list of a library view (Zotero 11) or of the window. */
  itemsViewOf(win, libraryView) {
    if (libraryView) {
      if (libraryView.itemsView) {
        return libraryView.itemsView;
      }
      const zp = win.ZoteroPane;
      return zp && zp.libraryView === libraryView ? zp.itemsView : null;
    }
    return win.ZoteroPane ? win.ZoteroPane.itemsView : null;
  },

  /** Every items list currently known, for redrawing the columns. */
  allItemsViews() {
    const views = new Set();
    for (const state of this._views.values()) {
      if (state.itemsView) {
        views.add(state.itemsView);
      }
    }
    for (const win of Zotero.getMainWindows()) {
      const zp = win.ZoteroPane;
      if (zp && zp.itemsView) {
        views.add(zp.itemsView);
      }
    }
    return [...views];
  },

  getSelectedItems(state) {
    const view = state.itemsView;
    if (view && typeof view.getSelectedItems === "function") {
      return view.getSelectedItems() || [];
    }
    return state.win.ZoteroPane.getSelectedItems() || [];
  },

  /**
   * Element that shows "N items selected" in the item pane. With library
   * tabs there can be one per tab, so look inside the view first and
   * otherwise take the one that is visible.
   */
  findMessageBox(state) {
    const selectors = ["#zotero-item-pane-message-box", "item-message-pane"];
    const view = state.libraryView;
    if (view && typeof view.querySelector === "function") {
      for (const sel of selectors) {
        const el = view.querySelector(sel);
        if (el) {
          return el;
        }
      }
    }
    const doc = state.win.document;
    for (const sel of selectors) {
      const all = [...doc.querySelectorAll(sel)];
      const visible = all.find((el) =>
        (typeof el.checkVisibility === "function" ? el.checkVisibility() : true));
      if (visible || all.length) {
        return visible || all[0];
      }
    }
    return null;
  },

  async updateSelectionTotal(key) {
    const state = this._views.get(key);
    if (!state || this._shutdown) {
      return;
    }
    const token = ++state.token;
    let items = [];
    try {
      items = this.getSelectedItems(state);
    } catch (e) {
      return;
    }
    if (items.length < 2) {
      state.active = false;
      if (state.box) {
        state.box.remove();
      }
      return;
    }

    // Let Zotero render its own "N items selected" message first
    await Zotero.Promise.delay(50);
    if (token !== state.token) {
      return;
    }
    state.active = true;
    this.showTotal(state, "Reading time: calculating\u2026", "");

    // Skip attachments whose parent is also selected
    const selectedIDs = new Set(items.map((i) => i.id));
    const relevant = items.filter((i) => (i.isRegularItem() || i.isAttachment())
      && !(i.parentItemID && selectedIDs.has(i.parentItemID)));

    let totalMin = 0;
    let leftMin = 0;
    let withValue = 0;
    let started = 0;
    let approx = false;
    for (const item of relevant) {
      let entry;
      try {
        entry = await this.ensureEntry(item);
      } catch (e) {
        entry = null;
      }
      if (token !== state.token) {
        return;
      }
      const est = this.estimate(item, entry);
      if (!est) {
        continue;
      }
      withValue++;
      totalMin += est.minutes;
      approx = approx || est.flags !== "";
      let itemLeft = est.minutes;
      const progress = await this.ensureProgress(entry);
      if (token !== state.token) {
        return;
      }
      const left = this.estimateLeft(item, entry, progress, est);
      if (left) {
        started++;
        itemLeft = left.minutes;
      }
      leftMin += itemLeft;
    }

    const without = relevant.length - withValue;
    let main;
    if (!withValue) {
      main = "Reading time: no estimate for the selected items";
    } else {
      main = `Reading time: ${approx ? "~" : ""}${this.formatMinutes(totalMin)}`;
      if (started) {
        main += ` \u00b7 left: ${approx ? "~" : ""}${this.formatMinutes(leftMin)}`;
      }
    }
    let detail = `${withValue} of ${relevant.length} items with an estimate`;
    if (without) {
      detail += ` \u00b7 ${without} without`;
    }
    if (started) {
      detail += ` \u00b7 ${started} started`;
    }
    this.showTotal(state, main, detail);
  },

  showTotal(state, main, detail) {
    const win = state.win;
    const doc = win.document;
    const container = this.findMessageBox(state);
    if (!container) {
      this.log("item pane message box not found; selection total not shown");
      return;
    }
    if (!state.box || state.box.ownerDocument !== doc) {
      const box = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
      box.className = "readingtime-selection-total";
      box.style.cssText = "margin-top: 12px; text-align: center; line-height: 1.5;";
      const mainEl = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
      mainEl.className = "readingtime-main";
      mainEl.style.fontWeight = "600";
      const detailEl = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
      detailEl.className = "readingtime-detail";
      detailEl.style.opacity = "0.7";
      detailEl.style.fontSize = "0.9em";
      box.append(mainEl, detailEl);
      state.box = box;
    }
    state.box.querySelector(".readingtime-main").textContent = main;
    state.box.querySelector(".readingtime-detail").textContent = detail;
    if (state.box.parentNode !== container) {
      container.append(state.box);
    }
    // Zotero rewrites the message box when the selection changes; put the
    // total back if it gets removed while several items are selected.
    if (!state.observer || state.observedContainer !== container) {
      if (state.observer) {
        state.observer.disconnect();
      }
      state.observer = new win.MutationObserver(() => {
        if (state.active && state.box && state.box.parentNode !== container) {
          container.append(state.box);
        }
      });
      state.observer.observe(container, { childList: true });
      state.observedContainer = container;
    }
  },

  // ---------------------------------------------------------------
  // Persistent cache (word counts survive restarts)
  // ---------------------------------------------------------------

  getPersistFile() {
    const file = Zotero.File.pathToFile(Zotero.DataDirectory.dir);
    file.append(this.CACHE_FILE);
    return file;
  },

  async loadPersisted() {
    this._persisted.clear();
    try {
      const file = this.getPersistFile();
      if (!file.exists()) {
        return;
      }
      const data = JSON.parse(await Zotero.File.getContentsAsync(file.path));
      if (!data || data.version !== this.CACHE_VERSION || !data.entries) {
        return;
      }
      for (const [id, value] of Object.entries(data.entries)) {
        if (value && value.fp && value.entry) {
          this._persisted.set(parseInt(id, 10), value);
        }
      }
      this.log(`loaded ${this._persisted.size} cached word counts`);
    } catch (e) {
      this.log(`could not load cache: ${e}`);
    }
  },

  async savePersisted() {
    this._persistDirty = false;
    try {
      const entries = {};
      for (const [id, value] of this._persisted) {
        entries[id] = value;
      }
      const json = JSON.stringify({ version: this.CACHE_VERSION, entries });
      await Zotero.File.putContentsAsync(this.getPersistFile().path, json);
    } catch (e) {
      this.log(`could not save cache: ${e}`);
    }
  },

  async schedulePersist() {
    this._persistDirty = true;
    if (this._persistScheduled || this._shutdown) {
      return;
    }
    this._persistScheduled = true;
    await Zotero.Promise.delay(5000);
    this._persistScheduled = false;
    if (this._persistDirty && !this._shutdown) {
      await this.savePersisted();
    }
  },

  forgetPersisted(id) {
    if (this._persisted.delete(id)) {
      this.schedulePersist();
    }
  },

  sameFingerprint(a, b) {
    return !!a && !!b && a.path === b.path && a.mtime === b.mtime && a.size === b.size;
  },

  // ---------------------------------------------------------------
  // Concurrency, refresh and invalidation
  // ---------------------------------------------------------------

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
      for (const view of this.allItemsViews()) {
        if (view.tree && typeof view.tree.invalidate === "function") {
          view.tree.invalidate();
        }
      }
    } catch (e) {
      this.log(`tree redraw failed: ${e}`);
    }
  },

  onNotify(event, type, ids) {
    if (type === "setting" || type === "tab") {
      // Reading positions are stored as settings and saved when a reader
      // tab closes; recompute them lazily.
      if (this._progress.size) {
        this._progress.clear();
        this.scheduleRefresh();
      }
      return;
    }
    if (type !== "item") {
      return;
    }
    let changed = false;
    for (const id of ids) {
      if (this._cache.delete(id)) {
        changed = true;
      }
      if (this._progress.delete(id)) {
        changed = true;
      }
      if (event === "delete") {
        this.forgetPersisted(id);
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
