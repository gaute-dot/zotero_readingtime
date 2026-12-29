/* global Services, ReadingTime */
var ReadingTime;

function install() {}

function loadScript(url) {
  // Zotero 11 (Firefox 153) only loads jar:/file: scripts with
  // allowUnsafeURL; older versions ignore the option.
  if (typeof Services.scriptloader.loadSubScriptWithOptions === "function") {
    Services.scriptloader.loadSubScriptWithOptions(url, { target: globalThis, allowUnsafeURL: true });
  } else {
    Services.scriptloader.loadSubScript(url);
  }
}

async function startup({ id, version, rootURI }) {
  loadScript(rootURI + "readingtime.js");
  ReadingTime.init({ id, version, rootURI });
  await ReadingTime.startup();
}

function onMainWindowLoad({ window }) {
  if (ReadingTime) {
    ReadingTime.onMainWindowLoad(window);
  }
}

function onMainWindowUnload({ window }) {
  if (ReadingTime) {
    ReadingTime.onMainWindowUnload(window);
  }
}

// Zotero 11: one library view per library tab
function onLibraryViewLoad({ window, libraryView }) {
  if (ReadingTime) {
    ReadingTime.onLibraryViewLoad(window, libraryView);
  }
}

function onLibraryViewUnload({ window, libraryView }) {
  if (ReadingTime) {
    ReadingTime.onLibraryViewUnload(window, libraryView);
  }
}

function shutdown() {
  if (ReadingTime) {
    ReadingTime.shutdown();
  }
  ReadingTime = undefined;
}

function uninstall() {}
