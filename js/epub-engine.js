// EPUB engine, built on epub.js (loaded as a global by index.html).
//
// epub.js concepts worth knowing before you change anything here:
//   rendition  - the paginated view rendered into a container element
//   CFI        - a precise pointer into the text, like
//                "epubcfi(/6/14!/4/2/8,/1:0,/1:23)". Saving one and calling
//                display(cfi) later is the entire bookmark feature.
//   locations  - a generated index of evenly sized chunks. Needed for "43%
//                read", and slow enough on a long book that we cache it.

import { loadSettings, saveSettings, THEMES } from './settings.js';
import { makeTurnAnimator, clearTurnClasses } from './turn-animation.js';

export async function open(record, container, hooks) {
  const book = ePub(record.file);

  // Whole pixels, always. A viewport can be a fractional number of CSS pixels
  // -- 601.6 on the tablet this was chased on -- and epub.js paginates by
  // scrolling exactly one column width at a time. Handed '100%' it rounds the
  // column up to 602 while the box is 601.6, and every page turn slides a
  // further 0.4px out of true: barely visible on page one, a sliver of the next
  // column by the end of a long chapter. Flooring costs a sub-pixel strip at
  // the edge and never accumulates.
  const boxSize = () => {
    const r = container.getBoundingClientRect();
    return {
      width: Math.max(1, Math.floor(r.width)),
      height: Math.max(1, Math.floor(r.height)),
    };
  };

  const initial = boxSize();

  const rendition = book.renderTo(container, {
    width: initial.width,
    height: initial.height,
    flow: 'paginated',
    spread: 'none',
    allowScriptedContent: false,

    // gap: 0 is load-bearing. Left to itself epub.js sets the CSS column width
    // to the full page width and then adds a gap of roughly width/12 on top,
    // so the columns repeat every (page + 64)px while it scrolls by exactly one
    // page. Every turn drifts by that gap: you get a blank strip down one side
    // and the far edge of the text cut off, until something forces a relayout.
    // With no gap the column step is exactly one page. Nothing is lost --
    // only one column is ever on screen, so an inter-column gutter is invisible.
    gap: 0,
  });

  for (const [name, c] of Object.entries(THEMES)) {
    rendition.themes.register(name, {
      body: { background: c.bg, color: c.fg },
      'p, div, span, li, h1, h2, h3, h4': { color: c.fg + ' !important' },
      a: { color: c.fg + ' !important' },
      img: { 'max-width': '100%' },
    });
  }

  const settings = loadSettings();
  rendition.themes.select(settings.theme);
  rendition.themes.fontSize(settings.fontSize + '%');

  // ------------------------------------------------ touch, keys and links
  //
  // All of this is set up before the first display() call, deliberately.
  // epub.js runs content hooks as each section loads, so a hook registered
  // afterwards never runs for the section already on screen -- which once left
  // the opening chapter of every book with no touch handling at all.

  // Text selection is the platform's business, not ours. Earlier versions tried
  // to tell a page tap from a deliberate press so the colour bar could appear
  // on its own, and Android kept reporting the gesture differently -- a
  // long-press-to-select ends by cancelling the pointer rather than releasing
  // it, and a plain tap can select a word anyway. So nothing here watches
  // gestures. We remember whatever is selected, and a button in the toolbar
  // acts on it.
  let remembered = null;      // { anchor: { cfi }, text }

  function clearSelection() {
    try { rendition.getContents()[0]?.window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
  }

  function forgetSelection() {
    remembered = null;
    hooks.onSelectionAvailable?.(null);
  }

  // Always drop the selection before paginating. In paginated mode epub.js
  // moves between pages by setting the container's scrollLeft, and a live
  // selection makes the browser scroll to keep it on screen -- which lands
  // between two columns and shows as a gap down one side of the page.
  // Animating the element rather than the scroll means a turn looks the same
  // whether it scrolls within a chapter or renders the next one.
  const animateTurn = makeTurnAnimator(container);

  function turn(direction) {
    clearSelection();
    forgetSelection();
    return animateTurn(direction, () => navigate(() => (
      direction === 'next' ? rendition.next() : rendition.prev()
    )));
  }

  // Touch and selection handling, registered inside each chapter document as it
  // loads, because the text lives in an iframe we do not otherwise touch.
  rendition.hooks.content.register((contents) => {
    const doc = contents.document;
    let x0 = null, y0 = null;

    // Selection changes never reach the parent document, so this has to be
    // caught in here. Whatever is selected gets remembered, so the toolbar can
    // act on it even after tapping the toolbar collapses the selection itself.
    doc.addEventListener('selectionchange', () => {
      const selection = contents.window.getSelection();
      const text = selection?.toString().trim();
      if (!text) return;                 // deliberately keeps the last one

      try {
        const cfi = contents.cfiFromRange(selection.getRangeAt(0));
        if (!cfi) return;
        remembered = { anchor: { cfi }, text };
        hooks.onSelectionAvailable?.({ text });
      } catch { /* a selection epub.js cannot address */ }
    });

    // Footnote and endnote links. Caught in the capture phase because epub.js
    // installs its own onclick on every internal link, and it would navigate
    // away before we got the chance to show the note in place.
    doc.addEventListener('click', (e) => {
      const el = e.target?.nodeType === 1 ? e.target : e.target?.parentElement;
      const anchor = el?.closest?.('a[href]');
      if (!anchor) return;

      const raw = anchor.getAttribute('href') || '';
      // Leave anything off-book to the browser.
      if (/^(https?:|mailto:|tel:)/i.test(raw)) return;

      e.preventDefault();
      e.stopImmediatePropagation();
      followLink(raw);
    }, true);

    doc.addEventListener('touchstart', (e) => {
      x0 = e.changedTouches[0].clientX;
      y0 = e.changedTouches[0].clientY;
    }, { passive: true });

    doc.addEventListener('touchend', (e) => {
      if (x0 === null) return;
      const dx = e.changedTouches[0].clientX - x0;
      const dy = e.changedTouches[0].clientY - y0;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) {
        turn(dx < 0 ? 'next' : 'prev');
      }
      x0 = y0 = null;
    }, { passive: true });
  });


  // ------------------------------------------------------ keeping your place
  //
  // `position` is the first word of the page you last chose to be on, and only
  // going somewhere -- a turn, a link, a jump -- may change it. Laying the same
  // page out again (rotation, text size, the toolbar or player coming and
  // going, reopening the book) must not.
  //
  // The distinction matters because epub.js can only show whole pages. Turn the
  // tablet and the word you were at lands somewhere in the middle of a page
  // that starts earlier. (alignTop, below, then moves the page to start there.)
  // Take that page's start as the new position, which is what epub.js does left
  // to itself, and turning back shows an earlier page
  // again: each rotation slid you backwards until you hit the chapter's start.
  let position = record.position || null;
  let percent = record.percent || 0;

  // True while what is on screen is `position` laid out afresh, so the page
  // start epub.js reports is not somewhere the reader went.
  let holding = !!position;

  // What the page arithmetic below needs, or null for the layouts it does not
  // cover (right-to-left, vertical, fixed pages), which are left to epub.js.
  function pageGeometry() {
    const manager = rendition.manager;
    const contents = rendition.getContents()[0];
    const iframe = contents?.window?.frameElement;
    const scroller = container.querySelector('.epub-container');
    if (!iframe || !scroller || manager?.layout?.name !== 'reflowable'
        || manager.settings.axis !== 'horizontal' || manager.settings.direction === 'rtl') return null;
    return {
      manager, contents, scroller,
      // Added to a position inside the book's frame, gives one across the page.
      shift: iframe.getBoundingClientRect().left - scroller.getBoundingClientRect().left,
    };
  }

  // The first character on the page showing, as a CFI. epub.js has its own
  // answer, but it goes astray in any paragraph broken up by italics, links or
  // the page markers most published books carry: it can name the start of that
  // run of text, a page or more back. Holding on to that is losing your place.
  function pageStart() {
    try {
      const g = pageGeometry();
      const at = g && firstCharOnPage(g.contents.document, g.shift, g.scroller.clientWidth);
      if (at) {
        const range = g.contents.document.createRange();
        range.setStart(at.node, at.offset);
        range.collapse(true);
        const cfi = g.contents.cfiFromRange(range);
        if (cfi) return String(cfi);
      }
      // A page with no text on it, such as a picture.
      return rendition.currentLocation()?.start?.cfi || null;
    } catch {
      return null;      // mid-teardown, or nothing on screen yet
    }
  }

  // Make sure the page showing is the one holding `position`. epub.js looks a
  // couple of characters to either side of it, which near a page edge can be
  // the page before.
  function seat() {
    try {
      const g = pageGeometry();
      const range = g?.contents.range(position);
      if (!range) return;
      const { startContainer: node, startOffset: from } = range;
      if (range.collapsed && node.nodeType === 3 && from < node.length) range.setEnd(node, from + 1);
      const box = range.getClientRects()[0];
      if (!box) return;
      const page = g.manager.layout.delta;
      const left = Math.floor((inward(box) + g.shift + g.scroller.scrollLeft) / page) * page;
      if (left >= 0 && left !== g.scroller.scrollLeft) g.manager.scrollTo(left, 0, true);
    } catch { /* a position from another edition, or mid-teardown */ }
  }

  // Keep the held line at the top of the page, whatever shape the page is.
  //
  // Pages are cut from the start of a chapter, so on a page of another size
  // the line would land wherever it happened to fall. A gap put in somewhere
  // before it moves every later cut along; the right gap makes one fall just
  // above the held line. It is styling and nothing else -- no text or element
  // is added to the book -- so saved places and highlights still point where
  // they did. It is never on show either: closeGap, below, sees to that.
  //
  // The gap cannot be worked out in one go, because how much of each page goes
  // unused depends on what falls at its foot. So: move, look, correct. A page
  // that will not line up (in a block the book insists on keeping in one piece,
  // say) is left as it would otherwise be, with the line somewhere on it.
  const GAP_STYLE = 'reader-top-gap';
  const GAP_MARK = 'data-reader-gap';

  // `at` is the block the gap goes above, or null for the top of the chapter.
  function setGap(doc, px, at = null) {
    const marked = doc.querySelector(`[${GAP_MARK}]`);
    if (marked && (!px || marked !== at)) marked.removeAttribute(GAP_MARK);
    let style = doc.getElementById(GAP_STYLE);
    if (!px) { style?.remove(); return; }
    if (!style) {
      style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
      style.id = GAP_STYLE;
      (doc.head || doc.documentElement).appendChild(style);
    }
    if (at && marked !== at) at.setAttribute(GAP_MARK, '');
    const gap = at
      ? `[${GAP_MARK}] { padding-top: ${px}px !important; }`
      : `body::before { content: "" !important; display: block !important; float: none !important;
           position: static !important; height: ${px}px !important; margin: 0 !important;
           padding: 0 !important; border: 0 !important; }
         body > :first-child, body > :first-child > :first-child,
         body > :first-child > :first-child > :first-child { break-before: auto !important; }`;
    // Let a page be cut at any line, or some lines could never be a first one.
    style.textContent = `${gap} * { orphans: 1 !important; widows: 1 !important; }`;
  }

  // Where a gap may go, best first. From the top of the chapter every page
  // before this one stays a full page, so paging back reads straight on. But a
  // heading near the foot of a page moves in one lump, margins and all, and can
  // jump the text clean over the spot wanted; then below the heading, and
  // failing that the held line's own paragraph, where nothing can intervene.
  function gapSites(doc, node) {
    const isBlock = (el) => !/^(inline|contents|none)/.test(doc.defaultView.getComputedStyle(el).display);
    let own = node.parentElement;
    while (own && own !== doc.body && !isBlock(own)) own = own.parentElement;
    if (!own || own === doc.body) return [null];

    let below = null;
    const heading = [...doc.querySelectorAll('h1, h2, h3, h4, h5, h6')]
      .filter(h => h.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING && !h.contains(node))
      .pop();
    if (heading) {
      below = [...doc.querySelectorAll(own.localName)]
        .find(el => heading.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING && !el.contains(node));
    }
    return below && below !== own ? [null, below, own] : [null, own];
  }

  // The text has moved under a view that may not have changed size, which is
  // the only time epub.js would redraw the highlights over it.
  function remeasure() {
    try {
      rendition.views().forEach((view) => { view.expand(); view.pane?.render(); });
    } catch { /* not laid out yet */ }
  }

  function alignTop() {
    let doc = null;
    try {
      const g = pageGeometry();
      const range = g?.contents.range(position);
      doc = g?.contents.document;
      const node = range?.startContainer;
      if (node?.nodeType !== 3 || range.startOffset >= node.length) return;
      range.setEnd(node, range.startOffset + 1);

      const pageWidth = g.manager.layout.delta;
      const body = g.contents.window.getComputedStyle(doc.body);
      const above = parseFloat(body.paddingTop) || 0;
      const height = doc.body.clientHeight - above - (parseFloat(body.paddingBottom) || 0);

      const look = () => {
        const box = range.getClientRects()[0];
        if (!box) return null;
        const page = Math.floor(inward(box) / pageWidth);
        const first = firstCharOnPage(doc, -page * pageWidth, pageWidth)?.box;
        return {
          y: box.top - doc.body.getBoundingClientRect().top - above,
          half: box.height / 2,
          done: !!first && first.top < box.bottom && first.bottom > box.top,
        };
      };

      const natural = look();
      if (!natural || natural.done) return;
      setGap(doc, 0);
      const start = look();
      if (start && !start.done) {
        const all = doc.createRange();
        all.selectNodeContents(doc.body);

        const fits = (site) => {
          let at = start;
          let gap = 0;
          for (let tries = 0; at && !at.done && tries < 6; tries++) {
            // Aim the line half its height past the foot of the page: too low to
            // fit there, so it starts the next, and the line before it does fit.
            gap += (tries && at.y < height / 2 ? 0 : height) - at.y - at.half;
            if (gap <= 0) gap += height;
            if (gap >= height) gap -= height;
            if (!(gap > 0 && gap < height)) return false;
            setGap(doc, gap, site);
            at = look();
          }
          // A first page with nothing but gap on it would be left out when
          // epub.js measures the text, and the chapter's last page with it.
          return !!at?.done && all.getBoundingClientRect().left < pageWidth - 1;
        };
        if (!gapSites(doc, node).some(fits)) setGap(doc, 0);
      }
      remeasure();
    } catch {
      try { setGap(doc, 0); remeasure(); } catch { /* mid-teardown */ }
    }
  }

  // Having gone somewhere, close the gap up if it is on this page or a later
  // one. There is nothing left for it to hold in place, and paging back to it
  // would otherwise find a hole. What is above it, the top of this page
  // included, does not move.
  function closeGap() {
    const g = pageGeometry();
    const doc = g?.contents.document;
    if (!doc?.getElementById(GAP_STYLE)) return;
    const box = doc.querySelector(`[${GAP_MARK}]`)?.getClientRects()[0];
    const left = box ? inward(box) + g.shift : -g.scroller.scrollLeft;
    if (left < 0) return;
    setGap(doc, 0);
    remeasure();
  }

  // Go somewhere, and make wherever that lands the new position. Read as soon
  // as it lands rather than when epub.js gets round to reporting it, so that a
  // rotation straight after a turn holds the new page and not the old one.
  async function navigate(go) {
    const result = await go();
    holding = false;
    try { closeGap(); } catch { /* mid-teardown */ }
    const cfi = pageStart();
    if (cfi) noteLocation(cfi);
    return result;
  }

  // Show an exact, already known position, without rounding it to a page start.
  function showPlace(cfi) {
    position = cfi;
    holding = true;
    return reseat();
  }

  // Put the held position back on screen, measuring the text first. epub.js
  // will not scroll past where it last thought the section ended, so without
  // the measuring, text that has just grown leaves you pages short.
  async function reseat() {
    remeasure();
    await rendition.display(position);
    if (!holding) return;
    alignTop();
    seat();
  }

  // epub.js seats a freshly built section before it applies the text size and
  // picture limits, and before the book's own fonts are in. Each of those can
  // move the text along by pages, so take the place up again after them.
  rendition.on('rendered', (section, view) => {
    const again = () => {
      if (!holding || rendition.getContents()[0] !== view.contents) return;
      reseat().catch(() => { /* mid-teardown */ });
    };
    again();
    const fonts = view.contents?.document?.fonts;
    if (fonts?.status === 'loading') fonts.ready.then(again).catch(() => {});
  });

  function relayout() {
    try {
      const { width, height } = boxSize();
      if (position) holding = true;
      // The third argument is where to be afterwards; without it epub.js goes
      // to the start of the page it last reported.
      rendition.resize(width, height, position || undefined);
    } catch { /* mid-teardown */ }
  }

  // Start where we left off; no stored position means page one.
  await rendition.display(record.position || undefined);
  await book.ready;

  // Percentages need the locations index. Restore the cached one when we have
  // it, otherwise build it in the background so the first page isn't delayed.
  if (record.locations) {
    try { book.locations.load(record.locations); } catch { /* rebuilt below */ }
  }
  if (!book.locations.length()) {
    book.locations.generate(1600)
      .then(() => {
        hooks.onLocations?.(book.locations.save());
        report();
      })
      .catch(() => { /* percentages simply stay put */ });
  }

  function report() {
    hooks.onProgress?.({
      position,
      percent,
      label: `${percent}%`,
      toc: flattenToc(book.navigation?.toc || []),
    });
  }

  // Which chapter a section belongs to: the last contents entry at or before
  // it. Built when asked for, since the contents do not change once open.
  function chapterIndex() {
    const entries = [];
    for (const item of flattenToc(book.navigation?.toc || [])) {
      const path = (item.href || '').split('#')[0];
      const section = book.spine.get(path) || book.spine.get(item.href);
      if (section && !entries.some(e => e.index === section.index)) {
        entries.push({ index: section.index, label: item.label });
      }
    }
    entries.sort((a, b) => a.index - b.index);
    return (n) => {
      let found = null;
      for (const e of entries) { if (e.index <= n) found = e; else break; }
      return found;
    };
  }

  function noteLocation(cfi) {
    if (!cfi) return;
    position = cfi;
    if (book.locations.length()) {
      const pct = book.locations.percentageFromCfi(cfi);
      percent = Math.round((pct || 0) * 100);
    }
    report();
  }

  // The page turn is animated, which means epub.js can report a location while
  // the scroll is still travelling -- a page or two behind where it will come to
  // rest. Saving that would put you back there on reopening, so the location is
  // read again once the movement has stopped, and it is that reading which
  // sticks. Without this the animation quietly costs you your place.
  let settleTimer = null;
  rendition.on('relocated', (location) => {
    // Same place, new layout: keep it (and let the percentage catch up).
    noteLocation(holding ? position : pageStart() || location.start.cfi);

    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      if (holding) return;
      const cfi = pageStart();
      if (cfi && cfi !== position) noteLocation(cfi);
    }, 420);
  });

  // Keys work whether focus sits on the page or inside the book's iframe.
  const onKey = (e) => {
    // Arrow keys belong to whatever field has focus -- the search box, for one.
    if (e.target?.closest?.('input, textarea, select, [contenteditable]')) return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown') turn('next');
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') turn('prev');
  };
  document.addEventListener('keydown', onKey);
  rendition.on('keydown', onKey);

  const onResize = debounce(relayout, 150);
  window.addEventListener('resize', onResize);

  // Collapsing the toolbar changes the height of the box we render into
  // without the window itself resizing, and epub.js only re-measures when it
  // is told to. Left unwatched, the iframe kept the height it was built with
  // while the stage around it grew or shrank, leaving a band of bare container
  // down one edge. Watching the element catches the toolbar, rotation, and the
  // on-screen keyboard alike. It is our own element, sized purely by CSS, so
  // resizing the book inside it cannot feed back into this.
  const boxObserver = new ResizeObserver(onResize);
  boxObserver.observe(container);

  // ---------------------------------------------------------- highlights
  //
  // epub.js draws these as an SVG overlay above the text, keyed by CFI range,
  // and redraws them itself on every page turn. So we add each one once and
  // otherwise leave it alone.

  // Where on screen is this CFI range right now? Used to place the toolbar.
  // The text lives in an iframe, so the iframe's own offset has to be added.
  function rectFor(cfiRange) {
    try {
      const contents = rendition.getContents()[0];
      if (!contents) return null;
      const range = contents.range(cfiRange);
      if (!range) return null;
      const r = range.getBoundingClientRect();
      const frame = contents.document.defaultView.frameElement?.getBoundingClientRect();
      return {
        top: (frame?.top || 0) + r.top,
        left: (frame?.left || 0) + r.left,
        width: r.width,
        height: r.height,
      };
    } catch {
      return null;
    }
  }

  // What is currently painted, so a fresh list can be diffed against it rather
  // than tearing every annotation down and rebuilding it.
  const drawn = new Map();   // id -> { cfi, color }

  function drawOne(h) {
    const cfi = h.anchor?.cfi;
    if (!cfi) return;
    rendition.annotations.add(
      'highlight',
      cfi,
      {},
      () => hooks.onHighlightClick?.({ id: h.id, rect: rectFor(cfi) }),
      'hl',
      // These land as attributes on the <g> wrapping the rects, which the
      // rects inherit. fill-opacity is what lets the text show through --
      // mix-blend-mode is CSS-only and silently does nothing here.
      { fill: h.color, 'fill-opacity': '0.35' },
    );
    drawn.set(h.id, { cfi, color: h.color });
  }

  function eraseOne(id) {
    const entry = drawn.get(id);
    if (!entry) return;
    try { rendition.annotations.remove(entry.cfi, 'highlight'); } catch { /* already gone */ }
    drawn.delete(id);
  }

  function syncHighlights(list) {
    const wanted = new Map((list || []).map(h => [h.id, h]));
    for (const id of [...drawn.keys()]) {
      const h = wanted.get(id);
      // A colour change has to be redrawn; epub.js has no way to restyle one.
      if (!h || drawn.get(id).color !== h.color) eraseOne(id);
    }
    for (const h of list || []) {
      if (drawn.has(h.id)) continue;
      try { drawOne(h); } catch { /* a CFI from a different edition of the book */ }
    }
  }


  // ------------------------------------------------------- notes and links
  //
  // Both sample books mark notes up the same way: an <a> pointing at a
  // separate notes file plus a fragment, with that fragment id sitting on an
  // empty <a> inside the note's own paragraph. Resolving a note therefore
  // means finding the id and walking up to the block that actually holds text.
  //
  // Short notes are shown in place at the foot of the page. Anything longer
  // opens as a page, and the back stack is what makes that reversible.

  const NOTE_MAX_CHARS = 700;
  const backStack = [];

  function reportNav() {
    hooks.onNavState?.({
      canGoBack: backStack.length > 0,
      label: backStack.length ? backStack[backStack.length - 1].label : null,
    });
  }

  // An href inside a chapter is relative to that chapter; the spine is keyed
  // relative to the package file. Resolve one against the other.
  function bookRelative(rawPath, fromHref) {
    if (!rawPath) return fromHref;
    try {
      const url = new URL(rawPath, new URL(fromHref || '', 'http://book.local/'));
      return decodeURIComponent(url.pathname.replace(/^\//, ''));
    } catch {
      return rawPath;
    }
  }

  async function lookupNote(rawPath, hash) {
    const fromHref = rendition.location?.start?.href || '';
    const path = bookRelative(rawPath, fromHref);
    const target = hash ? `${path}#${hash}` : path;

    const section = book.spine.get(path);
    if (!section) return { target };

    // Never unload the section on screen -- that would blank the page.
    const wasLoaded = !!section.document;
    try {
      if (!wasLoaded) await section.load(book.load.bind(book));
      const doc = section.document;
      if (!doc) return { target };

      let el = null;
      try { el = doc.getElementById(hash) || doc.querySelector(`a[name="${CSS.escape(hash)}"]`); } catch { /* odd id */ }
      if (!el) return { target };

      // The id is usually on an empty anchor; climb to the block with the text.
      let block = el;
      while (block.parentElement && block.parentElement !== doc.body
             && (block.textContent || '').trim().length < 2) {
        block = block.parentElement;
      }

      const text = (block.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) return { target };

      return {
        target,
        text,
        html: sanitizeNote(block, NOTE_MAX_CHARS),
        truncated: text.length > NOTE_MAX_CHARS,
      };
    } finally {
      if (!wasLoaded) { try { section.unload(); } catch { /* ignore */ } }
    }
  }

  async function followLink(raw) {
    const [rawPath, hash] = String(raw).split('#');
    let resolved = null;
    try {
      resolved = await lookupNote(rawPath, hash);
    } catch (err) {
      console.warn('could not resolve link', raw, err);
    }

    // A short note reads better where you are than on a page of its own.
    if (resolved?.text) {
      hooks.onNote?.({
        html: resolved.html,
        truncated: resolved.truncated,
        target: resolved.target,
      });
      return;
    }
    goTarget(resolved?.target || raw);
  }

  // Navigate, remembering where we came from so there is a way back.
  // Only label the back button with a position we can actually vouch for. The
  // percentage comes from the locations index, which is still being built for
  // the first few seconds of a long book -- quoting a stale 0% there is worse
  // than saying nothing.
  function positionLabel() {
    if (!position || !book.locations.length()) return null;
    const pct = book.locations.percentageFromCfi(position);
    return Number.isFinite(pct) ? `${Math.round(pct * 100)}%` : null;
  }

  async function goTarget(target) {
    backStack.push({ cfi: position, label: positionLabel() });
    reportNav();
    try { await navigate(() => rendition.display(target)); } catch (err) { console.warn('could not open', target, err); }
  }

  async function goBack() {
    const previous = backStack.pop();
    reportNav();
    if (previous?.cfi) {
      try { await showPlace(previous.cfi); } catch { /* ignore */ }
    }
  }

  reportNav();
  report();

  return {
    capabilities: { highlights: true, search: true, notes: true },

    // The toolbar acts on whatever was last selected, so it has to be able to
    // ask for it. Reading the live selection here would be too late: tapping
    // the toolbar is itself enough to collapse it.
    captureSelection: () => remembered,
    clearSelection() { clearSelection(); forgetSelection(); },
    syncHighlights,

    back: goBack,
    openTarget: goTarget,

    // Belt and braces beside the ResizeObserver: something that changes the
    // size of the reading area can say so outright.
    relayout,

    // Walk the spine a section at a time. Each section has to be parsed to be
    // searched, so results are reported in batches as they arrive rather than
    // all at the end -- on a 109-section novel the difference is obvious.
    //
    // The section currently on screen is deliberately left alone: it is
    // already parsed, and unloading it would pull the page out from under the
    // reader.
    async search(query, { signal, onBatch, onProgress, cap = 300 } = {}) {
      const items = book.spine.spineItems;
      const onScreen = rendition.location?.start?.index;
      let found = 0;

      for (let i = 0; i < items.length; i++) {
        if (signal?.aborted || found >= cap) break;
        const item = items[i];
        const alreadyLoaded = i === onScreen || !!item.document;

        try {
          if (!alreadyLoaded) await item.load(book.load.bind(book));
          if (signal?.aborted) break;

          const hits = (item.find(query) || []).map(h => ({
            href: h.cfi,
            excerpt: (h.excerpt || '').replace(/\s+/g, ' ').trim(),
          }));

          if (hits.length) {
            const room = hits.slice(0, cap - found);
            found += room.length;
            onBatch?.(room);
          }
        } catch {
          // A section that will not parse is skipped rather than failing the
          // whole search.
        } finally {
          if (!alreadyLoaded) { try { item.unload(); } catch { /* ignore */ } }
        }
        onProgress?.(i + 1, items.length, found);
      }
      return { total: found, capped: found >= cap };
    },


    // Words for speed reading, a section at a time. The section on screen is
    // read from the rendered page itself, because that is the only copy that
    // knows which words are on the current page; every other section is parsed
    // off screen, the same way search does it.
    async speedSource() {
      const items = book.spine.spineItems;
      const onScreen = rendition.currentLocation()?.start?.index
        ?? rendition.location?.start?.index ?? 0;
      const contents = rendition.getContents()[0];
      const iframe = container.querySelector('iframe');
      const scroller = container.querySelector('.epub-container') || container;
      const chapters = chapterIndex();
      // A contents list with a single entry -- this one's says only "Start" --
      // names nothing useful, so the readout falls back on how far through the
      // book you are.
      const namedChapters = flattenToc(book.navigation?.toc || []).length > 1;

      const cfiFor = (word) => {
        const section = items[word.section];
        if (!section) return null;
        const range = word.node.ownerDocument.createRange();
        range.setStart(word.node, word.start);
        range.setEnd(word.node, word.end);
        return section.cfiFromRange(range);
      };

      // Notes and other out-of-sequence sections are skipped, as the reader's
      // own page turns skip them -- unless one is where you already are.
      const inSequence = (section, n) =>
        n === onScreen || (section.linear !== false && section.linear !== 'no');

      async function load(n) {
        const section = items[n];
        if (!section || !inSequence(section, n)) return { words: [] };
        if (n === onScreen && contents?.document) {
          return { words: wordsFromDoc(contents.document, n) };
        }
        const wasLoaded = !!section.document;
        if (!wasLoaded) await section.load(book.load.bind(book));
        const doc = section.document;
        const words = doc ? wordsFromDoc(doc, n) : [];
        // The words keep the parsed document alive for as long as they need
        // it, so the section can be let go at once, as search does.
        if (!wasLoaded) { try { section.unload(); } catch { /* ignore */ } }
        return { words };
      }

      return {
        first: 0,
        last: items.length - 1,
        async start() {
          const chunk = await load(onScreen);
          if (chunk.words.length && iframe) {
            const i = firstVisibleIndex(chunk.words, iframe, scroller.getBoundingClientRect());
            return { c: onScreen, i, chunk };
          }
          // An image-only page: begin with the next section that has text.
          for (let n = onScreen + 1; n < items.length && n < onScreen + 25; n++) {
            const next = await load(n);
            if (next.words.length) return { c: n, i: 0, chunk: next };
          }
          return null;
        },
        load,
        label(n, word) {
          const chapter = chapters(n);
          let percent = null;
          if (word && book.locations.length()) {
            try {
              const p = book.locations.percentageFromCfi(cfiFor(word));
              if (Number.isFinite(p)) percent = Math.round(p * 100);
            } catch { /* no percentage for this word */ }
          }
          return {
            text: namedChapters ? (chapter?.label || '') : '',
            // Minutes left only makes sense when the section is the whole
            // chapter; when a chapter is split over several files it would be
            // the time left in a piece of it.
            timeLeft: namedChapters && chapter?.index === n,
            percent,
          };
        },
        async goTo(word) {
          const cfi = cfiFor(word);
          if (cfi) await navigate(() => rendition.display(cfi));
        },
      };
    },

    next: () => turn('next'),
    prev: () => turn('prev'),
    goto: (href) => navigate(() => rendition.display(href)),

    setTheme(name) {
      rendition.themes.select(name);
      saveSettings({ theme: name });
      // epub.js does not reliably repaint the current page on a theme change.
      if (position) showPlace(position);
    },

    // The scale control means text size here, and page zoom in the PDF engine.
    scaleLabel: () => loadSettings().fontSize + '%',
    setScale(delta) {
      const next = clamp(loadSettings().fontSize + delta, 70, 240);
      saveSettings({ fontSize: next });
      rendition.themes.fontSize(next + '%');
      if (position) showPlace(position);
      return next + '%';
    },

    destroy() {
      clearTurnClasses(container);
      clearTimeout(settleTimer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
      boxObserver.disconnect();
      try { rendition.destroy(); } catch { /* already gone */ }
      try { book.destroy(); } catch { /* already gone */ }
    },
  };
}

export async function metadata(bytes) {
  const book = ePub(bytes);
  await book.ready;   // the gate: throws when this is not a readable epub

  let meta = {};
  try { meta = await book.loaded.metadata; } catch { /* an odd OPF, not a dealbreaker */ }

  let cover = null;
  try {
    const url = await book.coverUrl();
    if (url) {
      cover = await (await fetch(url)).blob();
      URL.revokeObjectURL(url);
    }
  } catch { /* plenty of epubs have no cover */ }

  try { book.destroy(); } catch { /* ignore */ }

  return {
    title: (meta.title || '').trim() || null,
    author: (meta.creator || '').trim() || null,
    cover,
  };
}

// epub.js nests the table of contents; the UI wants a flat list with depths.
function flattenToc(items, depth = 0, out = []) {
  for (const item of items) {
    out.push({ label: (item.label || '').trim(), href: item.href, depth });
    if (item.subitems?.length) flattenToc(item.subitems, depth + 1, out);
  }
  return out;
}

// ------------------------------------------------------------ speed reading
//
// A section's words in reading order, each remembering exactly where it sits
// (text node and offsets) so it can be turned back into a CFI on the way out.

// Elements that start a new block of text: a word before one ends a paragraph,
// and nothing is glued across one.
const BLOCKS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'dl', 'dt',
  'dd', 'blockquote', 'pre', 'table', 'tr', 'td', 'th', 'caption', 'figure',
  'figcaption', 'section', 'article', 'header', 'footer', 'aside', 'nav', 'hr',
  'address', 'body',
]);

// Text that is not part of the prose. Superscripts are mostly footnote
// numbers, which flashed up on their own read as noise.
const NOT_PROSE = new Set(['script', 'style', 'sup', 'rt', 'rp', 'noscript', 'svg', 'math', 'title', 'head']);

function wordsFromDoc(doc, section) {
  const root = doc.body || doc.querySelector('body') || doc.documentElement;
  const words = [];
  if (!root) return words;

  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === 1 && NOT_PROSE.has(node.localName?.toLowerCase())) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  // `glue` says the previous text ran straight into this one with no space,
  // as in “<i>all</i>” -- those pieces are one word, not three.
  let glue = false;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.nodeType === 1) {
      const name = node.localName?.toLowerCase();
      if (BLOCKS.has(name)) {
        if (words.length) words[words.length - 1].para = true;
        glue = false;
      } else if (name === 'br' || name === 'img') {
        glue = false;
      }
      continue;
    }

    const text = (node.nodeValue || '').replace(/­/g, '');
    if (!text) continue;
    const re = /\S+/g;
    let m, first = true;
    while ((m = re.exec(text))) {
      const t = m[0];
      if (first && glue && m.index === 0 && words.length) {
        words[words.length - 1].t += t;
      } else {
        words.push({ t, para: false, section, node, start: m.index, end: m.index + t.length });
      }
      first = false;
    }
    glue = !/\s$/.test(text) && /\S/.test(text);
  }
  // The end of a section is always a break -- the next file starts a new
  // chapter or part. Without this, the sentence shown around the first word of
  // a chapter ran back into the title of the part before it. (A pdf page end
  // is deliberately not treated this way: sentences run across pages.)
  if (words.length) words[words.length - 1].para = true;
  return words;
}

// The first word on the page showing. The section is laid out in columns, one
// page each, so a word's column only ever increases through the text -- which
// makes "is this word on or after the page on screen?" a question whose answer
// flips once, and a binary search finds it without measuring every word.
function firstVisibleIndex(words, iframe, view) {
  const doc = iframe.contentDocument;
  const frame = iframe.getBoundingClientRect();
  const rectOf = (w) => {
    const r = doc.createRange();
    r.setStart(w.node, w.start);
    r.setEnd(w.node, w.end);
    return r.getBoundingClientRect();
  };
  let lo = 0, hi = words.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    // A word with no box (hidden text) says nothing; ask its neighbour.
    let j = mid, box = rectOf(words[j]);
    while (!box.width && !box.height && j + 1 < words.length && j < mid + 20) box = rectOf(words[++j]);
    if (frame.left + box.left >= view.left - 2) hi = mid; else lo = mid + 1;
  }
  return Math.min(lo, words.length - 1);
}

// A point just inside a box's left edge: a box sitting exactly on a page
// boundary can measure a hair to either side of it.
const inward = (box) => box.left + Math.min(box.width / 2, 3);

// The first character on the page showing, as { node, offset }, or null when
// the page has no text. `shift` turns a position inside the frame into one
// across the page. Later text is never on an earlier page, so both the run of
// text and the character within it can be found by halving.
function firstCharOnPage(doc, shift, pageWidth) {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) if (/\S/.test(walker.currentNode.nodeValue)) nodes.push(walker.currentNode);

  const range = doc.createRange();
  const reaches = (node) => {       // does any of it lie on this page or later?
    range.selectNodeContents(node);
    const box = range.getBoundingClientRect();
    if (!box.width && !box.height) return null;      // hidden: says nothing
    return box.right + shift > 1;
  };
  const charBox = (node, i) => {
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    return range.getClientRects()[0] || null;
  };

  let lo = 0, hi = nodes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    let j = mid, answer = reaches(nodes[j]);
    while (answer === null && j + 1 < hi) answer = reaches(nodes[++j]);
    if (answer === false) lo = j + 1; else hi = mid;
  }

  for (let n = lo; n < nodes.length; n++) {
    const node = nodes[n];
    const text = node.nodeValue;
    let from = 0, to = text.length, found = null;
    while (from < to) {
      const mid = (from + to) >> 1;
      let j = mid, box = null;
      // Spaces at a line's end have no box of their own; use the next letter.
      while (j < to && !(/\S/.test(text[j]) && (box = charBox(node, j)))) j++;
      if (!box) { to = mid; continue; }
      if (inward(box) + shift >= 0) { found = { node, offset: j, box }; to = mid; } else from = j + 1;
    }
    if (found) return inward(found.box) + shift < pageWidth ? found : null;
  }
  return null;
}

// Notes come out of the book's own markup, so keep the inline formatting that
// makes them readable and drop everything else -- no scripts, no styles, no
// attributes, and links flattened to plain text since they lead back into the
// chapter we are already standing in.
const NOTE_KEEP = new Set(['EM', 'I', 'STRONG', 'B', 'SUP', 'SUB', 'SMALL', 'SPAN', 'BR', 'CITE', 'Q']);

function sanitizeNote(block, maxChars) {
  const clean = block.ownerDocument.createElement('div');

  const copy = (from, to) => {
    for (const node of from.childNodes) {
      if (node.nodeType === 3) {
        to.appendChild(clean.ownerDocument.createTextNode(node.nodeValue));
      } else if (node.nodeType === 1) {
        // Sections are parsed as XHTML, so tagName comes back lowercase here
        // and uppercase in an HTML document. Normalise before comparing.
        if (NOTE_KEEP.has(node.tagName.toUpperCase())) {
          const el = clean.ownerDocument.createElement(node.tagName.toLowerCase());
          copy(node, el);
          to.appendChild(el);
        } else {
          // Unwrap: keep the words, discard the element. Anchors land here on
          // purpose -- a note's own back-link is dead weight in a strip that
          // already sits on the page it came from.
          copy(node, to);
        }
      }
    }
  };
  copy(block, clean);

  let html = clean.innerHTML;
  if ((clean.textContent || '').length > maxChars) {
    // Trim on the text, then let the browser close any tags we cut through.
    const holder = clean.ownerDocument.createElement('div');
    holder.textContent = (clean.textContent || '').slice(0, maxChars).replace(/\s+\S*$/, '') + '…';
    html = holder.innerHTML;
  }
  return html;
}

function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}
