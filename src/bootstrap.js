/* global Services, ReadingTime */
var ReadingTime;

function install() {}

async function startup({ id, version, rootURI }) {
  Services.scriptloader.loadSubScript(rootURI + "readingtime.js");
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

function shutdown() {
  if (ReadingTime) {
    ReadingTime.shutdown();
  }
  ReadingTime = undefined;
}

function uninstall() {}
