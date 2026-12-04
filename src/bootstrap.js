/* global Services, ReadingTime */
var ReadingTime;

function install() {}

async function startup({ id, version, rootURI }) {
  Services.scriptloader.loadSubScript(rootURI + "readingtime.js");
  ReadingTime.init({ id, version, rootURI });
  await ReadingTime.startup();
}

function shutdown() {
  if (ReadingTime) {
    ReadingTime.shutdown();
  }
  ReadingTime = undefined;
}

function uninstall() {}
