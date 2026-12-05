# Zotero Reading Time

A Zotero 7 plugin that adds a **Reading Time** column to the item list.

## How it works

- The estimate is based on the word count of Zotero's full-text index
  for each item's attachments (PDF, EPUB, web snapshot).
- A regular item uses the attachment with the most words. A PDF and a
  snapshot of the same article are therefore not added together.
- Items that have no indexed attachment show an empty cell.
- Zotero sometimes indexes only part of a document, because of the limits
  under *Settings → Search → Full-Text Cache*. In that case the value is
  scaled up to the whole document and shown with a `~` prefix.
- Values are shown as `12 min` or `1 h 25 min`. Sorting the column
  sorts by minutes.

## Settings

*Settings → Reading Time* sets the reading speed in words per minute.
The default is 238 WPM.

## Install

1. Run `./build.sh`. This creates `build/zotero-readingtime-<version>.xpi`.
2. In Zotero, go to *Tools → Plugins*, click the gear icon and choose
   *Install Plugin From File…*, then select the `.xpi`.
3. Right-click any column header in the item list and enable
   **Reading Time**.

If items show no value, make sure their attachments are indexed.
To index an attachment, right-click it and choose *Reindex Item*, or use
*Settings → Search → Rebuild Index*.

## Requirements

Zotero 7 through 10.

## Updates

Zotero checks `updates.json` on the `main` branch about once a day.
You can also check manually under *Tools → Plugins → gear icon →
Check for Updates*.

## Releasing a new version

1. Raise `version` in `src/manifest.json`, for example to `1.0.4`. Also
   raise `strict_max_version` if a new Zotero version is supported.
2. Merge the change into `main`.

The *Release* workflow (`.github/workflows/release.yml`) then runs. It
builds the `.xpi`, publishes a GitHub Release tagged `v<version>`, and
adds the version to `updates.json`. Installed copies of the plugin pick
up the new version at their next update check. If a release for the
version already exists, the workflow does nothing.
