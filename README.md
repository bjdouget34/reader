# Flex Reader

A small ebook reader for EPUB and PDF that runs in a browser, stores books on
the device, and remembers where you left off. Built to work with no connection.

There is no build step and no framework. Edit a file, refresh the page, see the
change. That is the whole point of the design.

## Running it

```bash
npm start
```

Then open <http://localhost:8080>. A plain `file://` page cannot register a
service worker or load ES modules, which is why there is a small server.

`npm start` needs nothing installed — `serve.js` uses only Node's standard
library. The `node_modules` directory here exists solely to re-vendor pdf.js
(`npm run vendor`) and is not needed to run or use the app.

## What it does

- Add `.epub` and `.pdf` files. They are copied into the browser's IndexedDB,
  so a book never needs the network again.
- Remembers your place. For EPUB that is a CFI, an exact pointer into the text
  that survives font-size changes. For PDF it is the page plus how far down it
  you were, stored as one number (`157.4607` is 46% of the way down page 157),
  so reopening restores the scroll itself and survives a zoom or a rotation in
  between. A bare page number saved by an older build still reads correctly, as
  the top of that page.
- The top line stays the top line. Turn the tablet, change the text size or hide
  the toolbar and the page is re-cut to start at the same line, rather than
  wherever that line happens to fall. (Lines are longer sideways, so it may not
  be the same first word.)
- Library with covers and progress, most recently read first.
- Six colour themes, picked from a dropdown in the toolbar: light, sepia,
  dark, amber on black, green on black, and high contrast. PDFs cannot be
  recoloured properly, only filtered, so their themes are approximations.
- Text size for EPUB, zoom for PDF. Both remembered.
- Table of contents where the book has one.
- **Footnotes in place.** Tap a footnote marker and the note appears at the
  foot of the page instead of throwing you to the back of the book. A long
  note is trimmed with a *Read in full* button that opens it as a page.
- **A way back.** Following any link out of the text -- an endnote asterisk,
  say -- offers a back button that returns you to the exact spot you left.
- **A toolbar that gets out of the way.** Collapse it once your settings are
  how you want them; a small chevron at the top edge brings it back. The
  choice is remembered.
- **Selectable PDF text.** pdf.js draws an invisible text layer over the page
  image, aligned to the pixel, so you can select and copy. Scanned PDFs have no
  text in them, so there is nothing to select on those.
- **Highlights in four colours, for both formats.** Select text however your
  device likes, then tap **✎ Highlight** in the toolbar; the colour bar docks to
  the bottom of the screen, clear of the platform's own Copy / Share menu.
  Nothing appears on its own: earlier versions tried to tell a page tap from a
  deliberate press and Android kept reporting the gesture differently, so the
  trigger is now a button and there is no gesture left to misread. Highlights
  are stored with the book, redrawn when you reopen it, and listed in the
  Highlights panel -- tap one to jump to it, or tap it in the text to recolour
  or remove it.

  An epub highlight is anchored by CFI, a pdf one by page plus rectangles
  expressed as fractions of the page, so it holds at any zoom. A pdf highlight
  is geometry rather than marked-up text, so it cannot be quite as precise at
  the ends of a line.
- **Search inside a book**, EPUB or PDF. `Ctrl+F` (or the Search button) opens
  the panel; results stream in as the scan runs, with the match highlighted in
  each excerpt and a page number for PDFs. Click a result to jump there.
  Closing the panel cancels a scan in progress.
- **An audiobook player**, for EPUB and PDF alike. Tap **🎧 Audio** in the
  toolbar and pick the audiobook -- one file, or every file in its folder at
  once. It is stored on the device with the book, so it plays offline, and it
  resumes where you stopped listening. A bar across the top of the page has
  play, back and forward 30 seconds, a position bar across the whole book,
  speed, and a track list with Replace and Remove under ⋯. The toolbar's 🎧 or
  the bar's own ⌃ hides it; with the toolbar collapsed too, a small 🎧 beside
  the ⌄ brings it back. Hidden is not stopped, and the lock screen and
  headphone buttons work, because it is a real audio element rather than
  speech synthesis.

  A folder of chapter files plays in natural order (Part 2 before Part 10) as
  one book; covers and playlists in the folder are passed over. Whether a file
  plays is decided by letting the browser read its header, not by its name.
  MP3, M4A, M4B, AAC, OGG, WAV and FLAC play; Audible files and Apple
  copy-protected ones are refused with a note saying why.

  **WMA is converted on the device.** No browser plays Windows Media, so
  picking WMA files brings up a dialog offering to convert them to MP3 there
  and then, with ffmpeg compiled to WebAssembly (`lib/ffmpeg/`) running in a
  worker. It shows progress and the time left as measured on that device,
  keeps the screen on, and can be cancelled; the MP3s (mono, 64 kbps -- plenty
  for a voice, 29 MB an hour) then go in like any picked file. The converter is
  32 MB (10 MB downloaded) and is fetched only the first time it is used, then
  cached for offline use. Copy-protected WMAs are detected from their header
  and refused, since nothing can convert those. On this PC a two-hour book took
  about 75 seconds; a tablet will be slower.

  `tools/convert-wma.ps1` does the same on a PC, with VLC
  (`pwsh -File tools\convert-wma.ps1 "<folder>"`): MP3s at 96 kbps stereo into
  a new `<folder> (MP3)` beside the original, which is left alone; DRM-protected
  WMAs are named and skipped; each result is checked against the source's
  length. It converts about an hour of audio a minute.

  Audiobooks live in their own IndexedDB store so
  listing the library never reads them; the listening position is kept in
  localStorage so saving it every few seconds does not rewrite the book's file.
  **Chapters in an M4B or M4A are read** when it is added, and the book is then
  navigated by them: the bar shows "Ch 12/69" and opens the chapter list, the
  list starts scrolled to the chapter playing and has Previous and Next, and
  the lock screen's and headphones' previous / next step by chapter. A folder
  of plain MP3s works exactly as before, one part per file. Both ways MP4 files
  record chapters are read -- Apple's chapter track and Nero's `chpl` list,
  Apple's preferred -- by `js/mp4-chapters.js`, which reads only the file's
  index (8 MB of a 374 MB book) and each title's few bytes, never the audio.
  The sample M4B carries both, and they agree on all 69 titles and every start
  to the millisecond. An M4B added before chapters were read gets them when
  its book opens.

  **MP3 chapters are read too**, by `js/mp3-chapters.js`, from the ID3 tag at
  the front of each file: the standard CHAP frames, and OverDrive's
  "MediaMarkers" -- what library audiobooks (Libby / OverDrive) carry, and what
  the sample Middlemarch has. OverDrive marks chapters AND sections every few
  minutes, named after their first line, so a book that mixes the two shows
  chapters in bold with their sections beneath; Previous / Next and the bar step
  and name by chapter. A title prefix every marker shares ("Middlemarch
  (Unabridged): ") is dropped. On the sample: 362 markers across 28 files,
  matching an independent count exactly, sorting into 88 chapters -- the
  novel's Prelude, 86 chapters and Finale -- and 274 sections, with a file that
  opens mid-chapter placed in the chapter before. An MP3 audiobook added under
  v20 or earlier gets its chapters read when its book opens.
- **Speed read**, for EPUB and PDF. One word at a time in a fixed spot
  (rapid serial visual presentation), starting from the first word on the page
  you were on. Each word is centred on a highlighted letter a little left of its
  middle, so the eye has one point to rest on. Commas, sentence ends and
  paragraph breaks hold longer, as do long words and numbers, and the first few
  words after Play are eased in. Tap anywhere in the middle to pause; paused, the
  whole sentence shows with the current word underlined. Back and forward move a
  sentence at a time; speed runs 100-1000 words a minute and is remembered. The
  screen is kept awake while it plays. Done returns the book to the word where
  you stopped. PDF text has its page numbers dropped and words hyphenated across
  a line break joined back up. Comprehension does fall as speed rises -- mainly
  because you can no longer glance back -- so it suits straightforward reading
  in bursts better than dense material, and it skips anything that is a picture.
  All in `js/speed-read.js`; each engine only supplies the words.
- **PDFs scroll continuously** rather than turning pages, which is what makes
  zooming in usable: past the bottom of a page you simply keep scrolling into
  the next. Only the pages near the screen are drawn and far-off ones are
  freed, so a 446-page book opens in about 200 ms and holds six canvases at
  most. Zoomed in, a page can be panned to either edge. Contents, search
  results and the Highlights list all scroll to the spot rather than the top of
  its page.
- **Make an EPUB from a PDF**, on the device. **Make EPUB** in a PDF's toolbar
  lays its text out again as an EPUB, which then resizes and takes the colour
  themes properly, and adds it to the library beside the PDF (making it again
  replaces the earlier copy). A PDF does not know what a paragraph is, so
  `js/pdf-text.js` reads the layout: lines by baseline; page numbers and
  running heads by repetition in the margins; paragraphs from gaps, lines that
  stop short (the next word would have fitted -- which copes with ragged-right
  text), bullets and indents; headings from size, bold, capitals, centring,
  or a slightly bigger gap; chapters from the page break before them; columns
  by the XY cut; a hyphen at a line end kept or dropped by how the book writes
  that word elsewhere. Pictures are cut out where they sit by drawing the page;
  tables, and scanned pages, are kept as pictures of the page, since they
  cannot be reflowed. The original page breaks are kept as markers. Checked
  against Super System (27 chapters, 18 pictures), Super System 2 (446 pages in
  about 4 s on a PC; 35 chapters, ~560 sections) and the ASNT practice (tables,
  two columns), with 33 of 33 mutants killed. Highlights on the PDF are not
  carried across, and a scanned PDF with no text is refused rather than turned
  into an EPUB of pictures.
- EPUB page turns: click the arrows, press the arrow keys, or swipe / tap the left
  and right edges on a touch screen. Every turn is animated -- the page drifts
  out against the direction of travel and settles back from the far side. The
  motion is deliberately not built on `scroll-behavior: smooth`; see
  `js/turn-animation.js` for why that only worked on about half the turns.
  Behind `prefers-reduced-motion`, so a device asking for less movement gets
  none.
- `Esc` closes the toolbar, then the drawers, then returns to the library.

## Which pdf.js build, and why

`lib/` holds pdf.js's **legacy** build, not its modern one. The modern build
calls brand-new JavaScript features directly -- `Promise.try` on every message
to its worker, `Map.prototype.getOrInsertComputed`, `Math.sumPrecise` -- with
no fallback, so on a browser that has not caught up, such as Safari on an
iPhone that is not on the latest iOS, every PDF failed with a bare "could not
be opened" while EPUBs worked. The legacy build is the same library with those
features supplied for older browsers, for about 100 KB more. `npm run vendor`
copies from `legacy/build/` for that reason; do not point it back at `build/`.

## Putting it on a tablet

The app is static files, so any HTTPS host works — GitHub Pages is the usual
choice. Push the folder, enable Pages, open the URL on the tablet, and use
"Add to Home screen". It then launches without browser chrome and works offline.

HTTPS is not optional: service workers, and therefore offline use, are refused
on plain `http://` for anything except `localhost`. Serving this from your PC's
LAN address will load but will not cache for offline.

Books do not sync. They live in whichever browser you added them to, so a book
you want on the plane has to be added on the tablet.

## One thing to check yourself

Offline caching could not be verified in the browser used to build this, which
blocks service worker registration entirely — even a one-line worker fails
there. Everything else in the list above was tested and works. To confirm
offline works for you, load the app in Chrome or Edge, then in DevTools:

- Application → Service Workers should show `sw.js` as activated
- Application → Cache Storage should list `my-reader-v2` with ~31 entries
- Tick Network → Offline and reload; the app and your books should still open

If registration fails, the console message says why.

## Layout

| File | What lives there |
|---|---|
| `index.html` | Both screens: library and reader |
| `css/app.css` | Everything visual. Theme colors are the tokens at the top |
| `js/app.js` | Library grid, importing, the reader's buttons |
| `js/db.js` | IndexedDB. One store, one record per book |
| `js/reader.js` | Chooses an engine, and owns saving your position |
| `js/epub-engine.js` | EPUB, via epub.js |
| `js/pdf-engine.js` | PDF, via pdf.js |
| `js/settings.js` | Theme and size preferences, palettes, highlight colours |
| | Adding a theme means one entry in `THEMES` plus one `body[data-theme=…]` block in `css/app.css`. The picker builds itself from the first. |
| `sw.js` | Offline cache |
| `serve.js` | The local server |
| `tools/make-icons.js` | Regenerates the app icons |
| `tools/convert-wma.ps1` | Converts WMA audiobooks to MP3 with VLC, since no browser plays WMA |
| `lib/` | Vendored epub.js, JSZip, pdf.js, ffmpeg. Committed on purpose |
| `js/audio-player.js` | The audiobook player: storage, playback, the bar, the lock screen |
| `js/mp4-chapters.js` | Chapter markers out of an M4B / M4A |
| `js/mp3-chapters.js` | Chapter markers out of an MP3's ID3 tag, CHAP and OverDrive |
| `js/wma-convert.js` | WMA to MP3 on the device: the header check, the dialog, the progress |
| `js/wma-worker.js` | Runs ffmpeg on one file, streaming the MP3 out in pieces |
| `js/pdf-text.js` | PDF to EPUB, the layout reading and the EPUB packing. No DOM, so it runs in Node too |
| `js/pdf-to-epub.js` | PDF to EPUB, the browser side: reading pages, drawing pictures, the dialog |
| `js/convert-dialog.js` | The dialog, wake lock and time-left estimate both converters share |
| `js/speed-read.js` | Speed reading: the screen, the timing and the controls |
| `js/turn-animation.js` | Page-turn motion, shared by both engines |
| `lib/pdf-textlayer.css` | Text layer rules copied from pdf.js. Do not hand-edit |

Both engines expose the same shape — `next`, `prev`, `goto`, `setTheme`,
`setScale`, `scaleLabel`, `destroy`, plus a `capabilities` object — so `app.js`
never checks which format is open, it asks what the engine can do. If you add a
third format, match that interface and the UI comes free.

## Changing things

A few starting points, roughly easiest first:

- **A new theme.** Add a block to `css/app.css` next to the others, an entry in
  `THEMES` in `js/settings.js`, and a button in `index.html`.
- **Remember the last book and reopen it on launch.** The record already has
  `lastRead`; open the newest one at the end of `js/app.js`.
- **A note attached to a highlight.** The record already carries a `text` field
  per highlight; add a `note` beside it and a textarea in the toolbar.
- **Footnotes for PDFs.** A PDF's links are annotations rather than markup, so
  this needs `page.getAnnotations()` rather than the DOM walk the epub engine
  does.
- **Export your highlights.** They are plain objects in IndexedDB, so this is a
  loop and a `Blob` download.
- **Cache the extracted text per book** so repeat searches are instant. Search
  currently re-parses every section or page each time, which is fast enough on
  these books but is pure repeated work.
- **Search across the whole library** rather than one book at a time. That
  really wants the text cache above first.
- **Sync between devices.** The honest answer is that this needs a server, and
  it is a much bigger job than everything above.

## If the page does not fill the screen

The toolbar wraps (`flex-wrap: wrap` on `.bar`) and that is load-bearing. On a
narrow screen its contents need more width than the screen has, and a document
wider than the viewport makes Android Chrome shrink the whole page to fit. The
page then sits at 90%, the document is sized to the layout viewport while the
browser shows the larger visual viewport, and the difference appears as a band
of empty background down the right and bottom. It looks exactly like a layout
bug and no layout work inside the page can close it. Anything added to that
toolbar should be checked at 600px wide.

Reading margins are an inset on `#viewer` in `css/app.css` -- 28px a side,
44px from 700px wide, 72px from 1100px -- and they apply to EPUB only, since a
PDF page carries its own printed margins. Whole pixels at breakpoints rather
than a percentage: epub.js paginates by scrolling one column at a time, and a
fractional column width means the rounding drifts a fraction of a pixel per
page turn. For the same reason the engine floors the box it hands epub.js, so
the column always fits inside the box rather than being rounded up past it.

The collapse control is pinned to the top right rather than flowed with the
rest of the toolbar, and sits in the same place whether the bar is open or
shut. In the flow it would move to wherever the last wrapped row happened to
finish, and move again every time a button was added. `.bar.reader-bar` keeps a
padding-right clear for it -- written with that specificity so the
narrow-screen block cannot override it on source order.

Check the browser's zoom before suspecting the layout. Open the app with
`?debug` in the URL: it prints the window, document and visual viewport sizes,
and warns outright when the page is zoomed below 100%.

A page pinched to 90% is sized to the layout viewport while the browser shows
the larger visual viewport, and the difference appears as a band down the right
and bottom with nothing in it -- which looks exactly like a layout bug and
cannot be fixed by any amount of layout work inside the page. `minimum-scale=1`
in the viewport meta prevents the pinch-out; zooming in is still allowed.

The `SHORT` line in the debug readout is the honest test of the app's own
layout: it is how far the book's page falls short of the box it should fill,
and both figures should be 0.

## Where the theme lives

The theme attribute goes on `<html>`, and the tokens are declared on
`:root[data-theme="…"]`, not on `body`. That is load-bearing rather than
stylistic: `html` paints `var(--bg)` too, and with the tokens on `body` the
root resolved `--bg` from the default block and stayed white in every theme.
Body normally covers it, so a desktop browser never shows it -- but on Android
the visual viewport does not always match what `height: 100%` resolves against,
and that white root showed through down the right and bottom edges, behind the
toolbar as well. It read as a layout bug for a long time.

## Touch and hover

Every `:hover` style lives inside a single `@media (hover: hover)` block near
the bottom of `css/app.css`, and that is not tidiness. On a touch screen the
hover state does not follow a finger -- it sticks to whatever you last tapped
until you tap something else. The page-turn zones are full-height buttons down
each side of the page, so an ordinary `button:hover { background }` painted an
opaque strip over the text on the side you tapped and left it there until you
tapped the page again. It looked exactly like a layout bug and was invisible on
a desktop, where the mouse moves the hover away at once.

If you add a hover style, put it in that block, and put nothing there that a
touch user needs.

Both engines also watch the element they render into with a `ResizeObserver`,
not just `window.resize`. Collapsing the toolbar changes the height of that box
without the window resizing at all, and epub.js only re-measures when told to --
so the iframe kept the height it was built with while the stage around it grew,
leaving a band of bare container down one edge. Anything that changes the size
of the reading area needs to reach that observer.

## Getting an update onto a device

The library footer shows the build (`v3`). If a device is not behaving like the
code you just pushed, look there first -- it answers "is this actually running
the new version?" without guesswork.

Two things make an update land rather than linger:

- The service worker fetches app files with `{ cache: 'no-cache' }`. A plain
  `fetch()` inside a worker still goes through the browser's HTTP cache, and
  GitHub Pages serves with `max-age=600`, so "network first" could otherwise
  return a ten-minute-old file without touching the network and then cache it.
- It registers with `updateViaCache: 'none'` and reloads once when a new worker
  takes over. A tablet keeps a PWA alive for days, so without that you keep
  running old code until you remember to close it properly.

Bump `BUILD` in `js/settings.js` and `CACHE` in `sw.js` together when you
deploy something you need to be able to confirm arrived.

## Known edges

- DRM-protected files will not open, and are now refused at import with the
  reason rather than shelved as an entry that fails whenever it is tapped.
  Books from Kindle, Apple Books and Google Play are locked to those apps, and
  so are many standards documents -- ASTM's, for one, use an encryption handler
  no general reader implements.
- PDF bookmarks are the document outline, which is what Contents reads. Links
  inside a PDF -- to another page or to a website -- are annotations rather than
  markup, and are not wired up yet.
- Highlighting is EPUB-only. A PDF has no text to mark up -- only coordinates --
  so highlights there mean drawing boxes, which is a separate job. The
  Highlights button is disabled while a PDF is open.
- Scanned PDFs hold page images rather than text, so on those there is nothing
  to select and nothing to find. Both sample PDFs here turned out to be real
  text throughout, cover page aside.
- Search stops at 300 matches per book. A common word hits that instantly, and
  the panel says so; a longer phrase is the answer. Each search re-reads the
  book, so a broad term on a 450-page PDF takes a second or two.
- The text runs the full width of the screen; the side margins are whatever the
  book's own stylesheet asks for. To pull the text in from the edges, give
  `#viewer` in `css/app.css` a left/right inset -- never pad the book's markup,
  for the reason noted in that rule.
- Very large PDFs render a page at a time, so page turns on a slow tablet are
  not instant. `MAX_CANVAS_PIXELS` in `js/pdf-engine.js` caps memory use.
- Zooming a PDF past fit-to-width means panning sideways to read, which is the
  nature of a fixed page. Each page turn returns you to the left edge.
- A PDF with no outline shows no contents button. That is the file, not a bug.
- Twice during development a book failed to open on the first try and hung on a
  blank page, in a browser that was also failing at unrelated things. It did not
  recur across many later attempts, including cold starts. `js/reader.js` now
  caps the wait at 30 seconds and reports it rather than hanging, so if you ever
  see "took too long to open", that is this.
- The generated icons are deliberately plain. `npm run icons` after editing
  `tools/make-icons.js`.
- Press-and-hold is 350ms (`LONG_PRESS_MS` in `js/epub-engine.js`). Raise it if
  taps still select text on your device, lower it if holding feels sluggish.
- A note shown in place is trimmed at 700 characters (`NOTE_MAX_CHARS`, same
  file). Past that it opens as a page instead, because a strip covering half the
  screen is worse than a page turn.
- Footnotes are epub-only. The epub engine finds them by resolving the link's
  fragment in the book's own markup; a PDF has no equivalent to walk.
- Notes are stripped to inline formatting -- italics and small caps survive,
  everything else is unwrapped to plain text. Books can carry scripts and
  styles, and neither belongs in a footnote strip.
