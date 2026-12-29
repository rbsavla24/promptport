/*
 * settings.js — the toolbar switches (v6.1).
 *
 * One main switch and one switch per tool, kept in chrome.storage.local (on
 * this computer only, never synced) until the person changes them:
 *   on      the whole plugin            (default OFF)
 *   prompt  Main Prompt: export / import / find
 *   keys    Post Call Analysis: keys export / import; Client analysis download
 *   magic   Magic Port: full-bot export / import
 *   audio   Call recording download button (Rezolv Client panel)
 *   template  Create Voicebot Template from Magic Port ZIPs: the dock on the client panel
 * A tool works only when the main switch AND its own switch are on. Every
 * script asks PPSettings.has(tool) before it shows or does anything, and
 * re-checks on PPSettings.onChange (all open tabs update at once).
 *
 * A new version starts with the choices of the one before. Chrome gives a copy
 * loaded from another folder (or loaded again after a removal) an empty storage.
 * So the copy in use also leaves the switches and the dock's place in the bot
 * site's own localStorage (KEEP), and a copy that has no stored switches yet takes
 * them from there; without that, it is switched on when another copy that is on
 * says so in the mark, or when an older build (before 7.1, no mark) shows its
 * button or its own buttons on the page, which it does only when it is on. Once it has stored switches it never looks there again.
 *
 * Two copies of PromptPort in one browser: only the latest is used on a page.
 *   The mark   <html data-promptport="7.0/<copy id> 7.1/<copy id>/busy">
 *     One entry for each copy that is switched ON here: version, "/", the copy's
 *     extension id, and "/busy" while it has a job running or a report nobody
 *     has read yet. Nothing else is ever in it.
 *   The event  "promptport-check" on document (no data): "look at the mark again".
 *     Sent after a copy changed its entry, and every second by a copy that
 *     stands by. Each copy then renews its own entry, or takes it out when it
 *     has been removed / updated in the browser.
 *   The rule   A busy copy keeps the page until it is done; else the highest
 *     version is used, and of two equal ones the lower copy id. A copy not in
 *     use answers has() with false, exactly as if it were switched off, and
 *     comes back by itself. A copy alone on the page checks nothing.
 * Builds before this (up to 6.1) don't know the mark: while this copy is in use
 * a style sheet hides what they draw (LEGACY), nothing of theirs is touched. The
 * names they look for on the page (data-pp-ak-wrap, ...) are not used here any
 * more (data-pp7-...), so they can't remove this copy's buttons.
 */
(function () {
  "use strict";
  if (window.PPSettings) return;
  var KEY = "ppSwitches";
  var DEFAULTS = { on: false, prompt: true, keys: true, magic: true, audio: true, template: true };
  var cur = clone(DEFAULTS), fns = [];
  function clone(o) { var r = {}; for (var k in o) r[k] = o[k]; return r; }
  function merge(v) {
    var r = clone(DEFAULTS);
    if (v && typeof v === "object") for (var k in DEFAULTS) if (typeof v[k] === "boolean") r[k] = v[k];
    return r;
  }
  // Where the dock stands on the page: { y: 0 … 1 along its border (top to bottom,
  // left to right), s: "left" | "top" | "bottom" (none: right) }, its own key (it is
  // no switch). null = never moved. One place for every page and tab.
  var DOCK = "ppDock", dockY = null, dockS = "", dockFns = [];
  function cleanS(v) { var s = v && v.s; return s === "left" || s === "top" || s === "bottom" ? s : ""; }
  function dockVal(y, s) { return s ? { y: y, s: s } : { y: y }; }
  function cleanY(v) { var y = v && v.y; return typeof y === "number" && y >= 0 && y <= 1 ? y : null; }
  function setDock(v) {
    var y = cleanY(v), s = y === null ? "" : cleanS(v);
    if (y === dockY && s === dockS) return;
    dockY = y; dockS = s;
    dockFns.forEach(function (f) { try { f(dockY, dockS); } catch (e) {} });
  }
  // ---- the choices a new copy starts with (see the top) -------------------------
  var KEEP = "promptport-switches", fresh = false, stored = false, dockKnown = false;
  function keep() {   // only the copy in use, and only what is really stored
    if (!onPage || !known || !stored || !used || !alive()) return;
    try {
      var t = JSON.stringify({ sw: cur, dock: dockY === null ? null : dockVal(dockY, dockS) });
      if (localStorage.getItem(KEEP) !== t) localStorage.setItem(KEEP, t);
    } catch (e) {}
  }
  function kept() {
    try { var v = JSON.parse(localStorage.getItem(KEEP) || "null"); return v && v.sw && typeof v.sw.on === "boolean" ? v : null; } catch (e) { return null; }
  }
  // Stored like a press in the toolbar menu: every open tab follows by onChanged.
  function legacyOn() {   // (it hides its panel with an inline display when it is off)
    try {
      return !!document.querySelector("[data-pp-ak-wrap],[data-pp-ak-rm],[data-pp-tk-bar],[data-pp-rec],[data-pp-analysis]") ||
        [].some.call(document.querySelectorAll(LEGACY_HOST), function (h) { return h.style.display !== "none"; });
    } catch (e) { return false; }
  }
  var lookT = null;   // the older build may draw its button later, or on the next bot page
  function adopt() {
    if (!fresh && lookT) { clearInterval(lookT); lookT = null; }
    if (!onPage || !fresh || !alive()) return;
    if (!lookT) lookT = setInterval(function () { if (!document.hidden || !fresh || !alive()) { if (!alive()) fresh = false; adopt(); } }, 1000);
    var v = kept(), o = {};
    if (v) { o[KEY] = merge(v.sw); if (cleanY(v.dock) !== null && dockKnown && dockY === null) o[DOCK] = dockVal(v.dock.y, cleanS(v.dock)); }
    else if (others().length || legacyOn()) { o[KEY] = merge({ on: true }); }
    else return;
    fresh = false;
    try {
      area().get(KEY, function (got) {   // set by the person or another tab in the meantime: that stays
        try { if (!chrome.runtime.lastError && !(got && got[KEY])) area().set(o, function () { void chrome.runtime.lastError; }); } catch (e) {}
      });
    } catch (e) {}
  }
  function area() {
    try { return chrome.storage && chrome.storage.local; } catch (e) { return null; }
  }

  // ---- one copy per page (see the top) -----------------------------------------
  var MARK = "data-promptport", CHECK = "promptport-check";
  var LEGACY_HOST = '#promptport-host-v41:not([data-pp-copy]),#promptport-host,body>div[id$="-studio-host"]';
  var LEGACY = LEGACY_HOST + ",[data-pp-ak-wrap],[data-pp-ak-rm],[data-pp-tk-bar],[data-pp-rec],[data-pp-analysis]";
  // signs that an older build works (7.0's dock button spins, also with its card closed) or tells
  // how a job ended (its Find report: Undo / a failed field; a toast)
  var LEGACY_WAIT = ".rs-tab.rs-busy,.rs-panel .rs-working,.rs-panel .rs-donehead,[data-pp-busy],.rs-panel .rs-result button,.rs-panel .rs-result .rs-line-dot.bad,.rs-toast,.rs-inline-toast";
  var onPage = !/^chrome-extension:$/.test(location.protocol);   // not in the toolbar popup
  var me = "1", ver = "0";
  try { me = String(chrome.runtime.id || "1").replace(/[^\w-]/g, "") || "1"; } catch (e) {}
  try { ver = String(chrome.runtime.getManifest().version || "0"); } catch (e) {}
  var used = !onPage;      // this copy is the one in use on this page
  var busy = false, newer = false, known = false, timer = null, sheet = null, hiding = false, watched = [], busyFns = [];
  function alive() { try { return !!chrome.runtime.id; } catch (e) { return false; } }
  // Numeric parts: 7.9 < 7.10, 7.0 = 7.0.0, 6 < 6.1.
  function cmp(a, b) {
    var x = String(a).split("."), y = String(b).split(".");
    for (var i = 0; i < Math.max(x.length, y.length); i++) {
      var d = (parseInt(x[i], 10) || 0) - (parseInt(y[i], 10) || 0);
      if (d) return d;
    }
    return 0;
  }
  function readMark() {
    var out = [];
    String(document.documentElement.getAttribute(MARK) || "").split(" ").forEach(function (t) {
      var m = /^(\d[\d.]*)\/([\w-]+)(\/busy)?$/.exec(t);
      if (m) out.push({ text: t, ver: m[1], id: m[2], busy: !!m[3] });
    });
    return out;
  }
  function writeMark(entry) {   // "" = take ours out; true when the mark changed
    var de = document.documentElement, was = de.getAttribute(MARK) || "";
    var now = readMark().filter(function (c) { return c.id !== me; }).map(function (c) { return c.text; });
    if (entry) now.push(entry);
    now = now.sort().join(" ");
    if (now === was) return false;
    if (now) de.setAttribute(MARK, now); else de.removeAttribute(MARK);
    return true;
  }
  function pick(all) {
    var b = all.filter(function (c) { return c.busy; });
    return (b.length ? b : all).sort(function (p, q) { return cmp(q.ver, p.ver) || (p.id < q.id ? -1 : 1); })[0] || null;
  }
  function others() { return readMark().filter(function (c) { return c.id !== me; }); }
  // asked: a copy that would be used instead of this one is waiting
  function busyNow(asked) { return busyFns.some(function (f) { try { return !!f(asked); } catch (e) { return false; } }); }
  // An older build that is working, or shows a report, is not hidden before it
  // is done. (Its panel is a closed shadow root: extensions may look into it.)
  function legacyBusy() {
    try {
      return [].some.call(document.querySelectorAll(LEGACY_HOST), function (h) {
        var r = getComputedStyle(h).display !== "none" && chrome.dom.openOrClosedShadowRoot(h);
        return !!r && (!!r.querySelector(LEGACY_WAIT) || legacyRun());
      });
    } catch (e) { return false; }
  }
  function legacyRun() {   // a migration with its panel closed: this tab's run record and its live lease
    try {
      var rec = JSON.parse(sessionStorage.getItem("promptport-v41-mp-run") || "null");
      var l = rec && JSON.parse(localStorage.getItem("promptport-mp-lock:" + (rec.bot || "-")) || "null");
      return !!l && Date.now() - l.at < 60000;   // renewed every 20 s
    } catch (e) { return false; }
  }
  // A job the old build had begun (its keys import shows nothing while it runs)
  // can still end in a report after it was hidden: then it is shown until closed.
  function legacyReport() {   // (switched off, it hides itself with an inline display)
    return watched.some(function (r) { return r.host.style.display !== "none" && !!r.querySelector(".rs-panel .rs-donehead"); });
  }
  function hideLegacy(on) {
    hiding = on;
    try {
      if (on) [].forEach.call(document.querySelectorAll(LEGACY_HOST), function (h) {
        var r = chrome.dom.openOrClosedShadowRoot(h);
        if (!r || watched.indexOf(r) !== -1) return;
        watched.push(r);
        new MutationObserver(function () { if (used && legacyReport()) sync(); }).observe(r, { childList: true, subtree: true });
      });
    } catch (e) {}
    try {
      if (on && !sheet) { sheet = new CSSStyleSheet(); sheet.replaceSync(LEGACY + "{display:none!important}"); }
      if (!sheet) return;
      var at = [].indexOf.call(document.adoptedStyleSheets, sheet);
      if (on && at === -1) document.adoptedStyleSheets.push(sheet);
      else if (!on && at !== -1) document.adoptedStyleSheets.splice(at, 1);
    } catch (e) {}
  }
  function announce() { try { document.dispatchEvent(new CustomEvent(CHECK)); } catch (e) {} }
  // Who is in use now? Runs at the start, on a switch change and on CHECK (the
  // other copies answer CHECK before dispatchEvent returns, so the mark is
  // settled when it is read). quiet: the caller tells the scripts itself.
  function sync(quiet) {
    if (!onPage || !known) return;
    var rest = others(), wasUsed = used, wasBusy = busy;
    busy = used && (rest.length > 0 || !cur.on) && busyNow(rest.some(function (c) { return pick([{ ver: ver, id: me }, c]) === c; }));
    var want = busy || (cur.on && (alive() || !rest.length));
    if (writeMark(want ? ver + "/" + me + (busy ? "/busy" : "") : "")) announce();
    var top = pick(readMark());
    var next = !top || top.id === me;
    var wait = next && cur.on && (hiding ? legacyReport() && !busyNow() : legacyBusy());
    used = next && !wait;
    newer = !used && !!top && cmp(top.ver, ver) > 0;
    hideLegacy(used && (cur.on || busy));
    // Only a copy that stands by, or one that is asked to go but is busy, looks again.
    var look = busy || (cur.on && !used);
    if (look && !timer) timer = setInterval(function () { if (!used) announce(); sync(); }, 1000);
    else if (!look && timer) { clearInterval(timer); timer = null; }
    if (!quiet && ((used !== wasUsed && cur.on) || (wasBusy && !busy))) tell(cur);
  }
  function tell(before) { fns.forEach(function (f) { try { f(cur, before); } catch (e) {} }); }
  function start() {
    known = true;
    if (!onPage) return;
    try { document.addEventListener(CHECK, function () { sync(); adopt(); }); } catch (e) {}
    sync(true);
    adopt(); keep();
    // The toolbar popup asks whether a newer copy is in use on this page.
    try {
      chrome.runtime.onMessage.addListener(function (m, from, reply) {
        if (m && m.ppCopy === 1) reply({ newer: cur.on && newer });
      });
    } catch (e) {}
  }

  var ready = new Promise(function (go) {
    var a = area(), res = function (v) { try { start(); } catch (e) { used = true; } go(v); };
    if (!a) { res(cur); return; }   // no storage: stays OFF
    // asked first, so it is known when the switches are and the dock is drawn
    if (onPage) try { a.get(DOCK, function (got) { try { if (!chrome.runtime.lastError) { setDock(got && got[DOCK]); dockKnown = true; } } catch (e) {} }); } catch (e) {}
    try {
      a.get(KEY, function (got) {
        try { if (!chrome.runtime.lastError) { cur = merge(got && got[KEY]); stored = !!(got && got[KEY]); fresh = !stored; } } catch (e) {}
        res(cur);
      });
    } catch (e) { res(cur); }
  });
  try {
    chrome.storage.onChanged.addListener(function (ch, name) {
      if (name === "local" && ch[DOCK]) { setDock(ch[DOCK].newValue); keep(); }
      if (!ch[KEY] || name !== "local") return;
      var before = cur;
      fresh = false; stored = !!ch[KEY].newValue; adopt();
      cur = merge(ch[KEY].newValue);
      sync(true);
      keep();
      tell(before);
    });
  } catch (e) {}
  window.PPSettings = {
    KEY: KEY, DEFAULTS: DEFAULTS, ready: ready,
    all: function () { return clone(cur); },
    has: function (tool) { return !!(used && cur.on && (tool == null || cur[tool])); },
    onChange: function (f) { fns.push(f); },
    dock: function () { return dockY; },
    dockSide: function () { return dockS; },
    onDock: function (f) { dockFns.push(f); },       // moved in another tab
    saveDock: function (y, s) {
      s = cleanS({ s: s });
      var o = {}; o[DOCK] = dockVal(y, s);
      if (cleanY(o[DOCK]) === null || (y === dockY && s === dockS)) return;
      dockY = y; dockS = s;
      try { area().set(o, function () { void chrome.runtime.lastError; }); } catch (e) {}   // not kept: it stands here until the page is left
    },
    me: me,                                          // marks this copy's own things on the page
    // a page that sets its own document.adoptedStyleSheets drops ours: put it back
    recheck: function () { try { if (hiding && sheet && [].indexOf.call(document.adoptedStyleSheets, sheet) === -1) document.adoptedStyleSheets.push(sheet); } catch (e) {} },
    holdWhile: function (f) { busyFns.push(f); },    // f(asked) true: a job runs or a report is unread, don't hand over
    save: function (next, cb) {
      var a = area(), v = merge(next), o = {};
      o[KEY] = v;
      cur = v;
      if (!a) { if (cb) cb(); return; }
      // A failed write (e.g. storage full or unavailable): read back what is
      // really stored, so the menu never shows a state the tabs don't have.
      var back = function (err) {
        try {
          a.get(KEY, function (got) { cur = merge(got && got[KEY]); if (cb) cb(err); });
        } catch (e) { if (cb) cb(err); }
      };
      try {
        a.set(o, function () {
          var err = null;
          try { err = chrome.runtime.lastError || null; } catch (e) {}
          if (err) back(err); else if (cb) cb(null);
        });
      } catch (e) { back(e); }
    }
  };
})();
