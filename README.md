# Zotero Reading Time

A Zotero 7 plugin that adds a **Reading Time** column to the item list.

## Features

**Reading Time column.** Estimated time to read each item. Turn it on
by right-clicking any column header in the item list.

- The estimate is based on the word count of Zotero's full-text index
  for each item's attachments (PDF, EPUB, web snapshot). A regular item
  uses the attachment with the most words, so a PDF and a snapshot of the
  same article are not added together.
- Zotero sometimes indexes only part of a document, because of the limits
  under *Settings → Search*. In that case the count is scaled up to the
  whole document and shown with `~`.
- Items without indexed text are estimated from the *Pages* or
  *# of Pages* field (400 words per page by default) and shown with `≈`.
- Values look like `12 min` or `1 h 25 min`, and sorting the column sorts
  by minutes.
- Values for items where only some pages are counted are shown with `§`
  (see *Reading Time section* below).

**Time Left column.** For documents opened in Zotero's reader, this shows
the time left from the last reading position. Finished documents show
`Done` and unopened documents stay blank. It works for PDFs, using the
last page read, and for web snapshots, using how far you have scrolled.
EPUBs are not supported.

**Total for selected items.** When several items are selected, the item
pane shows their combined reading time and the time left, plus how many
of the selected items have an estimate.

**Reading Time section.** Select a single item to see a *Reading Time*
section in the item pane. It shows the details behind the estimate:
words, pages, how much was indexed, whether a reference list was left
out, and the reading position.

For a regular item you can also choose **pages to read**, using printed
page numbers, e.g. `45-89, 120-150`. Only those pages are counted: the
time is the chosen share of the document's pages, or chosen pages ×
words per page when there is no indexed text. The choice is saved in the
item's *Extra* field as `Reading pages: 45-89, 120-150`, so it syncs and
can also be edited there. Leave the field empty to count the whole item.

Time Left needs to know which PDF page each printed page is on. This is
detected from your annotations in the PDF, or from the *Pages* field for
articles and chapters. It can also be set by hand as an offset (PDF page =
printed page + offset), which is saved as `Reading pages offset: 16`.

**Faster start-up.** Word counts are saved in `readingtime-cache.json` in
the Zotero data directory. A document's text is only read again when its
full-text index changes.

## Settings

*Settings → Reading Time*:

- **Reading speed** in words per minute (default 238).
- **Leave out the reference list.** Stops counting at the last heading
  such as "References", "Bibliography" or "Litteratur" in the second half
  of the document. This only applies to fully indexed documents.
- **Words per page** for estimates from the *Pages* field (default 400).

## Install

1. Run `./build.sh`. This creates `build/zotero-readingtime-<version>.xpi`.
2. In Zotero, go to *Tools → Plugins*, click the gear icon and choose
   *Install Plugin From File…*, then select the `.xpi`.
3. Right-click any column header in the item list and enable
   **Reading Time** and, if wanted, **Time Left**.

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
