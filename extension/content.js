/*
 * content.js  (ISOLATED world) — the orchestrator.
 *
 * - Listens for assistant JSON captured by interceptor.js (MAIN world).
 * - Injects a floating "⬇ Export MD" button + a preview panel.
 * - Builds 5 markdown files, zips them (zip.js), and downloads the ZIP.
 * - Responds to the toolbar popup (chrome.runtime messages).
 */
(function () {
  "use strict";

  var NS = "PROMPTPORT_BRIDGE";
  var latestAssistant = null; // { url, data } — used mainly for naming
  var captured = [];          // all captured JSON payloads (data objects)
  var capturedMeta = [];      // same payloads tagged with their source URL (for
                              // URL-based filtering, e.g. assistant-level tools)
  var _lastBackup = null;     // { when, sections, matched, importedKeys } — pre-import snapshot for Undo

  var PP_DEBUG = false;       // true = log names / prompt excerpts to the page console (off: never in a build)
  var opGen = 0;              // bumped each openPanel/refresh; stale chains bail
  var opLock = Promise.resolve(); // serialize collect/copy ops (no concurrent copy listeners)
  function runExclusive(fn) {
    var p = opLock.then(function () {
      var keep = focusKeeper();
      return Promise.resolve(fn()).then(function (v) { keep(); return v; }, function (e) { keep(); throw e; });
    });
    opLock = p.catch(function () {});
    return p;
  }

  // ---- busy lock: one page-driving job at a time ----------------------------
  // kind: "migrate" (Magic Port import), "export" (reads / the Magic Port tour),
  // "import", "replace". ppLock(kind) → true when taken (re-entrant for the
  // same kind, so a job's inner steps can take it again), false while another
  // kind holds it. Every ppLock that returned true needs one ppUnlock(kind).
  var _ppBusy = null;   // { kind, n }
  function ppBusy() { return _ppBusy ? _ppBusy.kind : null; }
  function ppLock(kind) {
    kind = String(kind || "busy");
    if (_ppBusy && _ppBusy.kind !== kind) return false;
    if (_ppBusy) _ppBusy.n++; else _ppBusy = { kind: kind, n: 1 };
    ppPaintBusy();
    return true;
  }
  function ppUnlock(kind) {
    if (!_ppBusy || (kind && _ppBusy.kind !== String(kind))) return;
    if (--_ppBusy.n <= 0) _ppBusy = null;
    ppPaintBusy();
  }
  function ppBusyText() {
    var k = ppBusy();
    return k === "migrate" ? "A Magic Port migration is running — wait for it to finish."
      : k === "export" ? "PromptPort is reading this bot — wait for it to finish."
      : k === "import" ? "An import is writing to this page — wait for it to finish."
      : k === "replace" ? "Replace is writing to this page — wait for it to finish."
      : "PromptPort is busy — wait for the current job to finish.";
  }
  // While busy, the controls that would start another job look and act disabled:
  // the export tiles, Refresh preview, the import drop zone, Replace all, Undo import.
  function ppBusyTarget(b) {
    if (!b || !b.matches) return false;
    if (b.matches(".rs-cta,.rs-dropzone")) return true;
    var t = String(b.textContent || "").replace(/\s+/g, " ").trim();
    return /^(Replace all|Undo import|Undo anyway|Confirm import|Continue|↻ Refresh preview)$/.test(t);
  }
  function ppPaintBusy() {
    try {
      if (typeof UI === "undefined" || !UI || !UI.root) return;
      var on = !!_ppBusy;
      [].slice.call(UI.root.querySelectorAll("button")).forEach(function (b) {
        var marked = b.hasAttribute("data-pp-busy");
        if (on && !marked && ppBusyTarget(b)) {
          // A focused control is only aria-disabled (the click blocker still
          // stops it): disabling it would drop keyboard focus to the page.
          var focused = UI.root.activeElement === b;
          b.setAttribute("data-pp-busy", b.disabled ? "d" : (focused ? "a" : ""));
          if (focused) b.setAttribute("aria-disabled", "true"); else b.disabled = true;
          b.classList.add("rs-busy-off");
        } else if (!on && marked) {
          // Re-enable only what the lock disabled; a control its own screen
          // disabled stays as that screen left it.
          var how = b.getAttribute("data-pp-busy");
          if (how === "") b.disabled = false;
          else if (how === "a") b.removeAttribute("aria-disabled");
          b.removeAttribute("data-pp-busy");
          b.classList.remove("rs-busy-off");
        }
      });
    } catch (e) {}
  }

  // 2-field dashboard: the bot's gateway API responses, newest per URL, as
  // kept by interceptor.js (it answers "request-latest" with all of them).
  var gwStore = [];           // [{ url, data }] oldest first
  var gwWaiters = [];         // resolvers waiting for the next gateway answer

  // The page key that identifies "this bot". On the 2-field dashboard the
  // ?tab= part changes as tabs are opened (the export tour does that), so only
  // the path counts there; elsewhere the full address, as before.
  function navKey() {
    try { if (isTwoField()) return location.pathname; } catch (e) {}
    return location.href;
  }
  var lastUrl = navKey();
  // In the SPA, drop captured payloads when the assistant page changes, so one
  // assistant's data can never leak into another's export.
  function resetIfNavigated() {
    var k = navKey();
    if (k !== lastUrl) {
      lastUrl = k;
      // Keep only what belongs to the bot now on the page (tagged by interceptor.js).
      capturedMeta = capturedMeta.filter(captureBelongsHere);
      captured = capturedMeta.map(function (m) { return m.data; });
      if (!(latestAssistant && captureBelongsHere(latestAssistant))) latestAssistant = null;
      gwStore = [];
    }
  }

  // interceptor.js tags every capture with the page it was taken on (key: the
  // bot id in the address, else the path) and the bot id its own request
  // address names (urlBot). A capture belongs to this page when that bot is this
  // page's bot — or, with no bot in its address, when it was taken on this page.
  // Untagged data is never used.
  function pageKeyNow() { var b = pageBotId(); return b ? "bot:" + b : "path:" + String(location.pathname || ""); }
  function captureBelongsHere(c) {
    if (!c || typeof c !== "object" || typeof c.key !== "string") return false;
    var bot = pageBotId();
    if (c.urlBot) return !!bot && String(c.urlBot).toLowerCase() === bot;
    return c.key === pageKeyNow();
  }

  function addCapture(c) {
    if (!c || !c.data || typeof c.data !== "object" || !captureBelongsHere(c)) return;
    var id = String(c.url || "") + "\n" + (c.at || "") + "\n" + c.key;
    if (c.at && capturedMeta.some(function (m) { return m.id === id; })) return;   // the same response again
    captured.push(c.data);
    capturedMeta.push({ url: String(c.url || ""), data: c.data, key: c.key, urlBot: c.urlBot || "", at: c.at || 0, id: id });
    if (captured.length > 40) captured.shift();
    if (capturedMeta.length > 40) capturedMeta.shift();
  }

  // ---- talk to the page-world interceptor ---------------------------------
  // Over the channel set up by bridge.js (a detached element); window messages
  // are never read. That keeps page scripts out in practice, but interceptor.js
  // runs in the page's own JavaScript world, so what arrives here is
  // page-controlled data: every message is shape-checked below and a malformed
  // one is dropped (it never replaces what was captured).
  var _bridge = window.__ppBridge || null;
  var _bridgeSeen = {};
  var BRIDGE_MAX_LIST = 200;     // the interceptor keeps far fewer
  function plainObj(o) { return !!o && typeof o === "object" && !Array.isArray(o); }
  function shortStr(v, n) { return typeof v === "string" && v.length <= n; }
  // One capture: { url, key, data[, urlBot, at] } with sane types and sizes.
  function validCapture(c) {
    return plainObj(c) && shortStr(c.url, 8192) && shortStr(c.key, 512) &&
      !!c.data && typeof c.data === "object" &&
      (c.urlBot == null || c.urlBot === "" || shortStr(c.urlBot, 128)) &&
      (c.at == null || (typeof c.at === "number" && isFinite(c.at)));
  }
  function onBridge(msg) {
    if (!plainObj(msg) || msg.__ns !== NS || typeof msg.type !== "string") return;
    var p = msg.payload;
    if (!plainObj(p)) return;
    if (msg.type !== "assistant-data" && msg.type !== "captures") return;
    _bridgeSeen[msg.type] = (_bridgeSeen[msg.type] || 0) + 1;
    resetIfNavigated();
    if (msg.type === "assistant-data") {
      if (!validCapture(p) || !captureBelongsHere(p)) return;
      latestAssistant = { url: p.url, data: p.data, key: p.key, urlBot: p.urlBot || "" };
      addCapture(p);
    } else if (msg.type === "captures") {
      if (!Array.isArray(p.list) || p.list.length > BRIDGE_MAX_LIST) return;
      var list = p.list;
      if (p.gateway) {
        // a malformed set is ignored as a whole (it never replaces the store),
        // but anyone waiting is still answered with the current store
        if (!list.every(validCapture) ||
            !(p.botId == null || shortStr(p.botId, 128) || (typeof p.botId === "number" && isFinite(p.botId)))) {
          var rw = gwWaiters; gwWaiters = [];
          rw.forEach(function (fn) { try { fn(true); } catch (e) {} });
          return;
        }
        // The interceptor sends the complete keyed set each time: replace.
        var forBot = String(p.botId == null ? "" : p.botId).toLowerCase() === pageBotId();
        gwStore = !forBot ? [] : list.filter(function (c) { return captureBelongsHere(c); })
          .map(function (c) { return { url: String(c.url || ""), data: c.data }; });
        var w = gwWaiters; gwWaiters = [];
        w.forEach(function (fn) { try { fn(true); } catch (e) {} });
        return;
      }
      list.filter(validCapture).forEach(addCapture);
    }
  }
  try { if (_bridge && typeof _bridge.listen === "function") _bridge.listen(onBridge); } catch (e) {}

  function askInterceptorForLatest() {
    try { if (_bridge && typeof _bridge.send === "function") _bridge.send({ __ns: NS, type: "request-latest" }); } catch (e) {}
  }

  // ---- helpers ------------------------------------------------------------
  function assistantName() {
    var sources = captured.slice();
    if (latestAssistant && latestAssistant.data) sources.unshift(latestAssistant.data);
    // Only the assistant's own name: a key at the top of a capture (or of its
    // "data" wrapper) or inside an agent / assistant / bot object — never a
    // nested tool's, variable's or event's "name".
    function own(o) {
      if (!o || typeof o !== "object" || Array.isArray(o)) return null;
      var keys = Object.keys(o);
      for (var i = 0; i < keys.length; i++) {
        var v = o[keys[i]];
        if (/^(assistant_?name|agent_?name|bot_?name|name|title)$/i.test(keys[i]) && typeof v === "string" && v.trim()) return v.trim();
      }
      return null;
    }
    function holders(o) {
      var out = [o];
      if (o && typeof o === "object" && o.data && typeof o.data === "object" && !Array.isArray(o.data)) out.push(o.data);
      out.slice().forEach(function (h) {
        if (!h || typeof h !== "object") return;
        Object.keys(h).forEach(function (k) {
          if (/^(agent|assistant|bot|voice_?agent)$/i.test(k) && h[k] && typeof h[k] === "object" && !Array.isArray(h[k])) out.push(h[k]);
        });
      });
      return out;
    }
    for (var s = 0; s < sources.length; s++) {
      var hs = holders(sources[s]);
      for (var j = 0; j < hs.length; j++) { var found = own(hs[j]); if (found) return found; }
    }
    // fall back to id from URL
    var m = location.pathname.match(/assistants\/([0-9a-f-]{8,})/i);
    return m ? ("assistant-" + m[1].slice(0, 8)) : "assistant";
  }

  // Known top-nav / workspace labels that are NEVER an assistant's name — used to
  // reject breadcrumb/nav fragments (Dash5 runs the nav items together, e.g.
  // "AssistantsWorkflows", so old "text after Assistants" heuristics grabbed
  // "Workflows"). Keep this list broad.
  var NAV_WORDS = /^(workflows?|monitor|logs?|campaigns?|analytics|evals?|alerts?|inventory|knowledge base|numbers?|integrations?|labs?|stt|settings|report a bug|search|assistants?)$/i;

  // Read the assistant's display name. Strategy order:
  //  1) the header control block that holds the name + "Edit agent name" /
  //     "Copy agent ID" buttons (most reliable across layout changes),
  //  2) the last real segment of the Breadcrumb nav,
  //  3) a guarded "text after Assistants" heuristic,
  //  4) the page <title>.
  function nameFromUI() {
    function clean(s) {
      return String(s || "").replace(/\s+/g, " ").trim();
    }
    var chosen = "";

    // 2-field dashboard: the name is the value of the input under the
    // floating "Agent Name" label.
    // POC template editor: its "Name" box (Basics).
    if (isPoc()) {
      try {
        var plab = [].slice.call(document.querySelectorAll("label")).filter(function (l) { return clean(l.textContent) === "Name"; })[0];
        var pin = plab && (plab.htmlFor ? document.getElementById(plab.htmlFor) : null);
        if (!pin && plab && plab.parentElement) pin = plab.parentElement.querySelector("input");
        var pv = pin ? clean(pin.value) : "";
        if (pv) return pv;
      } catch (e) {}
      return /\/new\/?$/.test(location.pathname) ? "New template" : "Template";
    }
    if (isTwoField()) {
      // New layout: <label for="workbench-agent-name">Agent name</label><input id=…>.
      try {
        var wn = document.getElementById("workbench-agent-name");
        var wv = wn ? clean(wn.value) : "";
        if (wv) return wv;
      } catch (e) {}
      try {
        var lab = [].slice.call(document.querySelectorAll("label")).filter(function (l) {
          return clean(l.textContent) === "Agent Name";
        })[0];
        var q = lab && lab.parentElement, inp = null;
        for (var d = 0; d < 5 && q && !inp; d++) { inp = q.querySelector("input"); q = q.parentElement; }
        // New UI: the first text input is often a section field (e.g. a
        // variable's "Branch Name"), never the agent name — skip the guess.
        if (!inp && !d2NewUi()) inp = document.querySelector('input[type="text"]');
        var v = inp ? clean(inp.value) : "";
        if (v) return v;
      } catch (e) {}
      var gm = location.pathname.match(/voice-agents\/([0-9a-f-]{8,})/i);
      return gm ? ("voice-agent-" + gm[1].slice(0, 8)) : "";
    }

    // 1) Name sits beside the Edit-agent-name / Copy-agent-id icon buttons.
    try {
      var editBtn = document.querySelector(
        '[aria-label="Edit agent name"],[aria-label="Edit assistant name"],' +
        '[aria-label^="Edit agent name"],[aria-label^="Edit assistant name"]');
      var host = editBtn && editBtn.parentElement;
      if (host) {
        // First child that is not an icon button / svg and carries text = the name.
        // This anchor is authoritative, so we DON'T apply the nav-word filter here:
        // a bot may legitimately be named "Numbers", "Analytics", etc.
        var kids = Array.prototype.slice.call(host.childNodes);
        for (var i = 0; i < kids.length && !chosen; i++) {
          var n = kids[i];
          if (n.nodeType === 1 && n.tagName !== "BUTTON" && n.tagName !== "SVG" && n.tagName !== "svg") {
            var t = clean(n.textContent);
            if (t) chosen = t;
          } else if (n.nodeType === 3) {
            var tt = clean(n.nodeValue);
            if (tt) chosen = tt;
          }
        }
        // Icon buttons have no text, so the host's own text is usually just the name.
        if (!chosen) {
          var ht = clean(host.textContent);
          if (ht && !/assistants/i.test(ht)) chosen = ht;
        }
      }
    } catch (e) {}

    // 2) Breadcrumb: last meaningful segment (not workspace / nav / "Assistants").
    if (!chosen) {
      try {
        var bc = document.querySelector('nav[aria-label="Breadcrumb"],[aria-label="Breadcrumb"]');
        if (bc) {
          var leaves = Array.prototype.slice.call(bc.querySelectorAll("a,span,div,li,p"))
            .map(function (el) { return clean(el.textContent); })
            .filter(function (s) {
              return s && s.length >= 2 && s.length < 160 &&
                !/assistants/i.test(s) && !/workspace$/i.test(s) && !NAV_WORDS.test(s);
            });
          if (leaves.length) chosen = leaves[leaves.length - 1]; // deepest = the name
        }
      } catch (e) {}
    }

    // 3) Guarded legacy heuristic: smallest element text containing "Assistants",
    //    take what follows — but reject nav words and concatenated fragments.
    if (!chosen) {
      var all = document.querySelectorAll("header, nav, section, ol, ul, li, div, span, p, a, h1, h2");
      var cands = [];
      for (var j = 0; j < all.length; j++) {
        // The sidebar ("Assistants Workflows Settings…") is not a breadcrumb.
        if (all[j].closest && all[j].closest("aside, [role='navigation'], nav:not([aria-label*='readcrumb']), [class*='sidebar' i], [class*='side-nav' i]")) continue;
        var ct = clean(all[j].textContent);
        if (ct.length < 12 || ct.length > 220) continue;
        if (!/assistants/i.test(ct)) continue;
        cands.push(ct);
      }
      cands.sort(function (a, b) { return a.length - b.length; });
      for (var c = 0; c < cands.length; c++) {
        var s = cands[c];
        var idx = s.toLowerCase().indexOf("assistants");
        var rest = s.slice(idx + 10)
          .replace(/^[\s>\/|:·.\-‐-―•‹›→❯]+/, "")
          .replace(/\s*(test agent|test assistant|edit|duplicate|copy|rename)\s*$/i, "")
          .trim();
        if (rest && rest.length > 3 && rest.length < 160 &&
            !/^assistants/i.test(rest) && !/assistants/i.test(rest) && !NAV_WORDS.test(rest)) {
          chosen = rest; break;
        }
      }
    }

    // 4) Page <title>.
    if (!chosen) {
      // Drop the site's own name from the title (taken from this page's domain,
      // e.g. "… | Brand" on brand.example), so it never becomes the bot name.
      var brand = ((location.hostname || "").split(".").slice(-2)[0] || "").replace(/[^a-z0-9]/gi, "");
      var dt = (document.title || "");
      if (brand) dt = dt.replace(new RegExp("\\s*[|·–—-]\\s*" + brand + ".*$", "i"), "");
      dt = dt.trim();
      if (dt && dt.length > 3 && !(brand && new RegExp("^" + brand, "i").test(dt)) && !/voice assistants for business/i.test(dt)) chosen = dt;
    }

    if (PP_DEBUG) try { console.log("[PromptPort] chosen name:", chosen); } catch (e) {}
    return chosen;
  }

  // Keep the name human-readable; only strip characters filesystems disallow.
  // Also: no control characters, no ".." runs, no leading/trailing dots or
  // spaces (Windows drops a trailing dot → "Bot v2..zip"; a leading dot hides
  // the file), at most 120 characters before the suffix, never empty.
  function fileBase(name) {
    var s = String(name || "")
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      .replace(/\p{Cf}/gu, "")   // bidi overrides / zero-width chars (can disguise the name)
      .replace(/[\/\\:*?"<>|]/g, " ")
      .replace(/\.{2,}/g, ".")
      .replace(/\s+/g, " ")
      .replace(/^[. ]+|[. ]+$/g, "");
    var cps = Array.from(s);
    if (cps.length > 120) s = cps.slice(0, 120).join("").replace(/[. ]+$/, "");
    return s || "assistant";
  }

  function zipFilename() {
    var name = nameFromUI() || assistantName();
    if (PP_DEBUG) try { console.log("%c[PromptPort] zip filename:", "color:#4f46e5", fileBase(name) + ".zip"); } catch (e) {}
    return fileBase(name) + ".zip";
  }

  // ---- copy-from-UI (the accurate path for {{tokens}}) --------------------
  function selectContents(el) {
    var sel = window.getSelection();
    var range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // ---- read guard ----------------------------------------------------------
  // Reading a field focuses / selects / scrolls to it. While a read runs, the
  // user's own (trusted) input to the page is held off -- it would land at the
  // read's caret, not theirs -- and afterwards their focus, selection and
  // scroll positions are put back. Re-entrant (collectSections → copyEditor).
  // Our own synthetic events (isTrusted false) and anything aimed at the
  // panel (its shadow host) always pass.
  var _rg = null;
  var RG_EVENTS = ["keydown", "keypress", "beforeinput", "paste", "cut", "drop", "dragstart",
                   "pointerdown", "mousedown", "touchstart", "click", "dblclick", "auxclick", "contextmenu"];
  function rgOwn(e) {
    var h = UI.host;
    if (!h) return false;
    if (e.target === h) return true;
    try { return !!(e.composedPath && e.composedPath().indexOf(h) !== -1); } catch (x) { return false; }
  }
  var RG_MAX_MS = 60000;   // no read holds the page longer than this
  function rgBlock(e) {
    if (!_rg || !e.isTrusted || rgOwn(e)) return;
    // Self-release: checked on the user's own input, so it works even if the
    // watchdog timer never fires.
    if (Date.now() - (_rg.t0 || 0) > RG_MAX_MS) { var g0 = _rg; g0.n = 1; readGuardEnd(g0); return; }
    if (e.key === "Escape") return;   // Escape always reaches the page
    try { e.preventDefault(); } catch (x) {}
    try { e.stopImmediatePropagation(); } catch (x) {}
  }
  // Remember the scroll offsets of el's scrolled ancestors (first value wins).
  function rgNoteScroll(el) {
    var g = _rg;
    if (!g || !el) return;
    try {
      var n = el, hops = 0;
      while (n && hops++ < 200) {
        if (n.nodeType === 1 && n !== document.documentElement && n !== document.body &&
            (n.scrollHeight > n.clientHeight || n.scrollWidth > n.clientWidth)) {
          var seen = false;
          for (var i = 0; i < g.scrollers.length; i++) if (g.scrollers[i].el === n) { seen = true; break; }
          if (!seen) g.scrollers.push({ el: n, top: n.scrollTop, left: n.scrollLeft });
        }
        n = n.parentElement || (n.getRootNode && n.getRootNode() !== n && n.getRootNode().host) || null;
      }
    } catch (e) {}
  }
  function readGuardBegin() {
    if (_rg) { _rg.n++; return _rg; }
    var g = { n: 1, t0: Date.now(), x: window.pageXOffset || 0, y: window.pageYOffset || 0, scrollers: [], ranges: [], act: null, inner: null, field: null, dog: 0 };
    try {
      var a = document.activeElement;
      g.act = a;
      if (a && a === UI.host && UI.root) g.inner = UI.root.activeElement;
      if (a && (a.tagName === "TEXTAREA" || a.tagName === "INPUT")) {
        try { g.field = { s: a.selectionStart, e: a.selectionEnd, d: a.selectionDirection }; } catch (x) {}
      }
    } catch (e) {}
    try {
      var sel = window.getSelection();
      for (var i = 0; sel && i < sel.rangeCount; i++) g.ranges.push(sel.getRangeAt(i).cloneRange());
    } catch (e) {}
    _rg = g;
    RG_EVENTS.forEach(function (t) { try { window.addEventListener(t, rgBlock, { capture: true, passive: false }); } catch (e) {} });
    // Never leave the page locked if a read somehow never settles.
    g.dog = setTimeout(function () { if (_rg === g) { g.n = 1; readGuardEnd(g); } }, RG_MAX_MS);
    return g;
  }
  function readGuardEnd(g) {
    if (!g || _rg !== g || --g.n > 0) return;
    _rg = null;
    try { clearTimeout(g.dog); } catch (e) {}
    RG_EVENTS.forEach(function (t) { try { window.removeEventListener(t, rgBlock, { capture: true, passive: false }); } catch (e) {} });
    // Selection first (adding a range can focus its editor), then focus:
    // the user's ranges, skipping any whose nodes were replaced.
    try {
      if (!g.field) {
        var keep = g.ranges.filter(function (r) { return r.startContainer.isConnected && r.endContainer.isConnected; });
        var sel = window.getSelection();
        if (sel && (keep.length || g.ranges.length)) {
          sel.removeAllRanges();
          keep.forEach(function (r) { try { sel.addRange(r); } catch (x) {} });
        }
      }
    } catch (e) {}
    // Focus: the element the user had (if it is still on the page), else
    // drop the focus the read left on a page field.
    try {
      var a = g.act, cur = document.activeElement;
      if (a && a === UI.host) {
        if (g.inner && g.inner.isConnected && UI.card && UI.card.contains(g.inner) && !g.inner.disabled) g.inner.focus({ preventScroll: true });
        else if (cur && cur !== UI.host && cur !== document.body && cur.blur) cur.blur();
      } else if (a && a !== document.body && a !== document.documentElement && a.isConnected && a.focus) {
        if (cur !== a) a.focus({ preventScroll: true });
        if (g.field && g.field.s != null) { try { a.setSelectionRange(g.field.s, g.field.e, g.field.d || "none"); } catch (x) {} }
      } else if (cur && cur !== UI.host && cur !== document.body && cur.blur) {
        cur.blur();
      }
    } catch (e) {}
    // Scroll: inner scrollers, then the window (again next frame, after any
    // editor reacts to the restored selection).
    function back() {
      for (var i = g.scrollers.length - 1; i >= 0; i--) {
        var s = g.scrollers[i];
        try { if (s.el.isConnected) { s.el.scrollTop = s.top; s.el.scrollLeft = s.left; } } catch (e) {}
      }
      try { if ((window.pageXOffset || 0) !== g.x || (window.pageYOffset || 0) !== g.y) window.scrollTo(g.x, g.y); } catch (e) {}
    }
    back();
    try { requestAnimationFrame(back); } catch (e) {}
  }

  // Do what a user does by hand: select all of a field and copy it. Dash5's
  // editor serializes mention chips to their {{token}} on copy (the rendered
  // DOM only shows the label), so this recovers @{{callee_name}} etc.
  function copyEditor(el) {
    // POC: a plain text box — its value IS the text (no select-all / copy, no clipboard).
    if (isPoc() && el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT")) return Promise.resolve({ html: "", text: el.value || "" });
    var rg = readGuardBegin();
    return new Promise(function (resolve) {
      var result = { html: "", text: "" };
      var done = false;
      var isRich = !(el.tagName === "TEXTAREA" || el.tagName === "INPUT");
      rgNoteScroll(el);

      // How much text the field holds as its own content: the text nodes,
      // whitespace ignored, minus non-editable UI (contenteditable="false"
      // chips / node views) and form controls -- those never come back in a
      // copy the same way. A copy under 80% of that is "short" (result.short:
      // warn only); under 60% it came back cut off: try the other way, and if
      // it's still that short, say so (result.partial) so no caller takes a
      // truncated read as the field.
      function sq(t) { return String(t || "").replace(/\s+/g, ""); }
      function ownText(root) {
        var out = "", w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
        for (var n = w.nextNode(); n; n = w.nextNode()) {
          var ui = n.parentElement && n.parentElement.closest('[contenteditable="false"], select, option, button');
          if (ui && ui !== root && root.contains(ui)) continue;
          out += n.textContent;
        }
        return out;
      }
      var shown = 0;
      try { shown = isRich ? sq(ownText(el)).length : sq(el.value).length; }
      catch (e) { try { shown = isRich ? sq(el.innerText || el.textContent).length : 0; } catch (e2) {} }
      function capLen(r) { return Math.max(sq(r.text).length, r.html ? sq(htmlToText(r.html)).length : 0); }
      function isShort(r) { return shown > 0 && capLen(r) < shown * 0.8; }
      function isCut(r) { return shown > 0 && capLen(r) < shown * 0.6; }

      function onCopy(e) {
        // Read exactly what the editor serialized into the copy event — this is
        // where mention chips become @{{callee_name}}. No clipboard permission
        // needed. Once read, the copy is replaced by an EMPTY one, so the prompt
        // never stays on the system clipboard (clipboard managers / synced
        // devices). Where the browser lets us read the clipboard, the user's
        // previous clipboard is put back afterwards (restoreClipboard).
        try {
          var h = e.clipboardData.getData("text/html");
          var t = e.clipboardData.getData("text/plain");
          if (h || t) result = { html: h, text: t };
        } catch (err) {}
        try {
          e.clipboardData.setData("text/plain", "");
          e.clipboardData.setData("text/html", "");
          e.preventDefault();
        } catch (err) {}
      }

      function finish() {
        if (done) return;
        done = true;
        try { document.removeEventListener("copy", onCopy, false); } catch (e) {}
        if ((result.html || result.text) && isCut(result)) result.partial = true;
        else if ((result.html || result.text) && isShort(result)) result.short = true;
        // Leave the editor unselected AND unfocused: select-all was only for the
        // copy; a focused, fully-selected editor would be wiped by the next key.
        // The editor keeps its own copy of the selection (and shows its
        // formatting toolbar while text is selected), so first collapse the
        // selection to the start — the editor picks that up on
        // "selectionchange" — then drop it and blur.
        try {
          if (isRich && el.isConnected) {
            var r = document.createRange(); r.setStart(el, 0); r.collapse(true);
            var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
            try { document.dispatchEvent(new Event("selectionchange")); } catch (e) {}
          }
        } catch (e) {}
        setTimeout(function () {
          try { window.getSelection().removeAllRanges(); } catch (e) {}
          try { if (el.blur) el.blur(); } catch (e) {}
          readGuardEnd(rg);
          resolve(result);
        }, isRich ? 60 : 0);
      }

      // 1) Preferred: ask the editor to serialize itself into a PRIVATE
      //    DataTransfer via a synthetic copy event. ProseMirror's copy handler
      //    writes its own HTML (mention chips as data-id="{{token}}") into the
      //    event's clipboardData. No OS clipboard, no permission, no user
      //    gesture needed — this is what makes variables survive even when
      //    Dash5 renders chips with only a friendly label ("Callee Name").
      var first = null;   // a short private copy, kept in case the fallback does no better
      if (isRich) {
        try {
          if (el.focus) el.focus({ preventScroll: true });
          ["Meta", "Control"].forEach(function (mod) {
            try {
              el.dispatchEvent(new KeyboardEvent("keydown", {
                key: "a", code: "KeyA", keyCode: 65, which: 65, bubbles: true, cancelable: true,
                metaKey: mod === "Meta", ctrlKey: mod === "Control"
              }));
            } catch (e) {}
          });
          var dt = new DataTransfer();
          var ev = new ClipboardEvent("copy", { clipboardData: dt, bubbles: true, cancelable: true });
          try { Object.defineProperty(ev, "clipboardData", { value: dt }); } catch (e) {}
          el.dispatchEvent(ev);
          var h0 = dt.getData("text/html"), t0 = dt.getData("text/plain");
          if (h0 || t0) {
            result = { html: h0, text: t0 };
            // Only a copy that is really cut off (<60%) goes on to the OS-clipboard
            // fallback: without clipboardRead it can't be put back afterwards.
            if (!isCut(result)) { finish(); return; }
            first = result; result = { html: "", text: "" };
          }
        } catch (e) {}
      }

      // 2) Fallback: a real select-all + copy, read in the copy event. The copy
      //    event's data is emptied after reading (onCopy), so the prompt never
      //    lands on the OS clipboard; the previous clipboard is put back when the
      //    browser already lets us read it (never a permission prompt).
      saveClipboard().then(function (saved) {
        try {
          document.addEventListener("copy", onCopy, false); // bubble → runs after the editor's own handler
          el.scrollIntoView({ block: "center" });
          if (el.focus) el.focus();
          selectContents(el);
          document.execCommand("copy");
        } catch (e) {}

        // If the copy event yielded nothing, fall back to reading THIS element's
        // own content directly — never the shared OS clipboard, which could still
        // hold a previous bucket's copied text (that would cross-contaminate).
        setTimeout(function () { try {
          restoreClipboard(saved);
          // the longer of the two copies (the private one may have been cut off)
          if (first && (!(result.html || result.text) || capLen(first) >= capLen(result))) result = first;
          if (result.html || result.text) { finish(); return; }
          try {
            if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
              result.text = el.value || "";
            } else {
              var inner = el.querySelector &&
                el.querySelector(".ProseMirror, .ql-editor, [contenteditable='true'], .tiptap");
              result.html = ((inner || el).innerHTML) || "";
            }
          } catch (e) {}
          finish();
        } catch (err) { try { finish(); } catch (x) {} } }, 50);
      });
    });
  }
  // The OS clipboard as it is now (every type), or null when it can't be read
  // without asking: no clipboardRead permission is requested, so this only
  // works where the page already holds "granted".
  function saveClipboard() {
    try {
      if (!navigator.clipboard || !navigator.clipboard.read || !navigator.permissions || typeof ClipboardItem !== "function") return Promise.resolve(null);
      return navigator.permissions.query({ name: "clipboard-read" }).then(function (st) {
        if (!st || st.state !== "granted") return null;
        return navigator.clipboard.read().then(function (items) {
          return Promise.all(items.map(function (it) {
            return Promise.all(it.types.map(function (t) { return it.getType(t).then(function (b) { return [t, b]; }); }))
              .then(function (pairs) { var o = {}; pairs.forEach(function (p) { o[p[0]] = p[1]; }); return new ClipboardItem(o); });
          }));
        });
      }).catch(function () { return null; });
    } catch (e) { return Promise.resolve(null); }
  }
  function restoreClipboard(saved) {
    if (!saved || !saved.length) return;
    try { navigator.clipboard.write(saved).catch(function () {}); } catch (e) {}
  }

  // Build all 5 sections, preferring the copy-from-UI value, falling back to
  // captured API/embedded data, then to plain DOM text.
  function sleep(ms) {
    // Background tabs stretch setTimeout to 1 s+ (and to 1 min after 5 min),
    // which made an import look paused until the tab came back to front.
    // In a hidden tab, short waits run on MessageChannel ticks, which Chrome
    // does not throttle; a visible tab keeps the plain timer.
    ms = Math.max(0, +ms || 0);
    var hidden = false;
    try { hidden = document.visibilityState === "hidden"; } catch (e) {}
    if (!hidden || ms > 5000 || typeof MessageChannel !== "function") return new Promise(function (r) { setTimeout(r, ms); });
    if (typeof window.PPHiddenSleep === "function") return window.PPHiddenSleep(ms);   // v6.1: timed by the background worker
    return new Promise(function (r) {
      var end = Date.now() + ms, ch = new MessageChannel();
      ch.port1.onmessage = function () {
        var vis = false;
        try { vis = document.visibilityState !== "hidden"; } catch (e) {}
        var left = end - Date.now();
        if (left <= 0) { ch.port1.close(); r(); return; }
        if (vis) { ch.port1.close(); setTimeout(r, left); return; }
        ch.port2.postMessage(0);
      };
      ch.port2.postMessage(0);
    });
  }

  // Captured API data used ONLY when a bucket's editor isn't on the page at
  // all. Never another bot's data: when the page names its bot, keep only the
  // captures that mention that bot id.
  function exportFallbackSections() {
    resetIfNavigated();
    var input = captured.length ? captured
              : (latestAssistant && latestAssistant.data ? [latestAssistant.data] : []);
    var id = "";
    try { id = typeof pageBotId === "function" ? pageBotId() : ""; } catch (e) { id = ""; }
    if (id) {
      input = input.filter(function (c) {
        try { return JSON.stringify(c).toLowerCase().indexOf(id) !== -1; } catch (e) { return false; }
      });
    }
    return window.PPExtract.combine(input);
  }

  // Markdown of the last copied HTML per bucket: refreshExport reads the page
  // more than once, and converting an unchanged (possibly 1 MB) bucket again
  // is the slow part — so an identical copy reuses its markdown.
  var _mdMemo = {};
  function memoMarkdown(key, val, opts) {
    var k = (opts && opts.text ? "t:" : "h:") + key, hit = _mdMemo[k];
    if (hit && hit.src === val) return hit.md;
    var md = window.PPExtract.toMarkdown(val, opts);
    _mdMemo[k] = { src: val, md: md };
    return md;
  }

  // kind: the busy-lock kind of the job reading (default "export") — on the
  // 2-field new layout an off-section read opens the Prompt section under it.
  async function collectSections(kind) {
    var rg = readGuardBegin();
    try { return await collectSectionsNow(kind); }
    finally { readGuardEnd(rg); }
  }
  async function collectSectionsNow(kind) {
    // 2-field dashboard has just two fields — read them directly. Never run
    // Dash5's expand-collapsed logic here (it clicks toggles near headings).
    if (isTwoField()) return collectTwoField(kind);
    // Ringg: the buckets exist only on its Prompt section — open it first (and stay).
    if (!(await ringgToPrompt())) { var ep = new Error(RINGG_NO_PROMPT); ep.plain = true; throw ep; }
    // Open any collapsed buckets first, then wait for their editors to render.
    try {
      var opened = window.PPExtract.expandCollapsed();
      if (opened) {
        await sleep(700);
        window.PPExtract.expandCollapsed(); // second pass for nested/late toggles
        await sleep(300);
      }
    } catch (e) {}

    var map;
    try { map = window.PPExtract.sectionEditors(); } catch (e) { map = []; }
    // API / DOM fallback — built only when some bucket has NO editor on the page.
    var baseline = null;
    function fallback() { if (!baseline) baseline = exportFallbackSections(); return baseline; }

    var results = [];
    for (var i = 0; i < map.length; i++) {
      var m = map[i];
      var md = "", source = "none", html = "", partial = false, short = false;
      var el = m.el;
      if (el) {
        // The editor is on the page: what it shows is the truth. An EMPTY editor
        // exports as empty (the user cleared it) — never as captured API text,
        // which may be stale or another bot's.
        if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
          // a field's value is plain text / markdown, never HTML
          md = memoMarkdown(m.key, el.value || "", { text: true });
          if (md) source = "ui";
        } else {
          var cap = await copyEditor(el);
          if (PP_DEBUG) try {
            console.log("%c[PromptPort] " + m.title, "color:#4f46e5;font-weight:bold");
            console.log("  html:", (cap.html || "(none)").slice(0, 400));
            console.log("  text:", (cap.text || "(none)").slice(0, 400));
          } catch (e) {}
          if (cap.html) { md = memoMarkdown(m.key, cap.html, { html: true }); source = "ui"; html = cap.html; }
          else if (cap.text) { md = memoMarkdown(m.key, cap.text, { text: true }); source = "ui"; }
          partial = !!cap.partial;
          short = !!cap.short;
        }
        if (!md) source = "none";
      } else {
        var base = fallback()[i] || { text: "", source: "none" };
        md = (base.text || "").trim(); source = md ? base.source : "none";
      }
      var row = { key: m.key, title: m.title, filename: m.filename, text: md, source: source };
      if (html) row.html = html;          // the editor's own HTML (Undo restores it as is)
      if (partial) row.partial = true;    // the copy came back shorter than the field
      else if (short) row.short = true;   // a bit short (60-80%): warn only
      results.push(row);
    }

    return results.length ? results : fallback();
  }

  function sectionsToFiles(sections) {
    // Name each file "N_Export_Name.md" (e.g. "1_First_Message.md") so the ZIP
    // lists the buckets in prompt order in every file explorer (which sort
    // alphabetically). The importer strips the numeric prefix, so round-trip
    // matching is unaffected.
    var SECS = window.PPExtract.SECTIONS;
    var order = SECS.map(function (s) { return s.key; });
    return sections.map(function (s, i) {
      var body = s.text && s.text.trim()
        ? s.text.trim()
        : "<!-- No content found for \"" + s.title + "\". Open this section on the page, reload, then export again. -->";
      var known = !!(s.key && order.indexOf(s.key) !== -1);
      var idx = known ? order.indexOf(s.key) : i;
      // Prefer the canonical export name (e.g. "First_Message") — but ONLY for a
      // real bucket key; an unknown key (e.g. Dash2 "main-prompt") must not borrow
      // the name of whichever bucket happens to sit at the same position.
      var def = known ? SECS[idx] : null;
      var base = (def && def.exportName)
        ? def.exportName
        : String(s.filename || s.title || ("section-" + (idx + 1)))
            .replace(/\.md$/i, "").trim().replace(/\s+/g, "_");
      return { name: (idx + 1) + "_" + base + ".md", content: body + "\n" };
    });
  }

  // "2-bucket" export: First Message stays its own file, and the other four
  // buckets are collated — each under a top-level "# Heading" — into a single
  // Main Prompt. This matches the 2-field dashboard's shape (First Message + Main
  // Prompt) and reads as a clean system prompt for an LLM: H1 section names sit
  // above each bucket's own ### structure, empty sections are skipped (no dangling
  // heading), and no "---" dividers (which can turn the line above into a heading).
  // Text that actually says something (our exporter writes "<!-- No content… -->"
  // placeholders for empty buckets — those count as empty).
  function meaningful(t) {
    return String(t || "").replace(/<!--[\s\S]*?-->/g, "").trim() !== "";
  }

  function bucketHeading(key) {
    var SECS = window.PPExtract.SECTIONS;
    for (var i = 0; i < SECS.length; i++) {
      if (SECS[i].key === key) return String(SECS[i].exportName || SECS[i].title || key).replace(/_/g, " ");
    }
    return key;
  }

  // The ONE way a Main Prompt is built from the 4 buckets — used by both the
  // 2-bucket export and the Dash2 import, so they always agree (and so it always
  // splits back cleanly with splitMainPrompt).
  function collateMain(partsByKey) {
    var out = [];
    MAIN_SPLIT_KEYS.forEach(function (key) {
      var t = partsByKey && partsByKey[key];
      if (!meaningful(t)) return;                                  // skip empty → no dangling heading
      out.push("# " + bucketHeading(key) + "\n\n" + innerBucketH1s(String(t).trim())); // H1 above each bucket
    });
    return out.join("\n\n");
  }

  // A bucket's OWN "# Conversation Flow"-style H1 (a heading that names a
  // bucket) would be read back as a split point and move text into another
  // bucket. Write such an H1 in the equivalent setext form ("Title" + "===")
  // — still an H1 when pasted / rendered, but never a split point;
  // splitMainPrompt turns it back into "# Title", so 5 → 2 → 5 is lossless.
  var INNER_H1_GAP = " ";
  function innerBucketH1s(md) {
    var lines = String(md).split("\n"), inFence = fenceTracker();
    for (var i = 0; i < lines.length; i++) {
      if (inFence(lines[i])) continue;
      var m = lines[i].match(ATX_H1_RE);
      if (!m || !canonicalSection(headingTitle(m[1]))) continue;
      var title = m[1];
      // a title that would read as a list item / quote / fence: escape its first
      // marker (one more backslash; restoreInnerH1s removes exactly one)
      if (/^\\*([-*+>#=]|`{3}|~{3})/.test(title)) title = "\\" + title;
      else if (/^\d+\\*[.)]/.test(title)) title = title.replace(/^(\d+)/, "$1\\");
      // a setext heading must not continue the paragraph above it: separate it
      // with a whitespace-only line (INNER_H1_GAP) that restoreInnerH1s drops
      // again — added also when the line above already is one, so a user's own
      // whitespace-only line survives.
      var gap = i > 0 && (/\S/.test(lines[i - 1]) || lines[i - 1] === INNER_H1_GAP);
      lines[i] = (gap ? INNER_H1_GAP + "\n" : "") + title + "\n" + new Array(Math.max(3, Math.min(title.length, 80)) + 1).join("=");
    }
    return lines.join("\n");
  }

  function sectionsToTwoFiles(sections) {
    var byKey = {};
    sections.forEach(function (s) { if (s && s.key) byKey[s.key] = s; });
    function textOf(key) {
      var s = byKey[key];
      return (s && s.text && s.text.trim()) ? s.text.trim() : "";
    }
    var fm = textOf("first-message");
    var fmBody = fm || "<!-- No First Message found. Open the assistant, reload, then export again. -->";
    var mainBody;
    if (byKey["main-prompt"]) {
      // Dash2 panel: the Main Prompt field is exported exactly as it is.
      mainBody = textOf("main-prompt");
    } else {
      // Dash5: collate the four buckets under # headings.
      var parts = {};
      MAIN_SPLIT_KEYS.forEach(function (k) { parts[k] = textOf(k); });
      mainBody = collateMain(parts);
    }
    mainBody = mainBody ||
      "<!-- No Main Prompt content found. Open the assistant, reload, then export again. -->";
    return [
      { name: "1_First_Message.md", content: fmBody + "\n" },
      { name: "2_Main_Prompt.md", content: mainBody + "\n" }
    ];
  }

  // Save a ZIP of {name, content} files under `filename`. A data: URL, because
  // Chrome ignores <a download> on blob: URLs minted in a content script (the
  // filename would be lost — see zip.js); a Blob URL only as the fallback. The
  // anchor is never put in the page, so the prompt never sits in the page's
  // DOM (where the page's own scripts could read it). Clicking a detached
  // anchor downloads in Chrome.
  function saveZip(files, filename) {
    var href;
    try { href = window.PPZip.toDataUrl(files); }
    catch (e) { href = URL.createObjectURL(window.PPZip.make(files)); }
    var a = document.createElement("a");
    a.href = href;
    a.download = filename;
    a.click();
    a = null;
    if (/^blob:/.test(href)) {
      var blobHref = href;
      setTimeout(function () { try { URL.revokeObjectURL(blobHref); } catch (e) {} }, 10000);
    }
    href = null;
  }

  function downloadZip(sections) {
    saveZip(sectionsToFiles(sections), zipFilename());
  }

  function downloadZipTwo(sections) {
    saveZip(sectionsToTwoFiles(sections),
      fileBase(nameFromUI() || assistantName()) + " (2-bucket).zip");
  }

  // ---- Magic Port export: full bot (prompt + all configs) as one ZIP -------
  // Prompt travels as the usual .md files (5 on Dash5, 2 on Dash2); the other
  // five data points go in magicport.json, read from the captured API JSON by
  // the MagicPort engine. REQ-1 (all variables) and REQ-2 (key types) are
  // enforced in that engine.
  function magicPortPromptFiles(sections) {
    return isTwoField() ? sectionsToTwoFiles(sections) : sectionsToFiles(sections);
  }
  function buildMagicPortFiles(sections) {
    if (!window.MagicPort) return null;
    resetIfNavigated();
    var captures = captured.length ? captured
                 : (latestAssistant && latestAssistant.data ? [latestAssistant.data] : []);
    var promptFiles = magicPortPromptFiles(sections);
    var built = window.MagicPort.buildConfig({
      platform: window.MagicPort.hostPlatform(),
      captures: captures,
      captureMeta: capturedMeta,   // url-tagged, for assistant-level tool filtering
      promptFiles: promptFiles,
      botId: pageBotId(),          // only this bot's data (never a previous page's)
      pluginVersion: PP_VERSION
    });
    if (!built || !built.ok) return { ok: false, reason: (built && built.reason) || "no source data" };
    return { ok: true, files: window.MagicPort.buildZipFiles(built.config, promptFiles), config: built.config };
  }
  function downloadMagicPort(sections) {
    var r = buildMagicPortFiles(sections);
    if (!r || !r.ok) { mpError(mpFailText((r && r.reason) || "couldn't read this bot")); return false; }
    var fname = mpZipName();
    saveZip(r.files, fname);
    var n = (r.config.data.variables || []).length;
    toast("Magic Port ZIP downloaded — " + n + " variables + configs" +
      (r.config.containsCredentials ? " (contains credentials)" : ""));
    _lastDl = "Magic Port ZIP downloaded."; setLinks(true);
    return true;
  }

  // A failed Magic Port export as an actionable sentence. Missing bot data (the
  // common case: the page hadn't loaded it) gets the reload steps; any other
  // reason is shown with the same steps after it.
  var MP_RELOAD_TEXT = "Couldn't read this bot's settings yet. Reload the page (Ctrl+R / Cmd+R), wait until it has fully loaded, then try Magic Port again.";
  function mpFailText(reason) {
    reason = String(reason || "");
    if (!reason || /captured|no source data|couldn't read this bot|couldn't be read/i.test(reason)) return MP_RELOAD_TEXT;
    reason = reason.replace(/2-field dashboard/gi, "this dashboard").replace(/2-field /gi, "").replace(/[.\s]+$/, "");
    return "Magic Port: " + reason + ". Reload the page (Ctrl+R / Cmd+R), wait until it has fully loaded, then try Magic Port again.";
  }
  // A Magic Port export error: stays on screen until dismissed or the next
  // action (toast kind "error"), and is kept for the Export view's status line
  // so a repaint can't wipe it.
  var _mpErrMsg = null;
  function mpError(msg) { _mpErrMsg = msg; toast(msg, null, "error"); }
  // Cancel for the Magic Port tab tour: the tour checks this between tabs,
  // skips the rest, goes back to the tab the user was on, and the run then
  // releases the busy lock as usual (downloadMagicPortDash2's finally).
  var _mpCancel = null;   // { req: bool } while a tour runs
  function mpCancelled() { return !!(_mpCancel && _mpCancel.req); }
  // The Magic Port zip's name: the bot's name (page-controlled) capped so the
  // whole name stays well under file-system limits.
  function mpZipName() {
    var base = fileBase(nameFromUI() || assistantName());
    var bcp = Array.from(base);   // by code point: never split an emoji / surrogate pair
    if (bcp.length > 80) base = bcp.slice(0, 80).join("").replace(/[. ]+$/, "").trim() || "assistant";
    return base + " (Magic Port).zip";
  }

  // ---- Magic Port export from a 2-field bot --------------------------------
  // The 2-field app loads each part of the bot (LLM/STT, voices, webhooks,
  // tools per phase, analysis model) only when its tab is opened, and caches it.
  // So the export first takes a short READ-ONLY tour of those tabs (it only
  // switches tabs — never types, toggles or saves), reads the names shown on
  // screen, then returns to the tab the user was on and builds the file from
  // the app's own captured responses.
  var D2_TOP_TABS = ["Prompt", "LLM and STT", "Custom Variables", "Call Config", "Language and Voice",
    "Event Subscription", "Tools", "Custom Analysis"];
  var D2_GATEWAY_RE = /\/v1\/(voiceagents\/[0-9a-f-]{36}(\?|$)|tools\/[0-9a-f-]{36}|webhooks\/[0-9a-f-]{36}|webhook-events|providers|provider-models|voiceagents\/compatible-voices|voiceagents\/language-catalog)/i;

  function pageBotId() {
    var m = location.pathname.match(/\/voice-agents\/([0-9a-f-]{36})(?:[\/?#]|$)/i) ||
            location.pathname.match(/\/assistants\/([0-9a-f-]{8,})(?:[\/?#]|$)/i);
    return m ? m[1].toLowerCase() : "";
  }
  function d2Norm(s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); }
  function d2Visible(e) {
    if (!e || !e.isConnected) return false;
    var r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  // New layout (sidebar of section buttons, see MagicPortDom.v2*): true when it is showing.
  function d2NewUi() {
    try { return !!(window.MagicPortDom && window.MagicPortDom.v2IsNewUi && window.MagicPortDom.v2IsNewUi()); } catch (e) { return false; }
  }
  // New layout: the Tools section's phase tab (phase = pre_call|on_call|post_call).
  function d2PhaseTab(phase) { return document.querySelector("[role='tab'][id$='-trigger-" + phase + "']"); }
  // The top-level tab that is showing now ("" if none can be told).
  // New layout: the active section's slug ("prompt", "llm-stt", …).
  function d2CurrentTopTab() {
    if (d2NewUi()) return window.MagicPortDom.v2ActiveSection() || "";
    var tabs = [].slice.call(document.querySelectorAll("[role='tab']"));
    for (var i = 0; i < tabs.length; i++) {
      var t = d2Norm(tabs[i].textContent);
      if (D2_TOP_TABS.indexOf(t) !== -1 &&
          (tabs[i].getAttribute("aria-selected") === "true" || tabs[i].getAttribute("data-state") === "active")) return t;
    }
    return "";
  }
  var D2_LABEL_SLUG = { "prompt": "prompt", "llm and stt": "llm-stt", "custom variables": "custom-variables",
    "call config": "call-config", "language and voice": "language-voice", "event subscription": "event-subscription",
    "tools": "tools", "custom analysis": "custom-analysis" };
  function d2HasTab(label) {
    var want = String(label || "").toLowerCase();
    if (d2NewUi()) {
      // Phase tabs by id suffix ("Post Call" reads "Post CallSoon"); else a sidebar section by slug.
      var ph = { "pre call": "pre_call", "on call": "on_call", "post call": "post_call" }[want];
      if (ph) return !!d2PhaseTab(ph);
      // A section by its old tab label, its new sidebar label, or its slug.
      var slug = D2_LABEL_SLUG[want] || want;
      for (var s in D2_V2_LABEL) if (D2_V2_LABEL[s].toLowerCase() === want) slug = s;
      return !!window.MagicPortDom.v2SectionButton(slug);
    }
    return [].slice.call(document.querySelectorAll("[role='tab']")).some(function (t) {
      return d2Visible(t) && d2Norm(t.textContent).toLowerCase() === want;
    });
  }
  // Provider/Model pairs on the current tab: role=textbox boxes labelled
  // "Provider"/"Model", each holding a read-only input with the shown value.
  // New layout: <label>Provider|Model</label> + button[role=combobox] (labelled
  // through aria-labelledby / label[for]); placeholders ("Select provider",
  // "Pick a provider first") read as "". Scoped to the open section's editor.
  function d2ProviderModelPairs() {
    if (d2NewUi()) {
      var MPD = window.MagicPortDom;
      var scope = document.querySelector('section[aria-label="Models editor"]') ||
                  document.querySelector('section[aria-label="Post-call analysis editor"]') ||
                  document.querySelector("main") || document;
      var out = [], cur2 = null;
      [].slice.call(scope.querySelectorAll("button[role='combobox']")).forEach(function (b) {
        var l = d2Norm(MPD.v2LabelOf(b)).toLowerCase().replace(/\s*(\*|\(required\))\s*$/, "");
        if (l !== "provider" && l !== "model") return;
        var v = d2Norm(MPD.v2ComboValue(b));
        if (/^(select provider|pick a provider first|select a model|select model|select|loading.*)$/i.test(v)) v = "";
        if (l === "provider") { cur2 = { provider: v, model: "" }; out.push(cur2); }
        else if (cur2 && !cur2.model) { cur2.model = v; cur2 = null; }
        else out.push({ provider: "", model: v });
      });
      return out;
    }
    var boxes = [].slice.call(document.querySelectorAll("[role='textbox'][aria-label]")).filter(function (b) {
      var l = d2Norm(b.getAttribute("aria-label")).toLowerCase();
      return (l === "provider" || l === "model") && d2Visible(b);
    });
    var pairs = [], cur = null;
    boxes.forEach(function (b) {
      var l = d2Norm(b.getAttribute("aria-label")).toLowerCase();
      var inp = b.matches("input") ? b : b.querySelector("input");
      var v = d2Norm(inp ? inp.value : b.textContent);
      if (l === "provider") { cur = { provider: v, model: "" }; pairs.push(cur); }
      else if (cur && !cur.model) { cur.model = v; cur = null; }
      else pairs.push({ provider: "", model: v });
    });
    return pairs;
  }
  // The selected voice card on Language and Voice: a role=radio button with
  // aria-checked=true whose text leaves are name · provider · model (· tone).
  // The filter chips (All / provider / gender / speed) are radios too, but
  // have a single text leaf and no avatar.
  // New layout: <button role=radio data-choice-card data-value=<tts_voice_id>
  // aria-checked=true aria-label="Name, Provider, model, Gender">; the text
  // leaves there are name · gender · provider · model · tone, so the aria-label
  // is read instead (from the right: a name may itself contain ", ").
  function d2SelectedVoice() {
    if (d2NewUi()) {
      var vc = document.querySelector("[role='radio'][data-choice-card][aria-checked='true']");
      if (!vc) return null;
      var parts = String(vc.getAttribute("aria-label") || "").split(", ").map(d2Norm);
      if (parts.length >= 4) return { name: parts.slice(0, parts.length - 3).join(", "), provider: parts[parts.length - 3], model: parts[parts.length - 2] };
      if (parts.length === 3) return { name: parts[0], provider: parts[1], model: parts[2] };
      return null;
    }
    var cards = [].slice.call(document.querySelectorAll("[role='radio'][aria-checked='true']")).filter(d2Visible);
    for (var i = 0; i < cards.length; i++) {
      var leaves = [].slice.call(cards[i].querySelectorAll("*")).filter(function (e) {
        return !e.children.length && d2Norm(e.textContent);
      }).map(function (e) { return d2Norm(e.textContent); });
      if (leaves.length >= 3 || (cards[i].querySelector("img") && leaves.length >= 2))
        return { name: leaves[0] || "", provider: leaves[1] || "", model: leaves[2] || "" };
    }
    return null;
  }
  async function d2Poll(fn, ms) {
    var end = Date.now() + (ms || 2000), v = null;
    while (true) {
      try { v = fn(); } catch (e) { v = null; }
      if (v || Date.now() >= end) return v;
      await sleep(150);
    }
  }
  // Ask the interceptor for everything it kept; resolve when it answers.
  function d2AskGateway(ms) {
    return new Promise(function (res) {
      var done = false;
      function fin(v) { if (!done) { done = true; res(v); } }
      gwWaiters.push(fin);
      setTimeout(function () { fin(false); }, ms || 2000);
      askInterceptorForLatest();
    });
  }

  // The tour. onStep(label) reports progress. Returns
  // { ok, uiNames, missed:[labels], returnedTo, sections? }.
  async function d2Tour(onStep, needPrompt) {
    if (d2NewUi()) return d2TourV2(onStep, needPrompt);
    var MPI = window.MagicPortImport;
    if (!MPI || typeof MPI.gotoTab !== "function") return { ok: false, reason: "this page's tabs can't be opened by the plugin" };
    var go = function (label, budget) { return MPI.gotoTab(label, { budgetMs: budget || 5000 }); };
    var start = d2CurrentTopTab();
    var uiNames = { llm: null, stt: null, analysis: null, voice: null };
    var missed = [], sections = null;
    async function visit(label, budget) {
      if (mpCancelled()) return false;
      if (onStep) onStep(label);
      var ok = false;
      try { ok = await go(label, budget); } catch (e) { ok = false; }
      if (!ok) missed.push(label);
      return ok;
    }
    if (await visit("LLM and STT")) {
      var pairs = await d2Poll(function () {
        var p = d2ProviderModelPairs();
        return (p.length >= 2 && p[0].provider && p[1].provider) ? p : null;
      }, 2500) || d2ProviderModelPairs();
      if (pairs[0] && (pairs[0].provider || pairs[0].model)) uiNames.llm = { provider: pairs[0].provider, model: pairs[0].model };
      if (pairs[1] && (pairs[1].provider || pairs[1].model)) uiNames.stt = { provider: pairs[1].provider, model: pairs[1].model };
    }
    if (await visit("Language and Voice")) uiNames.voice = await d2Poll(d2SelectedVoice, 2500);
    await visit("Event Subscription");
    if (await visit("Tools")) {
      await sleep(300);
      var phases = ["Pre Call", "On call", "Post Call"];
      for (var i = 0; i < phases.length; i++) {
        if (!d2HasTab(phases[i])) continue;
        await visit(phases[i], 3000);
        await sleep(250);
      }
    }
    if (await visit("Custom Analysis")) {
      var ap = await d2Poll(function () { var p = d2ProviderModelPairs(); return (p[0] && p[0].provider) ? p : null; }, 1200) || d2ProviderModelPairs();
      uiNames.analysis = (ap[0] && ap[0].provider) ? { provider: ap[0].provider, model: ap[0].model } : null;
    }
    // The prompt fields live on the Prompt tab: read them there if the first
    // read (on another tab) found nothing.
    if (needPrompt && await visit("Prompt")) {
      // The tab is selected before its content mounts: wait for both editors.
      await d2Poll(function () { var g = twoFieldEditors(); return !!(g.fm && g.mp); }, 6000);
      try { sections = await runExclusive(collectSections); } catch (e) { sections = null; }
    }
    var back = start || "Prompt";
    if (onStep) onStep("back to " + back);
    var returned = false;
    try { returned = await go(back, 6000); } catch (e) { returned = false; }
    // Let the last responses land before asking for them.
    await sleep(400);
    return { ok: true, uiNames: uiNames, missed: missed, returnedTo: returned ? back : "", start: start, sections: sections };
  }

  // The same read-only tour on the new layout: sidebar sections (by slug, only
  // the open section is mounted) and the Tools phase tabs (Radix: they switch on
  // pointerdown/mousedown, a bare click does nothing). Pre Call is visited so the
  // app loads ?trigger=PRE_CALL. Never types, toggles or saves.
  var D2_V2_LABEL = { "prompt": "Prompt", "custom-variables": "Variables", "language-voice": "Language & voice",
    "llm-stt": "Models", "custom-analysis": "Post-call analysis", "call-config": "Call settings",
    "tools": "Tools", "event-subscription": "Webhooks" };
  async function d2TourV2(onStep, needPrompt) {
    var MPD = window.MagicPortDom, S = MPD.V2_SECTIONS;
    var startSlug = MPD.v2ActiveSection() || "";
    var uiNames = { llm: null, stt: null, analysis: null, voice: null };
    var missed = [], sections = null;
    function ed(label) {
      // compared by value: "&" in a quoted selector value trips some selector engines
      return function () { return [].some.call(document.querySelectorAll("section[aria-label]"), function (s) { return s.getAttribute("aria-label") === label; }); };
    }
    async function visit(slug, ready, budget) {
      if (mpCancelled()) return false;
      var label = D2_V2_LABEL[slug] || slug;
      if (onStep) onStep(label);
      var ok = false;
      try { ok = await MPD.v2GotoSection(slug, ready, budget || 8000); } catch (e) { ok = false; }
      if (!ok) missed.push(label);
      return ok;
    }
    if (await visit(S.llmStt, ed("Models editor"))) {
      var pairs = await d2Poll(function () {
        var p = d2ProviderModelPairs();
        return (p.length >= 2 && p[0].provider && p[1].provider && p[0].model && p[1].model) ? p : null;
      }, 3000) || d2ProviderModelPairs();
      if (pairs[0] && (pairs[0].provider || pairs[0].model)) uiNames.llm = { provider: pairs[0].provider, model: pairs[0].model };
      if (pairs[1] && (pairs[1].provider || pairs[1].model)) uiNames.stt = { provider: pairs[1].provider, model: pairs[1].model };
    }
    if (await visit(S.languageVoice, ed("Language & voice editor"))) uiNames.voice = await d2Poll(d2SelectedVoice, 3000);
    if (await visit(S.events, ed("Webhooks editor"))) await sleep(300);
    if (await visit(S.tools, ed("Tools editor"))) {
      await d2Poll(function () { return d2PhaseTab("on_call"); }, 2500);
      var phases = [["pre_call", "Pre Call"], ["on_call", "On call"], ["post_call", "Post Call"]];
      for (var i = 0; i < phases.length; i++) {
        var tab = d2PhaseTab(phases[i][0]);
        if (mpCancelled()) break;
        if (!tab) continue;
        // "Soon" phases (Post Call today) do nothing when pressed: skip them.
        if (tab.querySelector("[title='Soon']") || /soon$/i.test(d2Norm(tab.textContent))) continue;
        if (onStep) onStep("Tools → " + phases[i][1]);
        var on = function () { var t = d2PhaseTab(phases[i][0]); return !!t && (t.getAttribute("aria-selected") === "true" || t.getAttribute("data-state") === "active"); };
        for (var a = 0; a < 3 && !on(); a++) {
          MPD.pressSequence(d2PhaseTab(phases[i][0]) || tab);
          await d2Poll(on, 1200);
        }
        if (!on()) missed.push("Tools → " + phases[i][1]);
        await sleep(350);
      }
    }
    if (await visit(S.analysis, ed("Post-call analysis editor"))) {
      var ap = await d2Poll(function () { var p = d2ProviderModelPairs(); return (p[0] && p[0].provider) ? p : null; }, 1500) || d2ProviderModelPairs();
      uiNames.analysis = (ap[0] && ap[0].provider) ? { provider: ap[0].provider, model: ap[0].model } : null;
    }
    // The prompt editors are mounted only on the Prompt section.
    if (needPrompt && await visit(S.prompt, function () { var g = twoFieldEditors(); return !!(g.fm && g.mp); })) {
      try { sections = await runExclusive(collectSections); } catch (e) { sections = null; }
    }
    var backSlug = startSlug || S.prompt, back = D2_V2_LABEL[backSlug] || backSlug;
    if (onStep) onStep("back to " + back);
    var returned = false;
    try { returned = await MPD.v2GotoSection(backSlug, null, 6000); } catch (e) { returned = false; }
    await sleep(400);
    return { ok: true, uiNames: uiNames, missed: missed, returnedTo: returned ? back : "",
      start: startSlug ? back : "", sections: sections };
  }

  function d2CaptureMeta() {
    var gwUrls = {};
    gwStore.forEach(function (c) { gwUrls[c.url] = 1; });
    // Ring-buffer captures of the same gateway URLs are older copies: the
    // keyed store's newest copy goes last so it wins.
    var rest = capturedMeta.filter(function (m) { return !(m && D2_GATEWAY_RE.test(m.url || "") && gwUrls[m.url]); });
    return rest.concat(gwStore);
  }

  async function downloadMagicPortDash2(sections, onStep) {
    if (!window.MagicPort) { mpError(MP_RELOAD_TEXT); return false; }
    // The tour drives the page's tabs: never while another job (a migration) does.
    if (!ppLock("export")) { toast(ppBusyText(), null, "info"); return false; }
    _mpCancel = { req: false };
    try { return await downloadMagicPortDash2Locked(sections, onStep); }
    finally { _mpCancel = null; ppUnlock("export"); }
  }
  async function downloadMagicPortDash2Locked(sections, onStep) {
    resetIfNavigated();
    var hasPrompt = (sections || []).some(function (x) { return x && x.text && x.text.trim(); });
    var tour;
    try { tour = await d2Tour(onStep, !hasPrompt); }
    catch (e) { tour = { ok: false, reason: String((e && e.message) || e) }; }
    if (mpCancelled()) { toast("Magic Port cancelled — nothing was downloaded.", null, "info"); return false; }
    if (!tour.ok) { mpError(mpFailText(tour.reason || "the tabs couldn't be opened")); return false; }
    if (tour.sections && tour.sections.some(function (x) { return x && x.text && x.text.trim(); })) sections = tour.sections;
    else if (!hasPrompt) {
      // Never ship a ZIP whose prompt files are only placeholders.
      mpError("This bot's prompt is empty on the page, so there's nothing to port. If it does have a prompt, open the Prompt section, wait until it has fully loaded, then try Magic Port again.");
      return false;
    }
    if (onStep) onStep("collecting");
    var answered = await d2AskGateway(2500);
    if (mpCancelled()) { toast("Magic Port cancelled — nothing was downloaded.", null, "info"); return false; }
    resetIfNavigated();
    var promptFiles = magicPortPromptFiles(sections || []);
    var built;
    try {
      built = window.MagicPort.buildConfig({
        platform: "dash2",
        captures: captured.slice(),
        captureMeta: d2CaptureMeta(),
        promptFiles: promptFiles,
        uiNames: tour.uiNames,
        botId: pageBotId(),
        pluginVersion: PP_VERSION
      });
    } catch (e) { built = { ok: false, reason: "the bot data couldn't be read (" + ((e && e.message) || e) + ")" }; }
    if (!built || !built.ok) {
      mpError(mpFailText((built && built.reason) || (answered ? "couldn't read this bot" : "no bot data was captured")));
      return false;
    }
    var fname = mpZipName();
    saveZip(window.MagicPort.buildZipFiles(built.config, promptFiles), fname);
    var n = ((built.config.data || {}).variables || []).length;
    var msg = "Magic Port ZIP downloaded — " + n + " variables + configs" +
      (built.config.containsCredentials ? " (contains credentials)" : "");
    if (tour.missed.length) msg += ". Couldn't open: " + tour.missed.join(", ") + " — check those parts after importing";
    if (!tour.returnedTo && tour.start) msg += ". Couldn't return to " + tour.start;
    toast(msg);
    _lastDl = "Magic Port ZIP downloaded."; setLinks(true);
    return true;
  }

  // ========================================================================
  //  the 2-field dashboard — export support
  // ========================================================================
  function isTwoField() {
    // the 2-field dashboard (production and QA/dev addresses are listed in
    // manifest.json; host.js matches them). The Voicebot POC admin's template
    // editor is 2-field too (Opening line + Persona prompt): see isPoc().
    var l = window.PPHost && window.PPHost.layout();
    return l === "dash2" || l === "poc";
  }
  // The Voicebot POC admin (v5.1.0): its template editor's two plain text boxes
  // stand for First Message (Opening line) and Main Prompt (Persona prompt).
  // Placeholders there are plain text ({{name}}, @{{name}}, @((name))); there is
  // no Magic Port (its scripts aren't loaded) and PromptPort never saves.
  function isPoc() { return !!(window.PPHost && window.PPHost.layout() === "poc"); }
  // ---- Ringg's sectioned layout (v5.3.0) ----------------------------------
  // Ringg shows one section at a time from its left menu ("Navigate to Prompt",
  // "Navigate to Advanced Analysis" …); the 5 buckets exist only on Prompt.
  // Reading or writing them from another section picked up the wrong boxes (a
  // Magic Port file from Advanced Analysis held "Good Afternoon" as its First
  // Message and empty buckets). So every read / write of the buckets first opens
  // Prompt and stays there. The open section is the menu button with the
  // "bg-background-surface3" class (seen live 2026-12-08).
  function ringgPromptNav() { return isTwoField() ? null : document.querySelector('button[aria-label="Navigate to Prompt"]'); }
  function ringgEditorsReady() {
    try {
      var by = {};
      window.PPExtract.sectionEditors().forEach(function (x) { by[x.key] = x.el; });
      return !!(by["first-message"] && by["objective"]);
    } catch (e) { return false; }
  }
  function ringgOffPrompt() {
    var nav = ringgPromptNav();
    if (!nav) return false;   // the older one-page layout: nothing to open
    var act = function (b) { return b.classList.contains("bg-background-surface3"); };
    if (act(nav)) return false;
    var items = [].slice.call(document.querySelectorAll('button[aria-label^="Navigate to "]'));
    // another section is marked open → off Prompt; nothing marked → judge by the editors
    return items.some(act) ? true : !ringgEditorsReady();
  }
  async function ringgToPrompt() {
    if (!ringgOffPrompt()) return true;
    var nav = ringgPromptNav();
    try { if (window.MagicPortDom && window.MagicPortDom.clickEl) window.MagicPortDom.clickEl(nav); else nav.click(); }
    catch (e) { try { nav.click(); } catch (e2) {} }
    var t0 = Date.now();
    while (Date.now() - t0 < 9000) {
      if (!ringgOffPrompt() && ringgEditorsReady()) { await sleep(400); return true; }
      await sleep(200);
    }
    return false;
  }
  var RINGG_NO_PROMPT = "Couldn't open the Prompt section — open it on the page, then try again.";
  // The two fields as the page names them (POC: "Opening line" / "Persona
  // prompt"); file names stay "First message.md" / "Main Prompt.md" everywhere.
  function tFM() { return isPoc() ? "Opening line" : "First Message"; }
  function tMP() { return isPoc() ? "Persona prompt" : "Main Prompt"; }
  // The page's own save button, as the user sees it.
  function tSave() { return isPoc() ? "Save changes" : "Save"; }
  // POC: the text box right after a label (exact text) inside the Conversation card.
  function pocEditors() {
    var norm = function (t) { return String(t || "").replace(/\s+/g, " ").trim(); };
    var h = [].slice.call(document.querySelectorAll("section h2")).filter(function (x) { return norm(x.textContent) === "Conversation"; })[0];
    var card = h && h.closest("section");
    if (!card) return { fm: null, mp: null };
    var after = function (text) {
      var lab = [].slice.call(card.querySelectorAll("label")).filter(function (l) { return norm(l.textContent) === text; })[0];
      if (!lab) return null;
      return [].slice.call(card.querySelectorAll("textarea")).filter(function (t) { return !!(lab.compareDocumentPosition(t) & 4); })[0] || null;
    };
    var fm = after("Opening line"), mp = after("Persona prompt");
    if (fm && mp && fm === mp) fm = null;
    return { fm: fm, mp: mp };
  }
  // POC: placeholders are plain text, so {{name}} (without @) is kept out of
  // Find / Replace too — applyReplace already keeps @{{x}}, @((x)), @||x||.
  var POC_TOKEN_RE = /@?\{\{[^{}\n]+\}\}|@\(\([^()\n]+\)\)|@\|\|[^|\n]+\|\|/g;
  function pocReplace(text, query, replacement, opts) {
    var src = String(text || ""), out = "", last = 0, n = 0, m, r;
    POC_TOKEN_RE.lastIndex = 0;
    while ((m = POC_TOKEN_RE.exec(src))) {
      r = applyReplace(src.slice(last, m.index), query, replacement, opts); out += r.text + m[0]; n += r.count;
      last = m.index + m[0].length;
    }
    r = applyReplace(src.slice(last), query, replacement, opts); out += r.text; n += r.count;
    return { text: out, count: n };
  }
  // POC Find: where the matches are in a text box — the same matches boxReplace
  // counts (placeholders and mention spans masked out, same length).
  var POC_SPAN_RE = /<span\b[^>]*>[\s\S]*?<\/span>/gi;
  function pocMatches(text, query, opts) {
    var mask = function (t) { return t.replace(/[\s\S]/g, "\uFFFC"); };
    var src = String(text || "").replace(POC_TOKEN_RE, mask).replace(POC_SPAN_RE, function (t) {
      return /data-type="mention"/i.test(t) || /class="[^"]*mention/i.test(t) || /data-id=/i.test(t) ? mask(t) : t;
    });
    var re = findRegex(query, opts), out = [], m;
    while ((m = re.exec(src))) {
      if (!m[0].length) { re.lastIndex++; continue; }
      out.push({ start: m.index, end: m.index + m[0].length });
    }
    return out;
  }
  // POC: show one match — select it in its box and scroll it to the middle (a
  // text box can't be highlighted, so the selection is the marker).
  function pocSelectInBox(h) {
    var ta = h && h.box;
    if (!ta || !ta.isConnected) return;
    try {
      ta.scrollIntoView({ block: "nearest" });
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(h.start, h.end);
      var cs = getComputedStyle(ta), lh = parseFloat(cs.lineHeight) || 20, mirror = document.createElement("div");
      ["width", "fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth", "boxSizing", "wordBreak", "overflowWrap", "tabSize"].forEach(function (k) { mirror.style[k] = cs[k]; });
      mirror.style.cssText += ";position:absolute;visibility:hidden;top:0;left:-9999px;white-space:pre-wrap;height:auto";
      mirror.textContent = ta.value.slice(0, h.start) + "\u200b";
      document.body.appendChild(mirror);
      var y = mirror.scrollHeight;
      mirror.remove();
      if (ta.scrollHeight > ta.clientHeight + 1) ta.scrollTop = Math.max(0, y - ta.clientHeight / 2 - lh);
      else {   // a box that grows with its text: scroll the page to the line instead
        var r = ta.getBoundingClientRect();
        window.scrollTo({ top: window.scrollY + r.top + y - window.innerHeight / 2 });
      }
    } catch (e) {}
  }
  function boxReplace(text, query, replacement, opts) {
    return isPoc() ? pocReplace(text, query, replacement, opts) : applyReplace(text, query, replacement, opts);
  }

  // The panel's Prompt tab has two TipTap editors, each right after an <h3>
  // label: "First Message" and "Main Prompt". No fallback to "the first editors
  // on the page": on another tab (e.g. Custom Analysis) that would be the wrong
  // editor, so a missing label means "not found".
  function twoFieldEditors() {
    if (isPoc()) return pocEditors();
    function own(e) {
      var t = "";
      for (var i = 0; i < e.childNodes.length; i++) {
        if (e.childNodes[i].nodeType === 3) t += e.childNodes[i].textContent;
      }
      return t.replace(/\s+/g, " ").trim();
    }
    // New layout: <section aria-label="Prompt editor"> holds one
    // <section aria-labelledby> per field, its <h3> reading "First message" /
    // "Main prompt" (an edited field adds an sr-only "Edited" child, so only the
    // h3's own text counts). Only that section is searched: Post-call analysis
    // has a TipTap editor of its own. Off the Prompt section: not found.
    var proot = document.querySelector('section[aria-label="Prompt editor"]');
    if (proot || d2NewUi()) {
      if (!proot) return { fm: null, mp: null };
      var pe = [].slice.call(proot.querySelectorAll(".ProseMirror"));
      var heads = [].slice.call(proot.querySelectorAll("h1,h2,h3,h4,h5,label"));
      var byHead = function (text) {
        var h = heads.filter(function (e) { return own(e).toLowerCase() === text; })[0];
        if (!h) return null;
        var box = h.closest("section[aria-labelledby]");
        var inBox = box && box !== proot ? box.querySelector(".ProseMirror") : null;
        if (inBox) return inBox;
        for (var i = 0; i < pe.length; i++) if (h.compareDocumentPosition(pe[i]) & 4) return pe[i];
        return null;
      };
      var nf = byHead("first message"), nm = byHead("main prompt");
      if (nf && nm && nf === nm) nf = null;
      return { fm: nf, mp: nm };
    }
    var eds = [].slice.call(document.querySelectorAll(".ProseMirror"));
    var labels = [].slice.call(document.querySelectorAll("h1,h2,h3,h4,h5,label,span,div,p"));
    function editorAfter(text) {
      var h = labels.filter(function (e) { return own(e) === text; })[0];
      if (!h) return null;
      for (var i = 0; i < eds.length; i++) {
        if (h.compareDocumentPosition(eds[i]) & 4) return eds[i];
      }
      return null;
    }
    var fm = editorAfter("First Message");
    var mp = editorAfter("Main Prompt");
    if (fm && mp && fm === mp) fm = null;   // the First Message label has no editor of its own
    return { fm: fm, mp: mp };
  }

  // New layout: true when the prompt editors aren't mounted because another
  // section is open (only the Prompt section mounts them).
  function d2OffPrompt() {
    if (!isTwoField() || !d2NewUi()) return false;
    var MPD = window.MagicPortDom;
    if (!MPD || !MPD.v2ActiveSection || !MPD.V2_SECTIONS) return false;
    if (MPD.v2ActiveSection() === MPD.V2_SECTIONS.prompt) return false;
    var g = twoFieldEditors();
    return !(g.fm || g.mp);
  }
  // New layout: run fn() on the Prompt section, then go back to the section
  // the user was on. Only switches sections (edits made elsewhere stay pending;
  // Save / Discard are never pressed) and holds the busy lock (kind) while
  // away. → { ok, value } or { ok:false, why:"busy"|"noprompt" }.
  async function d2OnPromptSection(fn, kind) {
    var MPD = window.MagicPortDom;
    if (!d2OffPrompt()) return { ok: true, value: await fn() };
    if (!ppLock(kind)) return { ok: false, why: "busy" };
    var start = MPD.v2ActiveSection() || "", ready = function () { var g = twoFieldEditors(); return !!(g.fm && g.mp); };
    var subTabs = d2SelectedSubTabs();   // e.g. Tools → "Pre Call": put back after the round trip
    try {
      var went = false;
      try { went = await MPD.v2GotoSection(MPD.V2_SECTIONS.prompt, ready, 9000); } catch (e) { went = false; }
      if (!went) return { ok: false, why: "noprompt" };
      var v = await fn();
      await sleep(350);   // let the app take in an edit before its editor unmounts
      return { ok: true, value: v };
    } finally {
      if (start && MPD.v2ActiveSection() !== start) {
        try { await MPD.v2GotoSection(start, null, 6000); } catch (e) {}
        try { await d2RestoreSubTabs(subTabs); } catch (e) {}
      }
      ppUnlock(kind);
    }
  }
  // The inner tabs selected in the open section (Tools: Pre Call / On call …).
  // A section switch remounts it on its first tab, so a round trip to Prompt
  // records them first and selects them again on return.
  function d2SubTabKey(t) {
    var id = t.id || "", m = /-trigger-(.+)$/.exec(id);
    return { suffix: m ? m[1] : "", text: (t.textContent || "").replace(/\s+/g, " ").trim() };
  }
  function d2SubTabsNow() {
    var main = document.querySelector("main") || document.body;
    return [].slice.call(main.querySelectorAll('[role="tab"]')).filter(function (t) {
      return !t.closest('nav[aria-label="Agent sections"], [role="dialog"], #promptport-host-v41') && t.offsetParent !== null;
    });
  }
  function d2SelectedSubTabs() {
    try {
      return d2SubTabsNow().filter(function (t) { return t.getAttribute("aria-selected") === "true"; }).map(d2SubTabKey);
    } catch (e) { return []; }
  }
  async function d2RestoreSubTabs(keys) {
    if (!keys || !keys.length) return;
    var MPD = window.MagicPortDom;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i], tab = null;
      var find = function () {
        tab = d2SubTabsNow().filter(function (t) {
          var c = d2SubTabKey(t);
          return k.suffix ? c.suffix === k.suffix : (k.text && c.text === k.text);
        })[0] || null;
        return !!tab;
      };
      var t0 = Date.now();
      while (!find() && Date.now() - t0 < 3000) await sleep(150);
      if (!tab || tab.getAttribute("aria-selected") === "true") continue;
      try { if (MPD && MPD.pressSequence) MPD.pressSequence(tab); else tab.click(); } catch (e) {}
      await sleep(250);
    }
  }

  async function collectTwoField(kind) {
    // New layout, another section open: read on the Prompt section, then come
    // back. Off the Prompt section the editors don't exist, so a section that
    // can't be opened (another job holds the page) is an error — never a read
    // of the off-section page, which would come back as two empty fields.
    if (d2OffPrompt()) {
      var rp = await d2OnPromptSection(collectTwoFieldHere, kind || "export");
      if (rp.ok) return rp.value;
      var err = new Error(rp.why === "busy" ? ppBusyText() : "Couldn't open the Prompt section to read it.");
      err.busy = rp.why === "busy";
      err.plain = true;   // a sentence fit to show the user as is
      throw err;
    }
    return collectTwoFieldHere();
  }
  async function collectTwoFieldHere() {
    var m = twoFieldEditors();
    async function read(el, key) {
      if (!el) return { md: "" };
      var cap = await copyEditor(el);
      var out = { md: "", html: cap.html || "", partial: !!cap.partial, short: !!cap.short };
      if (cap.html) out.md = memoMarkdown(key, cap.html, { html: true });
      else if (cap.text) out.md = memoMarkdown(key, cap.text, { text: true });
      return out;
    }
    function row(key, title, filename, r) {
      var o = { key: key, title: title, filename: filename, text: r.md, source: r.md ? "ui" : "none" };
      if (r.html) o.html = r.html;          // the editor's own HTML (Undo restores it as is)
      if (r.partial) o.partial = true;      // the copy came back shorter than the field
      else if (r.short) o.short = true;     // a bit short (60-80%): warn only
      return o;
    }
    var fm = await read(m.fm, "first-message");
    var mp = await read(m.mp, "main-prompt");
    return [
      row("first-message", tFM(), "First message.md", fm),
      row("main-prompt", tMP(), "Main Prompt.md", mp)
    ];
  }

  // Split a Main Prompt organised under level-1 "# Section" headings back into
  // the 4 Dash5 buckets. Succeeds ONLY when every # heading names a bucket
  // (Objective, Response Guidelines, Conversation Flow/Script, FAQs), they appear
  // in that order with no repeats, and there's no stray text above the first one.
  // ##/### sub-headings are content; lines inside ``` fences are never headings.
  // A bucket that is simply absent is allowed (our own 2-bucket export skips
  // empty buckets) — it becomes an empty file.
  var MAIN_SPLIT_KEYS = ["objective", "response-guideline", "conversation-script", "faqs"];
  // Names that DELIMIT sections inside a markdown file. Deliberately narrower
  // than the page-detection labels: everyday words ("Goal", "Greeting",
  // "Purpose", "Script", "Guidelines") are common sub-headings inside a bucket
  // and must never split it.
  var CANON_NAMES = {
    "first-message": ["first message", "welcome message", "opening message", "initial message", "first_message"],
    "objective": ["objective", "objectives"],
    "response-guideline": ["response guidelines", "response guideline"],
    "conversation-script": ["conversation script", "conversation flow", "call script"],
    "faqs": ["faqs", "faq", "frequently asked questions"]
  };
  var MAIN_NAMES = ["main prompt", "system prompt"];
  function canonicalSection(str) {
    var n = normName(String(str || "").replace(/^\s*\d+\s*[-_.)\]]*\s*/, ""));
    if (!n) return null;
    var secs = window.PPExtract.SECTIONS;
    for (var i = 0; i < secs.length; i++) {
      var names = CANON_NAMES[secs[i].key] || [];
      for (var j = 0; j < names.length; j++) if (normName(names[j]) === n) return secs[i];
    }
    return null;
  }
  function isMainHeading(str) {
    var n = normName(str);
    return MAIN_NAMES.some(function (x) { return normName(x) === n; });
  }
  // "# Title" (an <h1>). An escaped "\\# Title" is a PARAGRAPH that starts
  // with a literal "#", never a heading — so it never splits a Main Prompt.
  var ATX_H1_RE = /^ {0,3}#(?!#)[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
  // Any ATX heading ("#".."######"): [line, hashes, title] or null. The same
  // captures as /^\s{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/ (closing #s and
  // spaces dropped from the title), but in linear time: that regex backtracked
  // cubically on long space runs. A line over 500 chars is never a heading here.
  var MD_HEAD_PRE = /^\s{0,3}(#{1,6})([ \t]+)/;
  function mdHeading(L) {
    L = String(L);
    if (L.length > 500) return null;
    var m = MD_HEAD_PRE.exec(L);
    if (!m) return null;
    var r = L.slice(m[0].length), e = r.length, c;
    if (/[\r\n\u2028\u2029]/.test(r)) return null;   // "." never spans a line break
    while (e > 0 && ((c = r.charAt(e - 1)) === " " || c === "\t")) e--;
    while (e > 0 && r.charAt(e - 1) === "#") e--;
    while (e > 0 && ((c = r.charAt(e - 1)) === " " || c === "\t")) e--;
    // the title is never empty: "# ##" → "#", "#   " → " " (as the regex)
    var t = e > 0 ? r.slice(0, e) : r ? r.charAt(0) : m[2].length > 1 ? m[2].charAt(m[2].length - 1) : null;
    return t == null ? null : [L, m[1], t];
  }
  function headingTitle(raw) {
    return String(raw).replace(/\\([\\`*_{}\[\]()#+\-.!])/g, "$1").replace(/[*_`]+/g, "").trim();
  }
  // Code-fence state for a line-by-line scan: call it with each line; it
  // returns true for a fence line or a line inside a fence. A fence closes only
  // on the SAME character with at least the opening length (CommonMark), so a
  // "```" line inside a "````" block, or "~~~" inside "```", is content.
  function fenceTracker() {
    var open = null;
    return function (L) {
      var m;
      if (open) {
        m = L.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (m && m[1].charAt(0) === open.ch && m[1].length >= open.len) open = null;
        return true;
      }
      m = L.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      // a backtick fence's info string can't contain a backtick ("``` x`" is inline code)
      if (m && !(m[1].charAt(0) === "`" && m[2].indexOf("`") !== -1)) { open = { ch: m[1].charAt(0), len: m[1].length }; return true; }
      return false;
    };
  }
  // A setext H1 ("Title" over "===") that names a bucket, written by
  // innerBucketH1s, back to "# Title" (outside code fences).
  function restoreInnerH1s(text) {
    var lines = String(text).split("\n"), inFence = fenceTracker(), out = [];
    for (var i = 0; i < lines.length; i++) {
      var L = lines[i];
      if (inFence(L)) { out.push(L); continue; }
      if (i + 1 < lines.length && /^ {0,3}=+[ \t]*$/.test(lines[i + 1]) && /\S/.test(L) &&
          (i === 0 || !/\S/.test(lines[i - 1])) && !/^ {0,3}([-*+>#]|\d+[.)]|`{3}|~{3})/.test(L) &&
          canonicalSection(headingTitle(L))) {
        // drop the separator line innerBucketH1s added, and the one escape it added
        if (i > 0 && lines[i - 1] === INNER_H1_GAP && out.length && out[out.length - 1] === INNER_H1_GAP) out.pop();
        var T = L.trim();
        if (/^\\+([-*+>#=]|`{3}|~{3})/.test(T)) T = T.slice(1);
        else if (/^\d+\\+[.)]/.test(T)) T = T.replace(/^(\d+)\\/, "$1");
        out.push("# " + T); i++; continue;
      }
      out.push(L);
    }
    return out.join("\n");
  }
  // How many # headings (outside code fences) these lines hold. Two or more
  // above a first section that isn't Objective ("# Goal … # Guidelines … # FAQ")
  // are sections with other names, not a title.
  function preHasH1(lines) {
    var inFence = fenceTracker(), n = 0;
    for (var i = 0; i < lines.length; i++) {
      if (inFence(lines[i])) continue;
      if (ATX_H1_RE.test(lines[i])) n++;
    }
    return n;
  }
  function splitMainPrompt(md) {
    var lines = String(md || "").replace(/\r\n?/g, "\n").split("\n");
    var heads = [], inFence = fenceTracker();
    for (var i = 0; i < lines.length; i++) {
      var L = lines[i];
      if (inFence(L)) continue;
      var m = L.match(ATX_H1_RE);
      if (!m) continue;
      var title = headingTitle(m[1]);
      var sec = canonicalSection(title);
      // An H1 that isn't a section name (e.g. "# Intro" inside Objective) is
      // ordinary content of the section it sits in — never a split point.
      if (!sec) continue;
      heads.push({ line: i, title: title, key: sec.key });
    }
    if (!heads.length) {
      return { ok: false, reason: "No # headings found in Main Prompt." };
    }
    for (var h = 0; h < heads.length; h++) {
      var k = heads[h].key;
      if (MAIN_SPLIT_KEYS.indexOf(k) === -1) {
        return { ok: false, reason: "\"# " + heads[h].title + "\" isn't one of: Objective, Response Guidelines, Conversation Flow, FAQs." };
      }
      if (h > 0 && MAIN_SPLIT_KEYS.indexOf(k) <= MAIN_SPLIT_KEYS.indexOf(heads[h - 1].key)) {
        return { ok: false, reason: "# headings are out of order or repeated (expected Objective → Response Guidelines → Conversation Flow → FAQs)." };
      }
    }
    var parts = {};
    heads.forEach(function (hd, idx) {
      var end = idx + 1 < heads.length ? heads[idx + 1].line : lines.length;
      parts[hd.key] = restoreInnerH1s(lines.slice(hd.line + 1, end).join("\n").trim());
    });
    var pre = lines.slice(0, heads[0].line).join("\n").replace(/<!--[\s\S]*?-->/g, "").trim();
    if (pre && heads[0].key !== "objective" && preHasH1(lines.slice(0, heads[0].line)) >= 2) {
      // "# Goal … # Guidelines … # FAQ": the # headings above the first section
      // aren't section names, so this isn't a short intro — never pour it into
      // one bucket.
      return { ok: false, reason: "its # headings aren't all section names (found # headings above “# " + heads[0].title + "”).", preH1: true,
        pre: pre, parts: parts, firstKey: heads[0].key };
    }
    if (pre) {
      // Export can't place this text, so 5 Buckets stays off; import keeps it
      // by adding it to the first section (see resolveImportPlan).
      return { ok: false, reason: "There's text above the first # heading in Main Prompt.", pre: pre, parts: parts, firstKey: heads[0].key };
    }
    return { ok: true, parts: parts, found: heads.map(function (x) { return x.key; }) };
  }

  // Turn the two Dash2 fields into the 5 Dash5 buckets — or null if Main Prompt
  // isn't organised under the # headings.
  function twoFieldFiveSections(sections) {
    var byKey = {};
    (sections || []).forEach(function (s) { if (s && s.key) byKey[s.key] = s; });
    var sp = splitMainPrompt(byKey["main-prompt"] ? byKey["main-prompt"].text : "");
    if (!sp.ok) return null;
    return window.PPExtract.SECTIONS.map(function (sec) {
      var text = sec.key === "first-message"
        ? ((byKey["first-message"] || {}).text || "")
        : (sp.parts[sec.key] || "");
      return { key: sec.key, title: sec.title, filename: sec.filename, text: text, source: "ui" };
    });
  }

  // Cheap, side-effect-free check of the LIVE Main Prompt editor (no copying,
  // no clipboard) — used to enable/disable "Download 5 Buckets" before the user
  // clicks. The authoritative check runs again on the collected text at download.
  function liveMainSplit() {
    try {
      var mp = twoFieldEditors().mp;
      // New layout, another section open: the download reads the Prompt section and checks then.
      if (!mp && d2OffPrompt()) return { ok: true, deferred: true, reason: "" };
      if (!mp) return { ok: false, reason: "Main Prompt editor not found on this page." };
      // POC: a plain text box — its text is its value (its HTML is empty).
      if (isPoc() && (mp.tagName === "TEXTAREA" || mp.tagName === "INPUT")) return splitMainPrompt(mp.value || "");
      return splitMainPrompt(window.PPExtract.toMarkdown(liveEditorHtml(mp), { html: true }));
    } catch (e) { return { ok: false, reason: "Couldn't read Main Prompt." }; }
  }

  // An editor's live HTML without the DOM-only decorations the editor adds
  // (they are not part of the saved text): a plain {{x}} the new layout wraps in
  // span.mention-unknown-text, @-suggestion spans, the separator image and the
  // trailing <br> ProseMirror keeps at the end of a block.
  function liveEditorHtml(ed) {
    var c = ed.cloneNode(true);
    [].slice.call(c.querySelectorAll("img.ProseMirror-separator, br.ProseMirror-trailingBreak")).forEach(function (n) { n.remove(); });
    [].slice.call(c.querySelectorAll("span.mention-unknown-text, span.suggestion")).forEach(function (n) {
      if (n.getAttribute("data-type") === "mention") return;
      while (n.firstChild) n.parentNode.insertBefore(n.firstChild, n);
      n.remove();
    });
    return c.innerHTML || "";
  }

  function fallbackSections() { return isTwoField() ? [] : exportFallbackSections(); }

  // One place that performs a download in either format, on either site.
  function doDownload(format, sections) {
    var secs = (sections && sections.length) ? sections : fallbackSections();
    // A field whose copy came back clearly shorter than the editor shows: the
    // download goes ahead, but never silently — say which, after its own toast.
    var cut = secs.filter(function (s) { return s && (s.partial || s.short); }).map(function (s) { return s.title || s.key; });
    if (cut.length) setTimeout(function () {
      toast("Check " + cut.join(", ") + " in the download: the copy came back shorter than the field on the page — it may be cut off. Export again to be sure.", null, "info");
    }, 1800);
    if (format === "magic") {
      return downloadMagicPort(secs);
    }
    // Nothing read from the page (it hasn't loaded its sections): say so, and
    // don't download a ZIP of empty placeholder files.
    if (!secs.some(function (s) { return s && s.text && String(s.text).trim(); })) {
      toast(isTwoField() && d2NewUi()
        ? "Nothing to export — couldn't read the Prompt section. Open it, wait for it to load, then try again."
        : NOTHING_TO_EXPORT, null, "info");
      return false;
    }
    if (format === "two") {
      downloadZipTwo(secs);
      toast("2-bucket ZIP downloaded — " + tFM() + " + " + tMP());
      _lastDl = "2-bucket ZIP downloaded."; setLinks(true);
      return true;
    }
    if (isTwoField()) {
      var five = twoFieldFiveSections(secs);
      if (!five) {
        var why = splitMainPrompt(((secs.filter(function (s) { return s.key === "main-prompt"; })[0]) || {}).text || "").reason;
        toast("Can't split into 5 buckets — " + why + " Use Download 2 Buckets.");
        return false;
      }
      secs = five;
    }
    var ready = secs.filter(function (s) { return s.text && s.text.trim(); }).length;
    downloadZip(secs);
    toast("5-bucket ZIP downloaded — " + ready + " of 5 sections had content");
    _lastDl = "5-bucket ZIP downloaded."; setLinks(true);
    return true;
  }

  // ========================================================================
  //  IMPORT: write a zip of 5 .md files back into the buckets
  // ========================================================================
  function normName(s) {
    return String(s == null ? "" : s).toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  // Match an uploaded file name to one of the 5 sections. Handles a leading
  // order prefix ("1_First_Message", "02-objective", "4_Conversation_Flow"),
  // any folder path, and name variants (Conversation Flow ↔ Conversation Script).
  function fileStem(fileName) {
    return String(fileName || "").split(/[\\/]/).pop()
      .replace(/\.(md|markdown|txt)$/i, "")
      .trimEnd()   // trim the end first: the suffix match below then needs no \s* runs (no backtracking)
      .replace(/(?:\(\d+\)|[-_ ]copy(?:\s*\(?\d+\)?)?)$/i, "")
      .trim();
  }
  // A file name with no copy marker ("Objective.md", not "Objective (1).md" /
  // "Objective copy.md").
  function isPlainName(fileName) {
    var raw = String(fileName || "").split(/[\\/]/).pop().replace(/\.(md|markdown|txt)$/i, "").trim();
    return raw === fileStem(fileName);
  }
  function matchSection(fileName) {
    var base = fileStem(fileName);
    if (base.length > 255) base = base.slice(-255);   // no real file name is longer; keeps the loop below bounded
    var hit = matchStem(base);
    if (hit) return hit;
    // An exported name with something put in front of it ("x10-1730-2_Objective",
    // "Bot - 4_Conversation_Script"): match the numbered export name at the end.
    for (var i = 1; i < base.length; i++) {
      if (!/[-_ .]/.test(base.charAt(i - 1))) continue;
      var tail = base.slice(i);
      if (!/^\d{1,2}[-_ .]+[^\d\s]/.test(tail)) continue;
      hit = matchStem(tail);
      if (hit) return hit;
    }
    return null;
  }
  function matchStem(base) {
    var stripped = base.replace(/^\s*\d+\s*[-_.)\]]*\s*/, ""); // drop "1_", "02-", "7 ", "3."
    var cands = [normName(base)];
    var ns = normName(stripped);
    if (ns && cands.indexOf(ns) === -1) cands.push(ns);
    var secs = window.PPExtract.SECTIONS;
    for (var i = 0; i < secs.length; i++) {
      var sec = secs[i];
      var keys = [normName(sec.filename.replace(/\.md$/i, "")), normName(sec.title)];
      for (var j = 0; j < sec.labels.length; j++) keys.push(normName(sec.labels[j]));
      for (var c = 0; c < cands.length; c++) {
        if (cands[c] && keys.indexOf(cands[c]) !== -1) return sec;
      }
    }
    return null;
  }

  // Whitelist sanitizer — strips scripts, event handlers, and dangerous tags so
  // an imported/edited zip can't run JS when its HTML is pasted into the page.
  var SANI_ALLOWED = { P:1,BR:1,STRONG:1,B:1,EM:1,I:1,U:1,S:1,CODE:1,PRE:1,BLOCKQUOTE:1,
    H1:1,H2:1,H3:1,H4:1,H5:1,H6:1,UL:1,OL:1,LI:1,TABLE:1,THEAD:1,TBODY:1,TR:1,TH:1,TD:1,
    SPAN:1,A:1,HR:1,DIV:1,DEL:1,STRIKE:1 };
  // Removed WITH their content (code, media, embedded documents). Every other
  // non-allowed element is unwrapped: its (cleaned) text stays.
  var SANI_DANGER = { SCRIPT:1,STYLE:1,IFRAME:1,OBJECT:1,EMBED:1,LINK:1,META:1,BASE:1,
    IMG:1,SVG:1,MATH:1,VIDEO:1,AUDIO:1,SOURCE:1,CANVAS:1,INPUT:1,TEMPLATE:1,NOSCRIPT:1,NOEMBED:1,NOFRAMES:1,FRAME:1,FRAMESET:1 };
  // Links may only point at web / mail / phone addresses.
  var SANI_URL_PROTOCOLS = { "http:":1, "https:":1, "mailto:":1, "tel:":1 };
  var SANI_SPAN_CLASSES = { "mention":1, "node-mention":1 };
  function safeUrl(v) {
    // The URL parser ignores C0/C1 control characters and whitespace, so a
    // prefix check on the raw value can be fooled ("\u0001javascript:") — strip
    // them first, then decide by the PARSED protocol.
    var clean = String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, "").trim();
    if (!clean) return null;
    var proto;
    try { proto = new URL(clean).protocol; } catch (e) { return null; }   // relative → no scheme → dropped
    return SANI_URL_PROTOCOLS[String(proto).toLowerCase()] ? clean : null;
  }
  // Parse an HTML fragment straight into <body> (no wrapper element, so a stray
  // "</div>" in the content can't close the wrapper and cut off the rest).
  function parseBody(html) {
    return new DOMParser().parseFromString("<!doctype html><body>" + String(html == null ? "" : html), "text/html").body;
  }
  var SANI_ATTRS = {
    SPAN: ["data-type","data-id","data-label","data-display-label","data-mention-suggestion-char","class"],
    A: ["href"], TH: ["colspan","rowspan"], TD: ["colspan","rowspan"], CODE: ["class"], PRE: ["class"],
    OL: ["start"]   // a numbered list that continues after a paragraph ("3. …") keeps its number
  };
  var SANI_HTML_NS = "http://www.w3.org/1999/xhtml";
  // A mention chip's data-id must be a token in one of the 3 forms hydrateMentions
  // writes ("{{name}}", "((name))", "||name||" — MENTION_TOKEN_RE without the "@"),
  // with no <>"' in it. Anything else loses its mention attributes (its text
  // stays). The labels are never trusted: present ones are rebuilt from the id.
  var SANI_MENTION_ID = /^(?:\{\{[^{}<>"']+\}\}|\(\([^()<>"']+\)\)|\|\|[^|<>"']+\|\|)$/;
  function saniMention(sp) {
    var id = sp.getAttribute("data-id");
    if (id != null && !SANI_MENTION_ID.test(id)) {
      ["data-type", "data-id", "data-label", "data-display-label", "data-mention-suggestion-char", "class"].forEach(function (n) { sp.removeAttribute(n); });
      return;
    }
    ["data-label", "data-display-label"].forEach(function (n) {
      if (!sp.hasAttribute(n)) return;
      if (id == null) sp.removeAttribute(n); else sp.setAttribute(n, id);
    });
  }
  function sanitizeHtml(html) {
    var root;
    try { root = parseBody(html); }
    catch (e) { return htmlToText(html); }
    if (!root) return htmlToText(html);
    (function clean(node) {
      var kids = Array.prototype.slice.call(node.childNodes);
      kids.forEach(function (ch) {
        if (ch.nodeType === 8) { ch.parentNode.removeChild(ch); return; }   // comment
        if (ch.nodeType !== 1) return;                                       // text ok
        // SVG / MathML elements report lower-case tag names: compare upper-case,
        // and drop anything outside the HTML namespace WITH its content.
        var tag = String(ch.localName || ch.tagName || "").toUpperCase();
        if (SANI_DANGER[tag] || (ch.namespaceURI && ch.namespaceURI !== SANI_HTML_NS)) { ch.parentNode.removeChild(ch); return; }
        clean(ch); // clean subtree first
        if (!SANI_ALLOWED[tag]) { // unwrap unknown tag, keep its (cleaned) children
          while (ch.firstChild) ch.parentNode.insertBefore(ch.firstChild, ch);
          ch.parentNode.removeChild(ch);
          return;
        }
        var allow = SANI_ATTRS[tag] || [];
        Array.prototype.slice.call(ch.attributes).forEach(function (a) {
          var nm = a.name.toLowerCase();
          if (nm.indexOf("on") === 0 || allow.indexOf(nm) === -1) { ch.removeAttribute(a.name); return; }
          if (nm === "class" && (tag === "CODE" || tag === "PRE") && !/^language-[\w+#.-]+$/.test(a.value || "")) { ch.removeAttribute(a.name); return; }
          if (nm === "start" && !/^\d{1,9}$/.test(String(a.value || "").trim())) { ch.removeAttribute(a.name); return; }
          if (nm === "class" && tag === "SPAN") {
            var cls = String(a.value || "").split(/\s+/).filter(function (c) { return SANI_SPAN_CLASSES[c]; });
            if (cls.length) ch.setAttribute("class", cls.join(" ")); else ch.removeAttribute(a.name);
            return;
          }
          if (nm === "href") {
            var u = safeUrl(a.value);
            if (u == null) ch.removeAttribute(a.name); else if (u !== a.value) ch.setAttribute("href", u);
          }
        });
        if (tag === "SPAN") saniMention(ch);
      });
    })(root);
    return root.innerHTML;
  }

  function mdToHtml(md) {
    return sanitizeHtml(renderMarkdown(md)); // never paste unsanitized HTML into the page
  }

  // A bare variable token in the exported markdown, in any of the 3 Dash5 forms:
  //   @{{customer_name}}   custom variable
  //   @((greetings.date))  platform variable
  //   @||send_payment_link|| tool action
  // Dash5's editor turns a pasted <span data-type="mention" data-id="TOKEN"> back
  // into a real variable CHIP (verified live) — but only for text/HTML pastes, and
  // only for variables the assistant actually defines. Bare tokens pasted as plain
  // text stay as literal "@{{…}}" characters, which is the "plain paste" bug.
  var MENTION_TOKEN_RE = /@(?:\{\{[^{}]+\}\}|\(\([^()]+\)\)|\|\|[^|]+\|\|)/g;

  // Walk the text nodes of an HTML string and wrap every bare mention token in a
  // <span data-type="mention" data-id="…"> so the editor re-hydrates the chip.
  // Tokens already inside a mention span are left alone.
  // opts.varsOnly (the 2-field dashboard): its editor only has VARIABLE chips —
  // a mention span for @((…)) or @||…|| becomes a broken "unknown variable"
  // chip ({{{{((x))}}}}), so only @{{…}} is wrapped and the other two forms stay
  // as plain text exactly as written. An IMPORTED file's API references were
  // already rewritten to @{{…}} by then (rezolvApiRefsMd, in resolveImportPlan).
  function isVariableToken(tok) { return /^@+\{\{/.test(tok); }
  // The chip id Rezolv gives an API reference: the tool name (the part before
  // the first "." for a pre-call field), in the snake_case Rezolv stores tool
  // names in — its own rule: lower case, every run of other characters "_".
  // "" when nothing usable is left (the token then stays as plain text).
  function rezolvApiId(tok) {
    var inner = String(tok || "").replace(/^@+/, "");
    var m = /^\|\|([^|]+)\|\|$/.exec(inner) || /^\(\(([^()]+)\)\)$/.exec(inner);
    if (!m) return "";
    var name = m[1].replace(/\\_/g, "_").trim();
    if (inner.charAt(0) === "(") name = name.split(".")[0];
    name = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
    return name ? "{{" + name + "}}" : "";
  }
  // Rezolv (2-field) only, and only on IMPORTED text (file sections, before they
  // are merged with anything the bot already holds): rewrite each API reference
  // to the @{{name}} form, which the paste then turns into Rezolv's chip like
  // any variable. Its editor has ONE chip kind, {{name}}, for custom variables
  // AND pre-call / on-call APIs (the "@" picker inserts {{send_payment_link}},
  // {{greetings}} — verified live on QA 2026-11-27):
  //   @||send_payment_link||  (on-call)  -> @{{send_payment_link}}
  //   @((greetings.date))     (pre-call) -> @{{greetings}}   (no chip for a field)
  // Also the table-cell form "@\|\|x\|\|". Left as written: code (``` fences,
  // indented code blocks, `inline`), a reference glued to a word before it
  // ("abc@((x))" — not a reference), one with no usable name. @{{…}} untouched.
  var API_REF_MD_RE = /(?<![A-Za-z0-9_])@(?:\|\|([^|\n]+)\|\||\\\|\\\|((?:[^|\n\\]|\\_)+)\\\|\\\||\(\(([^()\n]+)\)\))/g;
  var LIST_ITEM_RE = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
  // info (optional): info.fields gets each converted pre-call FIELD reference
  // ("@((greetings.date)) → {{greetings}}"); info.names maps each chip id to the
  // source references that became it (to spot two API names that collapse
  // into one chip). Both feed the import notes.
  // v5.9.3: Ringg's built-in End Call tool (@||end_call||) has no chip on any
  // other destination (Magic Port never copies Ringg's built-in tools), so on a
  // non-Ringg destination (Rezolv, POC) it is pasted as the plain text
  // "[END CALL]" — never as a {{end_call}} chip. Any case; "_", "-", space or
  // "\_" between the words; the table-cell form "@\|\|end\_call\|\|" too.
  // Code (``` fences, `inline`) is left as written, like every other reference.
  // Already in brackets ("[@||end_call||]", "[@||end_call|| — no query check]",
  // PromptSmith's form; "\[…" from an export) → that "[" is reused, so it reads
  // "[END CALL]" / "[END CALL — no query check]", never "[[END CALL]]".
  var END_CALL_REF_RE = /(\\?\[)?(?<![A-Za-z0-9_])@(?:\|\||\\\|\\\|)[ \t]*end(?:[ \t_-]|\\_)*call[ \t]*(?:\|\||\\\|\\\|)/gi;
  function endCallText(all, open) { return open ? open + "END CALL" : "[END CALL]"; }
  function endCallRefsMd(md) {
    var s = String(md == null ? "" : md);
    if (!/end/i.test(s) || s.indexOf("@") === -1) return s;
    var inFence = fenceTracker();
    return s.split("\n").map(function (line) {
      if (inFence(line) || line.indexOf("@") === -1) return line;
      return line.split(/(`+[^`]*?`+)/).map(function (seg, i) {
        return i % 2 ? seg : seg.replace(END_CALL_REF_RE, endCallText);
      }).join("");
    }).join("\n");
  }
  function rezolvApiRefsMd(md, info) {
    var inFence = fenceTracker();
    // Indented code block (4 spaces / a tab): starts after a blank line (or at
    // the top) outside a list, runs while lines stay indented or blank. Inside a
    // list, indentation is the item's own text, not code.
    var prevBlank = true, inCode = false, inList = false;
    return healDamagedTokens(md).split("\n").map(function (line) {
      if (inFence(line)) { prevBlank = false; inCode = false; return line; }
      if (!line.trim()) { prevBlank = true; return line; }
      var indented = /^(?: {4}|\t)/.test(line);
      if (indented && (inCode || (prevBlank && !inList))) { inCode = true; prevBlank = false; return line; }
      inCode = false;
      if (LIST_ITEM_RE.test(line)) inList = true;
      else if (!/^\s/.test(line) && prevBlank) inList = false;   // a new top-level paragraph ends the list
      prevBlank = false;
      if (line.indexOf("@") === -1) return line;
      // keep `inline code` spans as they are; convert the text between them
      return line.split(/(`+[^`]*?`+)/).map(function (seg, i) {
        if (i % 2) return seg;
        return seg.replace(API_REF_MD_RE, function (all, pipe, escPipe, paren) {
          var id = rezolvApiId(paren != null ? "@((" + paren + "))" : "@||" + (pipe != null ? pipe : escPipe) + "||");
          if (id && info) {
            if (info.fields && paren != null && paren.indexOf(".") !== -1) info.fields.push(all + " → " + id);
            if (info.names) {
              var src = String(paren != null ? paren.split(".")[0] : (pipe != null ? pipe : escPipe)).replace(/\\_/g, "_").trim();
              var list = info.names[id] || (info.names[id] = []);
              if (list.indexOf(src) === -1) list.push(src);
            }
          }
          return id ? "@" + id : all;
        });
      }).join("");
    }).join("\n");
  }
  function hydrateMentions(html, opts) {
    var varsOnly = !!(opts && opts.varsOnly);
    var doc, root;
    try { root = parseBody(html); doc = root.ownerDocument; }
    catch (e) { return String(html || ""); }
    if (!root) return String(html || "");
    var walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var nodes = [], n;
    while ((n = walker.nextNode())) nodes.push(n);
    nodes.forEach(function (tn) {
      var text = tn.nodeValue;
      if (!text || text.indexOf("@") === -1) return;
      MENTION_TOKEN_RE.lastIndex = 0;
      if (!MENTION_TOKEN_RE.test(text)) return;
      // Don't double-wrap tokens already inside a mention chip.
      var p = tn.parentNode;
      if (p && p.closest && p.closest('[data-type="mention"], .mention, .node-mention')) return;
      // Text inside code is code: a token there stays literal text, never a chip.
      if (p && p.closest && p.closest("code, pre")) return;
      MENTION_TOKEN_RE.lastIndex = 0;
      var frag = doc.createDocumentFragment(), last = 0, m;
      while ((m = MENTION_TOKEN_RE.exec(text))) {
        var tok = m[0];                       // "@{{callee_name}}"
        if (varsOnly && !isVariableToken(tok)) continue; // stays in the text run as written (emitted with the next slice)
        if (m.index > last) frag.appendChild(doc.createTextNode(text.slice(last, m.index)));
        var id = tok.replace(/^@+/, "");      // "{{callee_name}}"
        var span = doc.createElement("span");
        span.setAttribute("data-type", "mention");
        span.setAttribute("data-id", id);
        span.textContent = tok;
        frag.appendChild(span);
        last = m.index + tok.length;
      }
      if (last < text.length) frag.appendChild(doc.createTextNode(text.slice(last)));
      tn.parentNode.replaceChild(frag, tn);
    });
    return root.innerHTML;
  }

  // Import target HTML: markdown -> HTML (tables/headings/lists/bold) with bare
  // variable tokens re-wrapped as mention spans, then sanitized. Pasting THIS as
  // text/html makes Dash5 render the formatting AND rebuild the variable chips —
  // matching the source, instead of plain-pasting literal markdown.
  // Raw HTML inside the markdown: only FORMATTING tags (the ones the editors
  // have) are kept as tags, and only when they are well-formed: allowed
  // attributes only, and a paired tag only when its closing tag follows in the
  // same block. Everything else that merely LOOKS like a tag — "<select one
  // option>", "<link>", "</div>", "<a lot>", a lone "<b>" — is prompt text and is
  // kept as literal text (never swallowed as an element, never truncating what
  // follows). HTML comments are dropped (exporter placeholders).
  var KNOWN_TAG = /^<(\/?)(b|i|em|strong|u|s|del|strike|code|pre|br|p|ul|ol|li|h[1-6]|blockquote|table|thead|tbody|tr|th|td|hr|a|span)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/i;
  var KNOWN_COMMENT = /^<!--[\s\S]*?-->/;
  var TAG_ATTRS = { a: ["href"], td: ["colspan", "rowspan"], th: ["colspan", "rowspan"], code: ["class"], pre: ["class"], ol: ["start"],
    span: ["data-type", "data-id", "data-label", "data-display-label", "data-mention-suggestion-char", "class"] };
  var VOID_TAGS = { br: 1, hr: 1 };
  var INLINE_TAGS = { b: 1, i: 1, em: 1, strong: 1, u: 1, s: 1, del: 1, strike: 1, code: 1, a: 1, span: 1 };
  var TAG_MARK_A = "\uFDD0", TAG_MARK_B = "\uFDD1";
  var _tagStash = [];
  // Is this raw tag one we keep? Returns {name, close} or null.
  function formattingTag(raw) {
    var m = raw.match(KNOWN_TAG);
    if (!m || m[0].length !== raw.length) return null;
    var name = m[2].toLowerCase(), close = !!m[1], attrs = m[3] || "";
    if (close && (attrs.trim() || m[4])) return null;
    var allow = TAG_ATTRS[name] || [], seen = {}, ok = true, ar = /([^\s"'>\/=]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g, am;
    while ((am = ar.exec(attrs))) {
      var an = am[1].toLowerCase(), av = (am[2] || "").replace(/^["']|["']$/g, "");
      if (allow.indexOf(an) === -1 || seen[an]) { ok = false; break; }
      seen[an] = av;
    }
    if (!ok) return null;
    if (name === "span" && !close && seen["data-type"] !== "mention") return null;
    return { name: name, close: close };
  }
  // Each raw tag is stashed behind a marker while marked renders; the markers
  // are resolved once the whole document is known (so pairing can be checked).
  function stashTag(raw) {
    var t = formattingTag(raw);
    if (!t) return esc(raw);
    _tagStash.push({ raw: raw, name: t.name, close: t.close });
    return TAG_MARK_A + (_tagStash.length - 1) + TAG_MARK_B;
  }
  var BLOCK_EDGE = /<\/?(p|li|h[1-6]|td|th|blockquote|pre|ul|ol|table|tr|div|hr)\b/i;
  function resolveTagMarks(html) {
    var re = new RegExp(TAG_MARK_A + "(\\d+)" + TAG_MARK_B, "g"), m, toks = [];
    while ((m = re.exec(html))) toks.push({ i: +m[1], at: m.index, end: m.index + m[0].length });
    if (!toks.length) return html;
    var keep = {}, stack = [];
    toks.forEach(function (tk) {
      var t = _tagStash[tk.i]; if (!t) return;
      if (VOID_TAGS[t.name]) { keep[tk.i] = true; return; }
      if (!t.close) { stack.push(tk); return; }
      for (var j = stack.length - 1; j >= 0; j--) {
        var o = stack[j], ot = _tagStash[o.i];
        if (ot.name !== t.name) continue;
        // An inline tag must open and close inside the same block.
        if (INLINE_TAGS[t.name] && BLOCK_EDGE.test(html.slice(o.end, tk.at).replace(re, ""))) break;
        keep[o.i] = keep[tk.i] = true;
        stack.splice(j, 1);
        break;
      }
    });
    return html.replace(re, function (all, i) {
      var t = _tagStash[+i];
      return !t ? "" : keep[+i] ? t.raw : esc(t.raw);
    });
  }
  var _safeRenderer = null;
  function htmlSafeRenderer() {
    if (_safeRenderer || !window.marked || !window.marked.Renderer) return _safeRenderer;
    var r = new window.marked.Renderer();
    r.html = function (html, block) {
      var src = typeof html === "object" && html ? (html.text || html.raw || "") : String(html || "");
      if (typeof html === "object" && html) block = !!html.block;
      if (block) {
        // An HTML block whose "tags" are all text (e.g. a line starting with
        // "<select one option>") is ordinary markdown: render it as such, with
        // every "<" taken literally.
        var noComments = src.replace(/<!--[\s\S]*?(-->|$)/g, "");
        var anyTag = false, tr = /<\/?[A-Za-z][^>]*>/g, tm;
        while ((tm = tr.exec(noComments))) { if (formattingTag(tm[0])) { anyTag = true; break; } }
        if (!anyTag) {
          if (!noComments.trim()) return "";
          return renderMarkdownRaw(noComments.replace(/</g, "\\<"));
        }
      }
      var out = "", rest = src;
      while (rest.length) {
        var lt = rest.indexOf("<");
        if (lt === -1) { out += esc(rest); break; }
        out += esc(rest.slice(0, lt));
        rest = rest.slice(lt);
        var c = rest.match(KNOWN_COMMENT);
        if (c) { out += c[0]; rest = rest.slice(c[0].length); continue; }
        var m = rest.match(/^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/);
        if (m) { out += stashTag(m[0]); rest = rest.slice(m[0].length); }
        else { out += "&lt;"; rest = rest.slice(1); }
      }
      return out;
    };
    _safeRenderer = r;
    return r;
  }

  // A private marked instance: GFM + "a typed line break stays a line break",
  // with three literal-text rules so text typed in the page survives an
  // export → import round trip exactly:
  //   - "~x~" (single tildes) is text; only "~~x~~" is strikethrough;
  //   - "&nbsp;", "&amp;" typed as text stay those characters (entities are
  //     not decoded in markdown text);
  //   - "1) Greet" at the start of a line is a sentence, not a numbered list
  //     (the editors' own lists export as "1." — see escapeParenLists).
  var _mdInst = null;
  function markedInstance() {
    if (_mdInst) return _mdInst;
    if (!window.marked) return null;
    if (typeof window.marked.Marked !== "function") return null;
    var inst = new window.marked.Marked({ gfm: true, breaks: true, renderer: htmlSafeRenderer() }); // breaks:true — a line break typed in a .md file stays a line break (prompt authors expect that; strict markdown would join the lines)
    var protoTok = window.marked.Tokenizer && window.marked.Tokenizer.prototype;
    inst.use({ tokenizer: {
      // Long blocks are lexed in line-aligned pieces (see mdInlineChunks): marked
      // re-copies the whole inline text once per backslash escape, so one huge
      // paragraph of "1\) step" / "\*" lines took seconds (quadratic).
      paragraph: function (src) {
        var cap = this.rules.block.paragraph.exec(src);
        if (!cap) return undefined;
        var text = cap[1].charAt(cap[1].length - 1) === "\n" ? cap[1].slice(0, -1) : cap[1];
        return { type: "paragraph", raw: cap[0], text: text, tokens: mdInlineChunks(this.lexer, text) };
      },
      text: function (src) {
        var cap = this.rules.block.text.exec(src);
        if (!cap) return undefined;
        return { type: "text", raw: cap[0], text: cap[0], tokens: mdInlineChunks(this.lexer, cap[0]) };
      },
      // A link is looked for in a bounded window: marked's link pattern scans to
      // the next space at every "[", so 100 KB of "[a](" took seconds. A link
      // whose markdown is longer than the window stays text.
      link: function (src) {
        if (src.length <= MD_LINK_MAX || !protoTok || !protoTok.link) return false;
        return protoTok.link.call(this, src.slice(0, MD_LINK_MAX)) || undefined;
      },
      // Only "~~x~~" is strikethrough (single "~" is text). The struck text may
      // itself start/end with a literal "~" ("~~~approx~~~" = struck "~approx~").
      del: function (src) {
        var m = /^~~(?!\s)([\s\S]*?\S)~~(?!~)/.exec(src);
        if (!m) return undefined;
        return { type: "del", raw: m[0], text: m[1], tokens: this.lexer.inlineTokens(m[1]) };
      },
      inlineText: function (src) {
        var t = this.rules.inline.text.exec(src);
        if (!t) return undefined;
        var raw = t[0];
        return { type: "text", raw: raw, text: this.lexer.state.inRawBlock ? raw : raw.replace(/[&<>"']/g, function (c) {
          return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
        }) };
      }
    } });
    _mdInst = inst;
    return inst;
  }
  // Inline tokens of a long block, lexed in pieces of whole lines (each piece
  // after the first starts with its line break, which still renders as <br>).
  // A piece only ends where nothing can span the break: an even number of
  // backticks so far, and a line not ending in a hard-break marker ("\\" or two
  // spaces). Short blocks (every normal prompt) are lexed whole, as before.
  var MD_CHUNK = 4096, MD_LINK_MAX = 2048;
  function mdInlineChunks(lexer, text) {
    if (text.length <= MD_CHUNK * 2) return lexer.inline(text);
    var tokens = [], lines = text.split("\n"), buf = "", ticks = 0, first = true;
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      buf += (i ? "\n" : "") + ln;
      ticks += (ln.match(/`/g) || []).length;
      if (i < lines.length - 1 && buf.length >= MD_CHUNK && ticks % 2 === 0 && !/(\\| {2,})$/.test(ln) && lines[i + 1].trim()) {
        lexer.inline(buf, tokens);   // queued: marked fills `tokens` piece by piece, in order
        buf = ""; first = false;
      }
    }
    if (buf || first) lexer.inline(buf, tokens);
    return tokens;
  }
  // "1) text" / "- 2) text" at a line start → "1\) text" (literal), outside fences.
  function escapeParenLists(md) {
    var inFence = fenceTracker();
    return String(md == null ? "" : md).split("\n").map(function (line) {
      if (inFence(line)) return line;
      return line.replace(/^(\s*(?:(?:[-*+]|\d{1,9}\.)[ \t]+|>[ \t]?)*)(\d{1,9})\)(?=[ \t]|$)/, "$1$2\\)");
    }).join("\n");
  }
  function renderMarkdownRaw(md) {
    var inst = markedInstance();
    if (inst) return inst.parse(String(md == null ? "" : md));
    if (window.marked && window.marked.parse) return window.marked.parse(String(md == null ? "" : md), { gfm: true, breaks: true, renderer: htmlSafeRenderer() });
    return null;
  }
  function renderMarkdown(md) {
    // Control characters (other than tab / line breaks) never reach an editor.
    md = escapeParenLists(String(md == null ? "" : md).replace(/[\uFDD0\uFDD1\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, ""));
    var html = null;
    _tagStash = [];
    try { html = renderMarkdownRaw(md); } catch (e) { html = null; }
    if (html == null) {
      html = "<p>" + esc(md).replace(/\n{2,}/g, "</p><p>").replace(/\n/g, "<br>") + "</p>";
    }
    html = resolveTagMarks(String(html));
    _tagStash = [];
    return html;
  }

  // In a markdown TABLE row, the @||tool|| variable's pipes would be read as
  // cell borders. Escape them (\|) on table-looking lines before parsing.
  function protectPipeTokens(md) {
    var inFence = fenceTracker();
    return String(md || "").split("\n").map(function (line) {
      if (inFence(line) || !/^\s*\|/.test(line)) return line;
      return line.replace(/@\|\|([^|\n]+?)\|\|/g, "@\\|\\|$1\\|\\|");
    }).join("\n");
  }

  // Older exports of a damaged 2-field chip carry extra {{ }} wraps:
  // "@{{{{||send_payment_link||}}}}", "@{{{{((greetings.date))}}}}",
  // "@{{{{callee_name}}}}" (sometimes with "\_" escapes inside). Heal them to
  // "@||send_payment_link||", "@((greetings.date))", "@{{callee_name}}" before
  // importing, so a damaged token never travels on as literal text.
  var DAMAGED_TOKEN_RE = /@((?:\{\{){2,})(\(\([^()\n]+\)\)|\|\|[^|\n]+\|\||[A-Za-z0-9_.\\-]+)((?:\}\}){2,})/g;
  function healDamagedTokens(md) {
    return String(md == null ? "" : md).replace(DAMAGED_TOKEN_RE, function (all, open, inner, close) {
      if (open.length !== close.length) return all;
      inner = inner.replace(/([A-Za-z0-9])\\_(?=[A-Za-z0-9])/g, "$1_");
      return /^(\(\(|\|\|)/.test(inner) ? "@" + inner : "@{{" + inner + "}}";
    });
  }

  // How many @((…)) / @||…|| references the text actually pasted still holds —
  // on the 2-field dashboard these stay plain text (see hydrateMentions
  // varsOnly). The imported sections' ones were already made @{{…}}
  // (rezolvApiRefsMd); what is left is in sections the bot kept, inside code,
  // or has no usable name.
  function countNonVariableRefs(md) {
    var re = new RegExp(MENTION_TOKEN_RE.source, "g"), m, n = 0, s = healDamagedTokens(md || "");
    while ((m = re.exec(s))) if (!isVariableToken(m[0])) n++;
    return n;
  }
  function plainRefsNote(n) {
    if (n && !d2NewUi()) return n + " reference" + (n === 1 ? "" : "s") + " kept as plain text (@((…)) / @||…||): the 2-field dashboard has chips for variables only.";
    return n ? n + " reference" + (n === 1 ? "" : "s") + " kept as plain text (@((…)) / @||…||): in sections the bot kept, inside code, or with no usable name." : "";
  }
  // Pre-call references to a FIELD (@((greetings.date))) land as the tool's chip
  // ({{greetings}}): this dashboard has no chip for a field. found: what
  // rezolvApiRefsMd converted; listed once each.
  function apiFieldRefsNote(found) {
    var seen = {}, out = [];
    (found || []).forEach(function (f) { if (!seen[f]) { seen[f] = 1; out.push(f); } });
    return out.length ? "Pre-call API field" + (out.length === 1 ? "" : "s") + " placed as the API's chip (this dashboard has no chip for a field): " + out.join(", ") + "." : "";
  }
  // Two different API names in the file that became the SAME chip (Rezolv's
  // snake_case rule: "Send Link" and "send_link" are both {{send_link}}).
  // nameMaps: rezolvApiRefsMd info.names of each file used.
  function apiNameClashNote(nameMaps) {
    var all = {}, out = [];
    (nameMaps || []).forEach(function (mp) {
      Object.keys(mp || {}).forEach(function (id) {
        var l = all[id] || (all[id] = []);
        mp[id].forEach(function (n) { if (l.indexOf(n) === -1) l.push(n); });
      });
    });
    Object.keys(all).forEach(function (id) { if (all[id].length > 1) out.push(all[id].map(function (n) { return "“" + n + "”"; }).join(" and ") + " → " + id); });
    return out.length ? "Different API names became the same chip (this dashboard stores names in snake_case) — check they are the same API: " + out.join("; ") + "." : "";
  }

  function mdToHydratedHtml(md) {
    md = protectPipeTokens(healDamagedTokens(md));
    var html = renderMarkdown(md);
    // marked ends every code block with a newline the editor would keep as a
    // real blank line at the bottom of the block — drop it.
    html = String(html).replace(/\n<\/code><\/pre>/g, "</code></pre>");
    html = hydrateMentions(html, { varsOnly: isTwoField() });
    html = sanitizeHtml(html); // keeps mention spans + formatting, strips anything unsafe
    html = collapseStructuralWhitespace(html);
    if (isTwoField()) html = breaksToParagraphs(html);
    return html;
  }

  // The Dash2 editor has no hard line break: a pasted <br> collapses into a
  // space and "line one<br>line two" runs together. Split at each <br> into
  // separate paragraphs instead, so every line stays on its own line.
  var BR_BLOCKS = "p,li,td,th,h1,h2,h3,h4,h5,h6,blockquote";
  function breaksToParagraphs(html) {
    // The new layout's editor has no code blocks either: a pasted <pre> becomes
    // ONE paragraph with its lines run together. Give each line its own <p>.
    if (/<pre\b/i.test(String(html || "")) && d2NewUi()) html = preToParagraphs(html);
    if (!/<br\b/i.test(String(html || ""))) return String(html || "");
    var doc, root;
    try { root = parseBody(html); doc = root.ownerDocument; }
    catch (e) { return String(html || ""); }
    if (!root) return String(html || "");
    // Every <br> once, in document order: a split moves the later ones into the
    // new paragraph (the same nodes), so the list stays valid — no rescans.
    var brs = [].slice.call(root.querySelectorAll("br"));
    for (var bi = 0; bi < brs.length; bi++) {
      var br = brs[bi];
      if (!root.contains(br)) continue;   // went with a paragraph dropped as empty
      var blk = br.parentNode && br.parentNode.closest ? br.parentNode.closest(BR_BLOCKS) : null;
      if (!blk || !root.contains(blk) || /^H[1-6]$/.test(blk.tagName)) { br.replaceWith(doc.createTextNode(" ")); continue; }
      if (blk.tagName !== "P") {
        // List item / cell / quote holding inline content directly: wrap the
        // inline run around the <br> in a <p> first, then split that.
        var start = br, end = br;
        while (start.previousSibling && !isBlockNode(start.previousSibling)) start = start.previousSibling;
        while (end.nextSibling && !isBlockNode(end.nextSibling)) end = end.nextSibling;
        if (br.parentNode !== blk) { br.replaceWith(doc.createTextNode(" ")); continue; }
        var wrap = doc.createElement("p");
        blk.insertBefore(wrap, start);
        var n = start;
        while (n) { var nx = n === end ? null : n.nextSibling; wrap.appendChild(n); n = nx; }
        blk = wrap;
      }
      var range = doc.createRange();
      range.setStartAfter(br);
      range.setEndAfter(blk.lastChild);
      var rest = range.extractContents();
      br.remove();
      var p2 = doc.createElement("p");
      p2.appendChild(rest);
      blk.parentNode.insertBefore(p2, blk.nextSibling);
      [blk, p2].forEach(function (pp) {
        // trim edge whitespace left by "  \n" indentation; drop a paragraph left empty
        if (pp.firstChild && pp.firstChild.nodeType === 3) pp.firstChild.nodeValue = pp.firstChild.nodeValue.replace(/^\s+/, "");
        if (pp.lastChild && pp.lastChild.nodeType === 3) pp.lastChild.nodeValue = pp.lastChild.nodeValue.replace(/\s+$/, "");
        if (!(pp.textContent || "").trim() && !pp.querySelector("[data-type='mention'],.mention,img")) pp.remove();
      });
    }
    return root.innerHTML;
  }

  function preToParagraphs(html) {
    var root;
    try { root = parseBody(html); } catch (e) { return String(html || ""); }
    if (!root) return String(html || "");
    var doc = root.ownerDocument;
    [].slice.call(root.querySelectorAll("pre")).forEach(function (pre) {
      var frag = doc.createDocumentFragment();
      String(pre.textContent || "").replace(/\r\n?/g, "\n").split("\n").forEach(function (line) {
        if (!line.trim()) return;                 // an empty <p> would be a stray blank line
        var p = doc.createElement("p");
        p.textContent = line;
        frag.appendChild(p);
      });
      pre.parentNode.replaceChild(frag, pre);
    });
    return root.innerHTML;
  }

  // marked pretty-prints with newlines between block tags ("</p>\n<p>",
  // "<ol>\n<li>"). When ProseMirror ingests that HTML, each of those inter-block
  // whitespace text nodes becomes an empty spacer paragraph — blank lines between
  // every block. Strip whitespace-only text nodes that sit *between* block
  // elements, while leaving meaningful spaces inside paragraphs/headings/cells
  // (e.g. the space in "</strong> <span>chip</span>") untouched.
  var WS_BLOCK_PARENTS = { DIV:1, OL:1, UL:1, TABLE:1, THEAD:1, TBODY:1, TFOOT:1,
    TR:1, LI:1, BLOCKQUOTE:1, COLGROUP:1 };
  var BLOCK_TAGS = { P:1, DIV:1, UL:1, OL:1, LI:1, TABLE:1, THEAD:1, TBODY:1, TFOOT:1, TR:1, TD:1, TH:1,
    BLOCKQUOTE:1, PRE:1, HR:1, H1:1, H2:1, H3:1, H4:1, H5:1, H6:1, COLGROUP:1, COL:1 };
  function isBlockNode(n) { return n.nodeType === 1 && !!BLOCK_TAGS[n.tagName]; }
  function collapseStructuralWhitespace(html) {
    var root;
    try { root = parseBody(html); }
    catch (e) { return String(html || ""); }
    if (!root) return String(html || "");
    (function walk(node) {
      Array.prototype.slice.call(node.childNodes).forEach(function (ch) {
        if (ch.nodeType === 1) walk(ch);
      });
      if (node === root || WS_BLOCK_PARENTS[node.tagName]) {
        // Drop whitespace-only text only where it sits next to a BLOCK (or at an
        // edge). Between two inline pieces — "<strong>Pay now</strong> <em>today</em>"
        // inside a list item — the space is real text and must stay.
        Array.prototype.slice.call(node.childNodes).forEach(function (ch) {
          if (ch.nodeType !== 3 || /\S/.test(ch.nodeValue)) return;
          var prev = ch.previousSibling, next = ch.nextSibling;
          if (!prev || !next || isBlockNode(prev) || isBlockNode(next)) node.removeChild(ch);
        });
      }
    })(root);
    return root.innerHTML;
  }

  function htmlToText(html) {
    return String(html || "")
      .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .trim();
  }

  // A pasted result is "dirty" if the editor ended up with an empty spacer
  // paragraph / heading — the blank-line artifact. Our source HTML never contains
  // empty blocks (collapseStructuralWhitespace guarantees it) and a clean Dash5
  // doc for this content has none either, so ANY such block is a paste glitch.
  function spacerBlocks(editorEl) {
    // Empty paragraphs/headings/list items OUTSIDE table cells. An empty cell
    // legitimately holds an empty paragraph — treating it as a glitch made the
    // importer re-paste into the table and add a column.
    return [].slice.call(editorEl.querySelectorAll("p,h1,h2,h3,h4,h5,h6,li")).filter(function (b) {
      if (b.closest("td,th")) return false;
      if (b.querySelector("img,[data-type='mention'],.mention,.node-mention,hr")) return false;
      return !(b.textContent || "").replace(/\u00a0/g, " ").trim() && !b.querySelector("p,li");
    });
  }
  function hasSpacerArtifacts(editorEl) { return spacerBlocks(editorEl).length > 0; }

  // Replace a rich editor's content with HTML via a synthetic paste, then VERIFY
  // the result and RE-PASTE if it came out with stray blank lines. Pasting into
  // ProseMirror is occasionally glitchy under load (a just-expanded editor, rapid
  // multi-bucket writes), leaving empty spacer paragraphs — intermittently. Since
  // a re-paste does a fresh select-all + replace, retrying until the editor is
  // clean makes the import deterministic: perfect every time, not "sometimes".
  // Why the last pasteHtmlIntoEditor returned false (for the results list).
  var _pasteWhy = "";
  // popts.failFast (Replace on a big field): one paste the editor ignored
  // outright is final — re-pasting megabytes only freezes the page longer.
  function pasteHtmlIntoEditor(editorEl, html, popts) {
    _pasteWhy = "";
    return new Promise(function (resolve) {
      var expected = htmlToText(html).replace(/\s+/g, " ").trim();
      // Clearing a field: pasting "" (or an empty <p>) is a no-op in TipTap, so
      // clear the way a person would — Mod-A then Backspace — which ProseMirror
      // turns into one clean empty paragraph (verified live on Dash2).
      var clearing = expected === "";
      function curText() { return (editorEl.innerText || editorEl.textContent || "").replace(/\s+/g, " ").trim(); }
      // A paste only "registered" when the editor now reads what we sent — not
      // merely when its text changed (a half-applied paste, or one the editor
      // mangled, changes the text too; a read-only editor leaves the old text).
      var before = curText();
      // Variable chips read "{{x}}" on the page but "@{{x}}" / "@((x))" in the
      // sent HTML: compare without the chip punctuation, or an identical
      // re-import (nothing changes) is wrongly reported as "didn't take".
      function squash(t) { return String(t || "").replace(/[\s{}()|@\u200b\ufeff]+/g, ""); }
      // Second look: chips left out (their label may differ by design) and the
      // * _ ~ ` the editor's paste rules turn into formatting.
      function bare(t) { return String(t || "").replace(/[\s{}()|@\u200b\ufeff*_~`\\]+/g, ""); }
      var sentText = expected, sentBare = "";
      try { var sentRoot = parseBody(html); sentText = sentRoot.textContent; sentBare = bare(visibleText(sentRoot)); } catch (e) {}
      // Nearly the same: one local difference (the editor's typography rules,
      // say) leaves the shared start + end covering ≥ 97% of the text.
      function nearSame(a, b) {
        var L = Math.max(a.length, b.length), S = Math.min(a.length, b.length);
        if (!L || S / L < 0.97) return false;
        var p = 0, q = 0;
        while (p < S && a.charCodeAt(p) === b.charCodeAt(p)) p++;
        while (q < S - p && a.charCodeAt(a.length - 1 - q) === b.charCodeAt(b.length - 1 - q)) q++;
        return (p + q) / L >= 0.97;
      }
      // Letters and digits only (any script): punctuation / symbols the editor
      // rewrites (quotes, dashes, chip marks) don't count.
      function alnum(t) {
        try { return String(t || "").replace(/[^\p{L}\p{M}\p{N}]+/gu, ""); }
        catch (e) { return String(t || "").replace(/[^A-Za-z0-9]+/g, ""); }
      }
      // Bigram (Dice) similarity, 0..1 -- linear time, so a huge prompt is fine.
      function similarity(x, y) {
        if (x === y) return 1;
        if (x.length < 2 || y.length < 2) return 0;
        var L = Math.max(x.length, y.length), S = Math.min(x.length, y.length);
        if (S / L < 0.95) return S / L;
        var m = new Map(), hit = 0, i, g;
        for (i = 0; i < x.length - 1; i++) { g = x.substr(i, 2); m.set(g, (m.get(g) || 0) + 1); }
        for (i = 0; i < y.length - 1; i++) { g = y.substr(i, 2); var c = m.get(g) || 0; if (c > 0) { m.set(g, c - 1); hit++; } }
        return (2 * hit) / (x.length + y.length - 2);
      }
      var beforeSq = squash(before);
      var beforeBare = "";
      try { beforeBare = bare(visibleText(editorEl)); } catch (e) {}
      var CHIP_SEL = '[data-type="mention"], .node-mention, .mention';
      // The text with every variable as a marked key, in place: a chip (the
      // sent span's data-id "{{customer_name}}", or the page chip's text —
      // "Customer Name" on Ringg, "{{customer_name}}" elsewhere) and the same
      // variable left as plain text ("@{{customer_name}}" — the editor keeps a
      // variable the bot doesn't define as text) all become one key.
      // Then squashed like the rest, so literal * _ ~ ` \ still count.
      var TOKEN_TEXT_RE = /@*(?:\{\{\s*([^{}]+?)\s*\}\}|\(\(\s*([^()]+?)\s*\)\)|\|\|\s*([^|]+?)\s*\|\|)/g;
      function varKey(t) { return "\u0001" + String(t || "").toLowerCase().replace(/[^a-z0-9]/g, "") + "\u0002"; }
      function withVars(node, sent) {
        var c = node.cloneNode(true);
        [].forEach.call(c.querySelectorAll(CHIP_SEL), function (m) {
          if (!m.parentNode || (m.parentElement && m.parentElement.closest(CHIP_SEL))) return;
          var k = sent ? (m.getAttribute("data-id") || m.textContent) : m.textContent;
          m.parentNode.replaceChild(c.ownerDocument.createTextNode(varKey(k)), m);
        });
        var t = (c.textContent || "").replace(TOKEN_TEXT_RE, function (all, a, b, d) { return varKey(a || b || d); });
        return squash(t);
      }
      // Formatting the editors keep: headings, lists, tables, bold/italic.
      var SHAPE = ["h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "table", "tr", "td,th", "strong,b", "em,i"];
      function shape(node) {
        try { return SHAPE.map(function (q) { return node.querySelectorAll(q).length; }).join(","); }
        catch (e) { return "?"; }
      }
      var sentVars = "", sentShape = "!";
      try { var sentDoc = parseBody(html); sentVars = withVars(sentDoc, true); sentShape = shape(sentDoc); } catch (e) {}
      // The editor already holds exactly what was sent: the same text, the
      // same variables in the same places (chip or text), the same formatting.
      function sameAsSent() {
        if (!sentVars) return false;
        var got = "";
        try { got = withVars(editorEl, false); } catch (e) { return false; }
        return got === sentVars && shape(editorEl) === sentShape;
      }
      function accepted() {
        var now = curText();
        if (expected === "") return now === "";
        if (!now) return false;
        var a = squash(now), b = squash(sentText);
        if (a === b) return true;
        // Never a take: the editor unchanged, or the old text with the new one
        // added to it (the select-all didn't hold).
        // ...unless the field already held exactly this: chips now show a label
        // ("Customer Name", not "{{customer_name}}"), so an identical re-import
        // only matches once chips are set aside (same text, same chip count).
        if (beforeSq && a === beforeSq) return sameAsSent();
        if (beforeSq && a.length > b.length && b.indexOf(beforeSq) === -1 &&
            a.indexOf(b) !== -1 && a.indexOf(beforeSq) !== -1) return false;
        var got = "";
        try { got = bare(visibleText(editorEl)); } catch (e) {}
        // The same check with chips set aside (chip labels never match the sent
        // tokens on Ringg): old text still there beside the new one.
        if (beforeBare && sentBare && got.length > sentBare.length && sentBare.indexOf(beforeBare) === -1 &&
            got.indexOf(sentBare) !== -1 && got.indexOf(beforeBare) !== -1) return false;
        if (sentBare && got === sentBare) return true;
        var an = alnum(now), bn = alnum(sentText);
        if (an && an === bn) return true;
        return nearSame(a, b) || (!!sentBare && nearSame(got, sentBare)) || similarity(a, b) >= 0.95;
      }
      function selectAllAndPaste() {
        try {
          editorEl.scrollIntoView({ block: "center" });
          editorEl.focus();
          // ProseMirror maps Mod-A to select-all so the paste REPLACES the doc.
          ["Meta", "Control"].forEach(function (mod) {
            try {
              editorEl.dispatchEvent(new KeyboardEvent("keydown", {
                key: "a", code: "KeyA", keyCode: 65, which: 65,
                bubbles: true, cancelable: true,
                metaKey: mod === "Meta", ctrlKey: mod === "Control"
              }));
            } catch (e) {}
          });
          var sel = window.getSelection();
          var range = document.createRange();
          range.selectNodeContents(editorEl);
          sel.removeAllRanges();
          sel.addRange(range);
        } catch (e) {}
        if (clearing) {
          try {
            editorEl.dispatchEvent(new KeyboardEvent("keydown", {
              key: "Backspace", code: "Backspace", keyCode: 8, which: 8, bubbles: true, cancelable: true
            }));
            // A lone heading/list block can survive — turn it back into a paragraph.
            var first = editorEl.firstElementChild;
            if (curText() === "" && first && !/^P$/i.test(first.tagName)) {
              ["Meta", "Control"].forEach(function (mod) {
                editorEl.dispatchEvent(new KeyboardEvent("keydown", {
                  key: "0", code: "Digit0", keyCode: 48, which: 48, altKey: true,
                  metaKey: mod === "Meta", ctrlKey: mod === "Control", bubbles: true, cancelable: true
                }));
              });
            }
            if (curText() !== "" && attempt >= 2) document.execCommand("delete");
          } catch (e) {}
          return;
        }
        // text/html ONLY: adding text/plain makes the markdown paste-handler win
        // and drops headings/bold (verified live). HTML-only renders formatting
        // AND rebuilds variable chips.
        try {
          var dt = new DataTransfer();
          dt.setData("text/html", html);
          var ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
          try { Object.defineProperty(ev, "clipboardData", { value: dt }); } catch (e) {}
          editorEl.dispatchEvent(ev);
        } catch (e) {}
      }
      var MAX = 4, attempt = 0;
      function go() {
        attempt++;
        selectAllAndPaste();
        setTimeout(function () {
          var registered = accepted();
          // An emptied editor legitimately holds one empty paragraph.
          var clean = registered && (expected === "" || !hasSpacerArtifacts(editorEl));
          if (clean) { resolve(true); return; }
          if (!registered && popts && popts.failFast && curText() === before) {
            _pasteWhy = "the field didn't accept the text (paste not registered)";
            resolve(false); return;
          }
          if (attempt >= MAX) {
            // Last resort: if it registered but still shows a stray blank line,
            // scrub the empty blocks directly (best-effort; better than shipping
            // a blank line). Then accept.
            try {
              if (registered && expected !== "" && hasSpacerArtifacts(editorEl)) {
                spacerBlocks(editorEl).forEach(function (b) { try { b.remove(); } catch (e) {} });
                editorEl.dispatchEvent(new Event("input", { bubbles: true }));
              }
            } catch (e) {}
            if (!registered) {
              _pasteWhy = curText() === before
                ? "the field didn't accept the text (paste not registered)"
                : "the text on the page doesn't match the file after pasting";
            }
            resolve(registered);
            return;
          }
          go(); // re-paste: fresh select-all replaces the glitched content
        }, 220);
      }
      go();
    });
  }

  // ========================================================================
  //  SMART IMPORT — one pipeline for both sites and both ZIP shapes
  // ========================================================================
  // 1) Read whatever was dropped into a neutral "source": { parts: {key: text},
  //    kind, unmatched, mainWhole } where key is a Dash5 bucket key or
  //    "main-prompt" (a 2-bucket Main Prompt file).
  // 2) resolveImportPlan(src, curMap) maps that source onto THIS site's fields:
  //      Dash5  ← 5-bucket: file → bucket
  //      Dash5  ← 2-bucket: First Message → First Message; Main Prompt split by
  //                         its # headings into the 4 buckets
  //      Dash2 ← 5-bucket: First Message → First Message; 4 buckets collated
  //                         under # headings → Main Prompt
  //      Dash2 ← 2-bucket: both files as-is
  var DASH2_TARGETS = [
    { key: "first-message", title: "First Message", filename: "First message.md" },
    { key: "main-prompt", title: "Main Prompt", filename: "Main Prompt.md" }
  ];
  function siteTargets() {
    if (isPoc()) return DASH2_TARGETS.map(function (t) { return { key: t.key, title: t.key === "first-message" ? tFM() : tMP(), filename: t.filename }; });
    return isTwoField() ? DASH2_TARGETS : window.PPExtract.SECTIONS;
  }
  function targetByKey(key) {
    return siteTargets().filter(function (t) { return t.key === key; })[0] || null;
  }

  function isMainPromptName(fileName) {
    var base = fileStem(fileName);
    var n = normName(base.replace(/^\s*\d+\s*[-_.)\]]*\s*/, ""));
    return n === "mainprompt" || n === "systemprompt";
  }

  function isJunkEntry(name) {
    var n = String(name || "").replace(/\\/g, "/");
    var base = n.split("/").pop();
    return /(^|\/)__MACOSX\//.test(n) || /^\./.test(base) || base === "" || /\/$/.test(n);
  }

  function newSource() { return { parts: {}, kind: "", unmatched: [], mainWhole: false }; }
  function addPart(src, key, text) {
    if (Object.prototype.hasOwnProperty.call(src.parts, key)) return false; // first wins
    src.parts[key] = String(text == null ? "" : text);
    return true;
  }
  function sourceKind(src) {
    var hasMain = Object.prototype.hasOwnProperty.call(src.parts, "main-prompt");
    var nB = MAIN_SPLIT_KEYS.filter(function (k) { return Object.prototype.hasOwnProperty.call(src.parts, k); }).length;
    if (hasMain) return "two";
    if (nB === 4) return "five";
    if (nB > 0) return "partial";
    if (Object.prototype.hasOwnProperty.call(src.parts, "first-message")) return "fm-only";
    return "none";
  }

  // ZIP → source. Main Prompt files are recognised by name; everything else by
  // bucket name (with or without the "N_" order prefix).
  async function readZipSource(arrayBuffer) {
    var entries;
    try { entries = await window.PPUnzip.read(arrayBuffer); }
    catch (e) {
      if (e instanceof RangeError || /DataView|bounds|offset/i.test(String(e && e.message))) {
        throw new Error("The zip looks damaged (its file list points outside the file). Re-export or re-zip it and try again.");
      }
      throw e;
    }
    var src = newSource();
    (entries.skipped || []).forEach(function (s) {
      var sn = String(s.name).split(/[\\/]/).pop();
      if (isJunkEntry(s.name)) return;
      src.unmatched.push(s.why === "not a prompt file" ? sn : sn + " (" + s.why + ")");
    });
    entries.forEach(function (f) {
      if (isJunkEntry(f.name)) return;
      var short = String(f.name).split(/[\\/]/).pop();
      if (!/\.(md|markdown|txt)$/i.test(short)) { src.unmatched.push(short); return; }
      if (isMainPromptName(f.name)) {
        if (!addPart(src, "main-prompt", f.text)) src.unmatched.push(short + " (duplicate of Main Prompt — the first file was used)");
        src.mainWhole = true;
        return;
      }
      var sec = matchSection(f.name);
      if (!sec) { src.unmatched.push(short); return; }
      // Two files for one bucket: the plain name ("Objective.md") beats a copy
      // ("Objective copy.md", "Objective (1).md") whatever the zip order;
      // otherwise the first one wins. The other one is listed, never used.
      // A file with content beats an empty one (or a placeholder); then the
      // plain name beats a copy; otherwise the first one wins.
      var plain = isPlainName(f.name), full = meaningful(f.text);
      src.partFile = src.partFile || {};
      if (!addPart(src, sec.key, f.text)) {
        var had = src.partFile[sec.key];
        if (had && ((full && !had.full) || (full === had.full && plain && !had.plain))) {
          src.parts[sec.key] = String(f.text == null ? "" : f.text);
          src.unmatched.push(had.short + " (duplicate of " + sec.title + " — " + short + " was used)");
          src.partFile[sec.key] = { short: short, plain: plain, full: full };
        } else {
          src.unmatched.push(short + " (duplicate of " + sec.title + " — " + (had ? had.short : "the first file") + " was used)");
        }
        return;
      }
      src.partFile[sec.key] = { short: short, plain: plain, full: full };
    });
    src.kind = sourceKind(src);
    return src;
  }

  // Single .md → source (or { ambiguous:true } when we can't tell where it goes).
  function sourceFromMd(text, fileName) {
    var src = newSource();
    // A file named "Main Prompt" is the whole Main Prompt — unless it actually
    // carries a First Message section too (then it's a combined full prompt).
    // (only a real "# First Message" heading counts — a "First message:" line
    // inside the prompt is content)
    var inFence = fenceTracker();   // a "# First Message" inside a code fence is content (as in parseSingleMd)
    var hasFmHead = String(text || "").split(/\r?\n/).some(function (L) {
      if (inFence(L)) return false;
      var hm = mdHeading(L);
      var sec = hm ? canonicalSection(hm[2].replace(/[*_`\\]+/g, "").trim()) : null;
      return sec && sec.key === "first-message";
    });
    if (isMainPromptName(fileName) && !hasFmHead) {
      addPart(src, "main-prompt", text);
      src.mainWhole = true;
      src.kind = sourceKind(src); src.single = true;
      return src;
    }
    var parsed = parseSingleMd(text, fileName);
    if (parsed.mode === "ambiguous") return { ambiguous: true, text: parsed.text, fileName: fileName };
    parsed.matched.forEach(function (m) {
      addPart(src, m.sec.key, m.file.text);
      if (m.sec.key === "main-prompt") src.mainWhole = true;
    });
    src.notes = (parsed.notes || []).slice();
    src.kind = sourceKind(src); src.single = true;
    return src;
  }

  function cleanText(t) { return meaningful(t) ? String(t).trim() : ""; }

  function mkMatch(key, text, name) {
    var t = targetByKey(key);
    return { sec: t, file: { name: name || (t && t.filename) || key, text: text } };
  }

  var KIND_LABEL = {
    five: "5-bucket ZIP",
    two: "2-bucket ZIP (First Message + Main Prompt)",
    partial: "some buckets",
    "fm-only": "First Message only"
  };

  // Map a source onto the current site's fields.
  // Returns { matched:[{sec,file}], unmatched, missing, notes, detected }.
  function resolveImportPlan(src, curMap) {
    curMap = curMap || {};
    var P = src.parts, has = function (k) { return Object.prototype.hasOwnProperty.call(P, k); };
    var matched = [], notes = (src.notes || []).slice(), unmatched = (src.unmatched || []).slice();
    // Rezolv: the FILE's API references become chips — converted here, before
    // any merge, so sections the bot keeps are never rewritten.
    var apiFieldNote = "";
    // Not Ringg (Rezolv or POC): Ringg's End Call tool becomes "[END CALL]".
    if (isTwoField()) {
      var ecP = {}, ecN = 0;
      Object.keys(P).forEach(function (k) {
        ecP[k] = endCallRefsMd(P[k]);
        if (ecP[k] !== P[k]) ecN += (String(P[k]).match(END_CALL_REF_RE) || []).length;
      });
      if (ecN) notes.push("Ringg's End Call tool (@||end_call||) was pasted as [END CALL] — " + ecN + " place" + (ecN === 1 ? "" : "s") + ".");
      P = ecP;
    }
    if (isTwoField() && d2NewUi()) {
      var conv = {}, infoBy = {};
      Object.keys(P).forEach(function (k) { infoBy[k] = { fields: [], names: {} }; conv[k] = rezolvApiRefsMd(P[k], infoBy[k]); });
      // the files this plan writes: First Message, and Main Prompt — or, with
      // no Main Prompt file, the bucket files combined into it
      var usedKeys = ["first-message"].concat(has("main-prompt") ? ["main-prompt"] : MAIN_SPLIT_KEYS);
      var usedInfo = usedKeys.filter(function (k) { return infoBy[k]; }).map(function (k) { return infoBy[k]; });
      apiFieldNote = [apiFieldRefsNote([].concat.apply([], usedInfo.map(function (x) { return x.fields; }))),
        apiNameClashNote(usedInfo.map(function (x) { return x.names; }))].filter(Boolean).join(" ");
      if (apiFieldNote) notes.push(apiFieldNote);
      P = conv;
    }
    var kindLabel = KIND_LABEL[src.kind] || "unrecognised content";
    if (src.kind === "partial" || src.kind === "fm-only") {
      kindLabel = ["first-message"].concat(MAIN_SPLIT_KEYS).filter(function (k) { return has(k); })
          .map(function (k) { return k === "first-message" ? "First Message" : bucketHeading(k); }).join(" + ") + " only";
    }
    if (src.kind === "two" && !has("first-message")) kindLabel = "Main Prompt only";
    var detected = src.single ? ".md file — " + kindLabel.replace(/ ZIP\b/, "")
      : ((src.kind === "five" || src.kind === "two") && !/ only$/.test(kindLabel)) ? kindLabel : "ZIP with " + kindLabel;

    if (has("first-message")) matched.push(mkMatch("first-message", cleanText(P["first-message"])));

    if (!isTwoField()) {
      // ---------------- Dash5 (5 buckets) ----------------
      var bucket = {};
      MAIN_SPLIT_KEYS.forEach(function (k) { if (has(k)) bucket[k] = cleanText(P[k]); });
      if (has("main-prompt")) {
        var mp = String(P["main-prompt"] || "");
        // A "# Main Prompt" title line on top (sections then under "##") is the
        // file's title, not content: drop it so the sections can be split.
        var mpLines = mp.replace(/\r\n?/g, "\n").split("\n"), mpFirst = 0;
        while (mpFirst < mpLines.length && !mpLines[mpFirst].trim()) mpFirst++;
        var mpTitle = mpFirst < mpLines.length && mdHeading(mpLines[mpFirst]);
        if (mpTitle && isMainHeading(mpTitle[2].replace(/[*_`\\]+/g, "").trim())) mp = mpLines.slice(mpFirst + 1).join("\n");
        var sp = splitMainPrompt(mp);
        var parts = null, how = "";
        if (sp.ok) {
          parts = sp.parts; how = "# headings";
        } else if (sp.preH1) {
          notes.push("Main Prompt couldn't be split into the 4 buckets (" + sp.reason.replace(/\.$/, "") +
            ") — it was NOT imported. Use the headings “# Objective”, “# Response Guidelines”, “# Conversation Flow”, “# FAQs”.");
          unmatched.push(src.single ? "Main Prompt section" : "Main Prompt file");
        } else if (sp.pre && sp.parts) {
          // Keep text above the first heading: it goes at the start of that section.
          parts = sp.parts; how = "# headings";
          parts[sp.firstKey] = sp.pre + (parts[sp.firstKey] ? "\n\n" + parts[sp.firstKey] : "");
          notes.push("Main Prompt has text above its first # heading — it was added to the start of " + bucketHeading(sp.firstKey) + ".");
        } else if (!meaningful(mp)) {
          parts = {};                                   // empty Main Prompt = all 4 empty
        } else {
          // Looser fallback: "## Objective", "**FAQs**", "Objective:" style headings.
          var loose = parseSingleMd(mp, "");
          var ok4 = loose.mode !== "ambiguous" && loose.matched.some(function (m) {
            return MAIN_SPLIT_KEYS.indexOf(m.sec.key) !== -1;
          });
          if (ok4) {
            parts = {};
            loose.matched.forEach(function (m) {
              if (m.sec.key === "first-message") {
                if (!has("first-message")) matched.push(mkMatch("first-message", cleanText(m.file.text)));
                else if (meaningful(m.file.text)) notes.push("Main Prompt also has a First Message section — the First message file was used; that section was NOT imported.");
                return;
              }
              parts[m.sec.key] = m.file.text;
            });
            how = "loose";
            (loose.notes || []).forEach(function (n) { notes.push(n); });
            notes.push("Main Prompt headings weren't the standard “# Section” form — split using the section names it contains.");
          } else {
            notes.push("Main Prompt couldn't be split into the 4 buckets (" + (sp.reason || "no section headings") +
              ") — it was NOT imported. Add “# Objective”, “# Response Guidelines”, “# Conversation Flow”, “# FAQs” headings, or import it on a page with a single Main Prompt field.");
            unmatched.push(src.single ? "Main Prompt section" : "Main Prompt file");
          }
        }
        if (parts) {
          var overridden = [];
          MAIN_SPLIT_KEYS.forEach(function (k) {
            if (Object.prototype.hasOwnProperty.call(bucket, k)) { // an explicit bucket file wins
              if (Object.prototype.hasOwnProperty.call(parts, k) && meaningful(parts[k])) overridden.push(bucketHeading(k));
              return;
            }
            if (Object.prototype.hasOwnProperty.call(parts, k)) bucket[k] = cleanText(parts[k]);
            else if (src.mainWhole) bucket[k] = "";      // Main Prompt is the whole prompt → section absent = empty
          });
          var cleared = MAIN_SPLIT_KEYS.filter(function (k) {
            return bucket[k] === "" && meaningful(curMap[k]);
          }).map(bucketHeading);
          if (overridden.length) notes.push("Main Prompt also has " + overridden.join(", ") + " — the separate file was used; that Main Prompt section was NOT imported.");
          if (how === "# headings") notes.push("Main Prompt split by its # headings into the 4 buckets.");
          if (cleared.length) notes.push("Main Prompt has no section for: " + cleared.join(", ") + " — those buckets will be emptied.");
        }
      }
      MAIN_SPLIT_KEYS.forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(bucket, k)) matched.push(mkMatch(k, bucket[k]));
      });
    } else {
      // ---------------- Dash2 (First Message + Main Prompt) ----------------
      var incoming = {};
      MAIN_SPLIT_KEYS.forEach(function (k) { if (has(k)) incoming[k] = cleanText(P[k]); });
      var nIn = Object.keys(incoming).length;
      if (has("main-prompt")) {
        matched.push(mkMatch("main-prompt", cleanText(P["main-prompt"])));
        if (nIn) notes.push("Both a Main Prompt file and separate bucket files were found — the Main Prompt file was used.");
      } else if (nIn === 4) {
        matched.push(mkMatch("main-prompt", collateMain(incoming)));
        notes.push("Objective, Response Guidelines, Conversation Flow and FAQs combined into " + tMP() + ", each under its own # heading.");
      } else if (nIn > 0) {
        var cur = curMap["main-prompt"] || "";
        var csp = splitMainPrompt(cur);
        var names = Object.keys(incoming).map(bucketHeading).join(", ");
        if (csp.ok || (csp.pre && csp.parts)) {
          // Organised under # headings (text above the first heading is kept
          // where it is): slot the incoming sections in, keep the rest.
          var merged = {};
          MAIN_SPLIT_KEYS.forEach(function (k) { merged[k] = csp.parts[k] || ""; });
          Object.keys(incoming).forEach(function (k) { merged[k] = incoming[k]; });
          var body = collateMain(merged);
          matched.push(mkMatch("main-prompt", csp.pre ? csp.pre + (body ? "\n\n" + body : "") : body));
          notes.push("Only " + names + " will change inside " + tMP() + " — its other # sections" +
            (csp.pre ? " and the text above its first # heading are" : " are") + " kept.");
        } else {
          matched.push(mkMatch("main-prompt", collateMain(incoming)));
          if (meaningful(cur)) {
            notes.push("The current " + tMP() + " couldn't be split into its # sections (" +
              String(csp.reason || "no section headings").replace(/\.$/, "") + "), so " + names +
              " can't be slotted in — the WHOLE " + tMP() + " will be replaced. Check the diff.");
          }
        }
      }
    }

    // Any field that would go from having text to empty gets a clear warning.
    var already = notes.join(" ");
    var emptied = matched.filter(function (m) {
      return !meaningful(m.file.text) && meaningful(curMap[m.sec.key]) && already.indexOf(m.sec.title) === -1;
    }).map(function (m) { return m.sec.title; });
    if (emptied.length) notes.push("The file has no content for " + emptied.join(", ") + " — " + (emptied.length === 1 ? "that field" : "those fields") +
      (isTwoField() && d2NewUi() ? " can't be emptied on this dashboard (it keeps the old text) and will be left as is." : " will be emptied."));

    var seen = {};
    matched.forEach(function (m) { seen[m.sec.key] = true; });
    var missing = siteTargets().filter(function (t) { return !seen[t.key]; }).map(function (t) { return t.title; });
    return { matched: matched, unmatched: unmatched, missing: missing, notes: notes, detected: detected, apiFieldNote: apiFieldNote };
  }

  // Read the current fields, build the plan against them, show the review.
  function beginImport(src) {
    var gen = ++opGen; // supersede any in-flight panel refresh so it can't render over us
    if (src && src.error) { renderImportPlan({ error: src.error }, null); return; }
    if (src && src.ambiguous) { renderMdTargetPicker(src.text, src.fileName); return; }
    freshPanel("Import");
    var rd = el("div", "rs-note", "Reading the current fields on the page to build the diff…");
    rd.setAttribute("aria-live", "polite");
    panel.appendChild(rd);
    // The panel was closed or moved on while the fields were read: don't draw
    // over it — keep the review for when Import opens again.
    function show(plan, curMap) {
      if (gen !== opGen || !UI.card) {
        if (plan && !plan.error && plan.matched && plan.matched.length) _pendingReview = { plan: plan, curMap: curMap, src: src, botId: pageBotId(), pageKey: pageKeyNow() };
        return;
      }
      renderImportPlan(plan, curMap, src);
    }
    return runExclusive(function () { return collectSections("import"); }).then(function (cur) {
      var curMap = {};
      (cur || []).forEach(function (c) { curMap[c.key] = c.text || ""; });
      show(resolveImportPlan(src, curMap), curMap);
    }).catch(function (err) {
      // src goes along so Confirm still checks the page against this review
      // (an unread page differs from {} → the review is rebuilt, never stale).
      show(resolveImportPlan(src, {}), {});
      toast((err && err.busy ? String(err.message || ppBusyText()) : readFailText(err)) +
        (err && err.busy ? "" : " — the review can't compare against the current fields."), null, "info");
    });
  }

  // The site's editors keyed by field key.
  function siteEditors() {
    var editors = {};
    if (isTwoField()) {
      var g = twoFieldEditors();
      if (g.fm) editors["first-message"] = g.fm;
      if (g.mp) editors["main-prompt"] = g.mp;
      return editors;
    }
    try {
      window.PPExtract.sectionEditors().forEach(function (m) { editors[m.key] = m.el; });
    } catch (e) {}
    return editors;
  }

  // After a paste, compare the text that landed with the text we sent (variable
  // chips excluded — their visible label differs by design). Rich editors apply
  // their own "paste rules" (e.g. *text* → italic), so a literal * _ ~ ` pair can
  // silently turn into formatting. Report it instead of hiding it.
  function visibleText(node) {
    var c = node.cloneNode(true);
    [].slice.call(c.querySelectorAll('[data-type="mention"], .node-mention, .mention')).forEach(function (m) { m.remove(); });
    return (c.textContent || "").replace(/\s+/g, "");
  }
  // Text with every variable as one mark, whether it is a chip or left as plain
  // text ("@{{x}}" — the editor keeps a variable the bot doesn't define as
  // text), whitespace removed.
  var DRIFT_TOKEN_RE = /@*(?:\{\{\s*([^{}]+?)\s*\}\}|\(\(\s*([^()]+?)\s*\)\)|\|\|\s*([^|]+?)\s*\|\|)/g;
  function driftText(node, sent) {
    // Position only, not the name: a chip's label may differ from its id.
    var key = function () { return "\u0001"; };
    var c = node.cloneNode(true), sel = '[data-type="mention"], .node-mention, .mention';
    [].slice.call(c.querySelectorAll(sel)).forEach(function (m) {
      if (!m.parentNode || (m.parentElement && m.parentElement.closest(sel))) return;
      m.parentNode.replaceChild(c.ownerDocument.createTextNode(key(sent ? (m.getAttribute("data-id") || m.textContent) : m.textContent)), m);
    });
    return (c.textContent || "").replace(DRIFT_TOKEN_RE, function (all, a, b, d) { return key(a || b || d); }).replace(/\s+/g, "");
  }
  function pasteDrift(html, el) {
    try {
      // Parsed in an inert document (never innerHTML on this page's document).
      var tmp = parseBody(html);
      var want = driftText(tmp, true), got = driftText(el, false);
      if (want === got) return "";
      var strip = function (x) { return x.replace(/[*_~`]/g, ""); };
      if (strip(want) === strip(got)) return "the editor turned some literal * _ ~ ` characters into formatting — review";
      return "text on the page differs from the file — review";
    } catch (e) { return ""; }
  }

  // New layout limits (verified on QA 2026-11-05), reported — never worked around:
  // an empty prompt field can't be stored, and a table makes Save fail (the
  // editor adds style="min-width…" to tables and that request is rejected).
  var V2_NO_CLEAR = "this dashboard can't empty a prompt field (Save keeps the old text) — left as it was";
  function v2TableSaveWarning(el) {
    try {
      if (!d2NewUi() || !el || !el.querySelector("table")) return "";
      return "it holds a table — on this dashboard Save can fail for tables (\"Couldn't save your changes\"); if it does, turn the table into a list and save again";
    } catch (e) { return ""; }
  }

  // Perform the writes. Returns per-section results.
  async function runImport(matched) {
    // Ringg: write only on the Prompt section — never into another section's boxes.
    if (!isTwoField() && !(await ringgToPrompt())) {
      return matched.map(function (m) { return { title: m.sec.title, ok: false, reason: "the Prompt section couldn't be opened — nothing was written" }; });
    }
    if (!isTwoField()) {
      try {
        var opened = window.PPExtract.expandCollapsed();
        if (opened) { await sleep(700); window.PPExtract.expandCollapsed(); await sleep(300); }
      } catch (e) {}
    }

    var editors = siteEditors();

    var results = [];
    for (var i = 0; i < matched.length; i++) {
      var sec = matched[i].sec, file = matched[i].file;
      var el = editors[sec.key];
      if (!el) { results.push({ title: sec.title, ok: false, reason: "editor not found" }); continue; }
      if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
        try {
          var proto = Object.getPrototypeOf(el);
          var setter = Object.getOwnPropertyDescriptor(proto, "value").set;
          setter.call(el, file.text);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          results.push({ title: sec.title, ok: true });
        } catch (e) { results.push({ title: sec.title, ok: false, reason: "input write failed" }); }
        continue;
      }
      // Rich editor: paste as text/html so formatting AND variable chips survive
      // (pasting raw markdown as text/plain rendered formatting but left variables
      // as literal "@{{…}}" text — the plain-paste bug).
      // A backup holds the editor's own HTML (an Undo puts it back exactly);
      // a file is markdown.
      var html = file.html ? collapseStructuralWhitespace(sanitizeHtml(file.html)) : mdToHydratedHtml(file.text);
      // New layout: the server ignores an empty prompt field (Save answers OK
      // and the old text comes back), so an empty file can't clear it. Leave
      // the field as it is and say so instead of reporting a clear that won't stick.
      if (d2NewUi() && isTwoField() && !htmlToText(html).replace(/\s+/g, "")) {
        results.push({ title: sec.title, ok: false, reason: V2_NO_CLEAR });
        continue;
      }
      var ok = await pasteHtmlIntoEditor(el, html);
      var res = { title: sec.title, ok: ok, reason: ok ? "" : (_pasteWhy || "the field didn't accept the text (paste not registered)") };
      if (ok) {
        var drift = pasteDrift(html, el);
        if (drift) res.warn = drift;
        var tw = v2TableSaveWarning(el);
        if (tw) res.warn = (res.warn ? res.warn + "; " : "") + tw;
      }
      results.push(res);
      await sleep(150);
    }
    return results;
  }

  // ---- Auto-backup before import (safety net) -----------------------------
  // Snapshot the CURRENT on-screen content of this site's fields (5 Dash5
  // buckets, or Dash2's First Message + Main Prompt). collectSections reads the
  // live editors, so this captures unsaved edits too. Each field keeps the
  // editor's own HTML too (html), so Undo restores it as it was, not via a
  // markdown round trip. partial: some field's read came back cut short.
  async function snapshotBuckets(kind) {
    var sections = await collectSections(kind);
    var byKey = {};
    sections.forEach(function (s) { byKey[s.key] = s; });
    var matched = siteTargets().map(function (t) {
      var s = byKey[t.key] || { text: "" };
      return { sec: t, file: { name: t.filename, text: (s.text || ""), html: (s.html || "") } };
    });
    var partial = sections.some(function (s) { return s && s.partial; });
    // a field that came back a bit short (60-80%): kept, but said
    var short = sections.filter(function (s) { return s && s.short; }).map(function (s) { return s.title || s.key; });
    return { when: new Date(), sections: sections, matched: matched, importedKeys: [], botId: pageBotId(), pageKey: pageKeyNow(), partial: partial, short: short };
  }
  // A backup belongs to the bot (or, with no bot id in the address, the page) it
  // was taken on: Undo is only offered and only allowed there.
  function backupIsHere(b) {
    if (!b) return false;
    if (b.botId) return String(b.botId).toLowerCase() === pageBotId();
    if (b.pageKey) return b.pageKey === pageKeyNow();
    return true;
  }

  function backupWhat() { return isTwoField() ? tFM() + " + " + tMP() : "the 5 buckets"; }

  function backupStamp(d) {
    d = d || new Date();
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" +
           p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function downloadBackup() {
    if (!_lastBackup) { toast("No backup available yet."); return; }
    try {
      var files = isTwoField() ? sectionsToTwoFiles(_lastBackup.sections) : sectionsToFiles(_lastBackup.sections);
      saveZip(files, "backup-" + fileBase(nameFromUI() || assistantName()) + "-" + backupStamp(_lastBackup.when) + ".zip");
      toast("Backup downloaded — " + backupWhat() + " as they were before this import.");
      setLinks(true);
    } catch (e) { toast("Couldn't build the backup zip."); }
  }

  // Restore the buckets the import overwrote to their pre-import content.
  async function undoLastImport(btn) {
    if (!_lastBackup) { toast("No backup to undo."); return; }
    // A backup belongs to the bot it was taken on.
    if (!backupIsHere(_lastBackup)) {
      toast("This backup belongs to another bot — open that bot to undo, or download the backup.", null, "info");
      return;
    }
    var keepF = focusKeeper();
    if (btn) { btn.disabled = true; btn.textContent = "Undoing…"; }
    setLinks(false);
    var keys = (_lastBackup.importedKeys && _lastBackup.importedKeys.length)
      ? _lastBackup.importedKeys
      : _lastBackup.matched.map(function (m) { return m.sec.key; });
    var restore = _lastBackup.matched.filter(function (m) { return keys.indexOf(m.sec.key) !== -1; });
    var notFound = function () {
      if (btn) { btn.disabled = false; btn.textContent = "Undo import"; }
      keepF();
      toast("Couldn't find the First Message and Main Prompt editors — open the Prompt tab and try Undo again.", null, "info");
    };
    var bothEditors = function () { var g = twoFieldEditors(); return !!(g.fm && g.mp); };
    var results;
    // 2-field dashboard: the prompt editors exist only on the Prompt tab (a
    // migration ends on another tab). Write there, and only when both labelled
    // prompt editors are found — never into another tab's editor. The new
    // layout goes back to the section the user was on afterwards.
    if (isTwoField() && d2NewUi()) {
      var rp = await d2OnPromptSection(async function () {
        for (var w = 0; w < 20 && !bothEditors(); w++) await sleep(150);
        return bothEditors() ? await runImport(restore) : null;
      }, "import");
      results = rp.ok ? rp.value : null;
      if (!results) { notFound(); return; }
    } else {
      if (isTwoField()) {
        try {
          var MPI = window.MagicPortImport;
          if (!bothEditors() && MPI && typeof MPI.gotoTab === "function") await MPI.gotoTab("Prompt", { budgetMs: 6000 });
          for (var w2 = 0; w2 < 20 && !bothEditors(); w2++) await sleep(150);
        } catch (e) {}
        if (!bothEditors()) { notFound(); return; }
      }
      results = await runImport(restore);
    }
    if (_lastBackup) _lastBackup.undone = true;
    showImportResults(results, { undone: true }, btn && btn._gen); keepF();
  }
  // Undo writes the page: under the busy lock like any other import.
  var undoLastImportUnlocked = undoLastImport;
  undoLastImport = async function (btn) {
    if (!ppLock("import")) { toast(ppBusyText(), null, "info"); return; }
    try { return await undoLastImportUnlocked(btn); } finally { ppUnlock("import"); }
  };

  // One file picker for every import entry point. The <input> is never added
  // to the page (a cancelled picker used to leave one behind each time); the
  // last one is only held here so it stays alive while the dialog is open.
  var _pickerInput = null;
  function pickFile(accept, onFile) {
    var input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    _pickerInput = input;
    input.addEventListener("change", function () {
      var file = input.files && input.files[0];
      if (_pickerInput === input) _pickerInput = null;
      onFile(file);
    });
    input.addEventListener("cancel", function () { if (_pickerInput === input) _pickerInput = null; });
    input.click();
  }

  // ========================================================================
  //  IMPORT: write a SINGLE .md file back into one or all buckets (smart)
  // ========================================================================
  // Recognize a section-delimiter LINE in many shapes and return its bucket:
  //   "# First Message", "## Objective", "**FAQs**",
  //   "Prompt 1 – First Message -", "Section 3: Response Guidelines",
  //   "Objective:", "Conversation Script —", "1. FAQs"
  // It strips leading markdown/quote/bold markers, an optional
  // "Prompt/Section/Part/Bucket N" label, and surrounding dashes/colons/dots,
  // then requires what remains to equal a bucket name EXACTLY — so an ordinary
  // sentence that merely contains the words (e.g. "Handle the First Message
  // response:") is never mistaken for a header.
  function sectionHeaderAt(line) {
    var raw = String(line || "").trim();
    if (!raw || raw.length > 60) return null;          // headers are short lines
    // "- FAQs" / "* Objective" / "+ FAQs" is a bullet point in a list, not a header.
    if (/^(>\s*)*[-*+][ \t]/.test(raw)) return null;
    var s = raw
      .replace(/^[#>\s]*/, "")                          // markdown heading / blockquote
      .replace(/[*_`]+/g, "")                           // bold / emphasis / code
      .replace(/^\s*(prompt|section|part|bucket)\b\s*/i, "") // optional label word
      .replace(/^[\s\d]*[-–—:.)]+\s*/, "")              // leading number + separator(s)
      .replace(/\s*[-–—:.]+\s*$/, "")                   // trailing separator(s)
      .trim();
    return s ? canonicalSection(s) : null;
  }

  // Parse a single markdown file into a set of {sec, file} matches.
  //  - If it has ≥2 headings that name buckets  -> multi (split into those buckets)
  //  - If it has exactly 1 such heading         -> single (that bucket)
  //  - If it has none but the FILE NAME matches -> single (that bucket, whole file)
  //  - Otherwise                                -> ambiguous (ask which bucket)
  function parseSingleMd(text, fileName) {
    var lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    var cands = [], inFence = fenceTracker();
    for (var i = 0; i < lines.length; i++) {
      var L = lines[i];
      if (inFence(L)) continue;
      var hm = mdHeading(L);
      var level = hm ? hm[1].length : 0;
      var title = hm ? hm[2].replace(/[*_`]+/g, "").trim() : "";
      var key = null, sec = null;
      if (hm && isMainHeading(title)) key = "main-prompt";
      else {
        sec = hm ? canonicalSection(title) : sectionHeaderAt(L);
        if (sec) key = sec.key;
      }
      if (key) cands.push({ key: key, sec: sec, line: i, level: level });
    }
    // Prefer the outermost markdown heading level when it names ≥2 sections;
    // deeper headings with section names are then content (e.g. "### FAQs"
    // inside Conversation Script). Mixed/loose files fall back to all lines.
    var heads = cands;
    var md = cands.filter(function (c) { return c.level > 0; });
    if (md.length) {
      var minL = Math.min.apply(null, md.map(function (c) { return c.level; }));
      var atMin = md.filter(function (c) { return c.level === minL; });
      var distinct = {}; atMin.forEach(function (c) { distinct[c.key] = 1; });
      if (Object.keys(distinct).length >= 2) heads = atMin;
    }
    // Inside a "# Main Prompt" section the bucket headings belong to it.
    var kept = [], inMain = false;
    heads.forEach(function (c) {
      if (c.key === "main-prompt") { inMain = true; kept.push(c); return; }
      if (inMain && MAIN_SPLIT_KEYS.indexOf(c.key) !== -1) return;
      if (c.key === "first-message") inMain = false;
      kept.push(c);
    });
    heads = kept;

    var whole = String(text || "").trim();
    var byName = matchSection(fileName);
    if (byName) {
      // The file NAME says which bucket this is (e.g. an exported
      // "2_Objective.md"). Its content is that bucket's text: bold labels
      // ("**FAQs:**"), "Objective:" lines, bullets and sub-headings that happen
      // to name another bucket are content. Only real "#" headings naming at
      // least two different buckets at the top heading level make it a
      // combined file that is split.
      var mdB = cands.filter(function (c) { return c.level > 0 && c.key !== "main-prompt"; });
      var topL = mdB.length ? Math.min.apply(null, mdB.map(function (c) { return c.level; })) : 0;
      var top = mdB.filter(function (c) { return c.level === topL; });
      var dk = {}; top.forEach(function (c) { dk[c.key] = 1; });
      if (Object.keys(dk).length < 2) {
        var bodyN = whole;
        if (top.length && top[0].key === byName.key) {
          var preN = lines.slice(0, top[0].line).join("\n").replace(/<!--[\s\S]*?-->/g, "").trim();
          if (!preN) bodyN = lines.slice(top[0].line + 1).join("\n").trim();   // drop its own title line
        }
        return { mode: "single", matched: [{ sec: byName, file: { name: byName.filename, text: bodyN } }], notes: [] };
      }
      heads = top;
    }
    var distinctAll = {}; heads.forEach(function (c) { distinctAll[c.key] = 1; });
    var nDistinct = Object.keys(distinctAll).length;
    // A file named after one bucket goes WHOLE into that bucket unless it is
    // clearly a combined file (two or more different sections).
    if (byName && (nDistinct === 0 || (nDistinct === 1 && distinctAll[byName.key]))) {
      var body = whole;
      if (heads.length && heads[0].key === byName.key) {
        var pre0 = lines.slice(0, heads[0].line).join("\n").replace(/<!--[\s\S]*?-->/g, "").trim();
        if (!pre0) body = lines.slice(heads[0].line + 1).join("\n").trim();   // drop its own title line
      }
      return { mode: "single", matched: [{ sec: byName, file: { name: byName.filename, text: body } }], notes: [] };
    }
    if (!heads.length) {
      if (byName) return { mode: "single", matched: [{ sec: byName, file: { name: byName.filename, text: whole } }], notes: [] };
      return { mode: "ambiguous", text: whole };
    }
    var matched = [], byKey = {}, notes = [];
    for (var s = 0; s < heads.length; s++) {
      var cur = heads[s];
      var end = (s + 1 < heads.length) ? heads[s + 1].line : lines.length;
      var bodyS = lines.slice(cur.line + 1, end).join("\n").trim();
      var sec2 = cur.key === "main-prompt" ? { key: "main-prompt", title: tMP(), filename: "Main Prompt.md" } : cur.sec;
      if (byKey[cur.key]) {
        // The same section twice: keep BOTH parts (never drop text silently).
        if (bodyS) byKey[cur.key].file.text = (byKey[cur.key].file.text ? byKey[cur.key].file.text + "\n\n" : "") + bodyS;
        notes.push("“" + sec2.title + "” appears more than once — the parts were joined in order.");
        continue;
      }
      byKey[cur.key] = { sec: sec2, file: { name: sec2.filename, text: bodyS } };
      matched.push(byKey[cur.key]);
    }
    // Text above the first heading is kept: it goes at the start of the first section.
    var pre = lines.slice(0, heads[0].line).join("\n").replace(/<!--[\s\S]*?-->/g, "").trim();
    if (pre && matched.length) {
      matched[0].file.text = pre + (matched[0].file.text ? "\n\n" + matched[0].file.text : "");
      notes.push("Text above the first section heading was added to the start of " + matched[0].sec.title + ".");
    }
    return { mode: matched.length > 1 ? "multi" : "single", matched: matched, notes: notes };
  }

  // No recognizable headings and the filename didn't match a bucket — let the
  // user say which bucket this file belongs to.
  function renderMdTargetPicker(text, fileName) {
    freshPanel("Import .md — choose field");
    var targets = siteTargets();
    var info = el("div", "rs-lead");
    info.appendChild(el("b", null, "“" + fileName + "”"));
    info.appendChild(document.createTextNode(" has no section headings I recognise. Choose the field to fill:"));
    panel.appendChild(info);

    var group = el("fieldset", "rs-choices");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", "Field to fill");
    targets.forEach(function (t, i) {
      var lab = el("label", "rs-choice");
      var r = document.createElement("input");
      r.type = "radio"; r.name = "rs-field"; r.value = t.key; if (i === 0) r.checked = true;
      lab.appendChild(r); lab.appendChild(el("span", null, t.title));
      group.appendChild(lab);
    });
    panel.appendChild(group);
    panel.appendChild(el("div", "rs-muted", "You'll see the diff and confirm before anything is overwritten."));

    function picked() { var c = group.querySelector("input:checked"); return c ? c.value : targets[0].key; }
    var row = el("div", "rs-row");
    var go = mkBtn("Continue", primaryBtn(), function () {
      var key = picked();
      var src = newSource();
      addPart(src, key, String(text || "").trim());
      src.kind = sourceKind(src); src.single = true;
      if (key === "main-prompt") src.mainWhole = true;
      // Reading the fields drives the page: under the import lock, like a drop.
      if (!ppLock("import")) { toast(ppBusyText(), null, "info"); return; }
      Promise.resolve(beginImport(src)).then(function () { ppUnlock("import"); }, function () { ppUnlock("import"); });
    });
    var cancel = mkBtn("Cancel", secondaryBtn(), function () { renderImportHome(); });
    row.appendChild(go); row.appendChild(cancel);
    footer().appendChild(row);
    setTimeout(function () { try { group.querySelector("input:checked").focus(); } catch (e) {} }, 50);
  }

  // ========================================================================
  //  DIFF (line-level) — used to preview an import before overwriting
  // ========================================================================
  function normForDiff(s) {
    s = String(s == null ? "" : s).replace(/\r/g, "");
    // On Dash2 a markdown hard break ("two spaces + newline") becomes a new
    // paragraph (that editor has no line breaks), so compare them as equal.
    s = s.replace(/[ \t]+$/gm, "");
    // Lines only: blank lines (paragraph vs line-break, loose vs tight lists) don't count.
    if (isTwoField()) s = s.replace(/\n{2,}/g, "\n");
    // Older and newer exports escape differently ("snake\_case" vs "snake_case",
    // "<b>" vs "\<b>"); the same text must compare equal either way.
    s = s.replace(/([\p{L}\p{N}])\\_(?=[\p{L}\p{N}])/gu, "$1_").replace(/\\</g, "<");
    return s.replace(/\n+$/, "");
  }

  function coarseDiff(a, b) {
    // A Map: a line that reads "hasOwnProperty", "constructor" or "__proto__"
    // is just a line (a plain object would treat those as its own members).
    var mapA = new Map(), mapB = new Map(), i;
    for (i = 0; i < a.length; i++) mapA.set(a[i], (mapA.get(a[i]) || 0) + 1);
    for (i = 0; i < b.length; i++) mapB.set(b[i], (mapB.get(b[i]) || 0) + 1);
    var add = 0, del = 0;
    mapB.forEach(function (nb, k) { var da = nb - (mapA.get(k) || 0); if (da > 0) add += da; });
    mapA.forEach(function (na, k) { var dd = na - (mapB.get(k) || 0); if (dd > 0) del += dd; });
    return { add: add, del: del, ops: null, coarse: true };
  }

  function lineDiff(oldStr, newStr) {
    var o = normForDiff(oldStr), nw = normForDiff(newStr);
    // Hard cap on raw size so a malicious/huge file can't freeze the tab.
    if (o.length > 1500000 || nw.length > 1500000) {
      return { add: 0, del: 0, ops: null, coarse: true, skipped: true };
    }
    // An empty field has no lines (not one empty line) — so "" → "x" is +1 −0.
    var a = o === "" ? [] : o.split("\n");
    var b = nw === "" ? [] : nw.split("\n");
    // Guard on BOTH sum and product (a 1×4,000,000 diff must not hit the DP path).
    if (a.length + b.length > 6000 || a.length * b.length > 1500000) return coarseDiff(a, b);
    var m = a.length, n = b.length, i, j;
    var dp = [];
    for (i = 0; i <= m; i++) dp.push(new Uint32Array(n + 1));
    for (i = m - 1; i >= 0; i--)
      for (j = n - 1; j >= 0; j--)
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    var ops = []; i = 0; j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) { ops.push({ t: " ", v: a[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ t: "-", v: a[i] }); i++; }
      else { ops.push({ t: "+", v: b[j] }); j++; }
    }
    while (i < m) { ops.push({ t: "-", v: a[i] }); i++; }
    while (j < n) { ops.push({ t: "+", v: b[j] }); j++; }
    var add = 0, del = 0;
    for (i = 0; i < ops.length; i++) { if (ops[i].t === "+") add++; else if (ops[i].t === "-") del++; }
    return { add: add, del: del, ops: ops };
  }

  // ========================================================================
  //  FIND & REPLACE across the 5 buckets
  // ========================================================================
  function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  // The searchable editors on this site: Dash5's 5 buckets, or the 2-field
  // page's First Message + Main Prompt.
  function findEditors() {
    if (isTwoField()) {
      var g = twoFieldEditors(), out = [];
      if (g.fm) out.push({ key: "first-message", title: tFM(), el: g.fm });
      if (g.mp) out.push({ key: "main-prompt", title: tMP(), el: g.mp });
      return out;
    }
    try { return window.PPExtract.sectionEditors(); } catch (e) { return []; }
  }
  async function openCollapsedForFind() {
    if (isTwoField()) return;   // both fields are always on screen
    try {
      var opened = window.PPExtract.expandCollapsed();
      if (opened) { await sleep(700); window.PPExtract.expandCollapsed(); await sleep(300); }
    } catch (e) {}
  }
  // Whole word must work for any script (Hindi, emoji) and for queries that start
  // or end with punctuation like "[END CALL]" — so use letter/number lookarounds,
  // not \b (which only knows ASCII word characters).
  function findRegex(query, opts) {
    var pat = escapeRegExp(query);
    if (opts.wholeWord) pat = "(?<![\\p{L}\\p{M}\\p{N}_])" + pat + "(?![\\p{L}\\p{M}\\p{N}_])";
    return new RegExp(pat, (opts.matchCase ? "g" : "gi") + "u");
  }

  function ensureHighlightStyle() {
    if (document.getElementById("pp-find-style")) return;
    var st = document.createElement("style");
    st.id = "pp-find-style";
    st.textContent = "::highlight(pp-find){background:#fde047;color:#000;} " +
                     "::highlight(pp-find-current){background:#fb923c;color:#000;}";
    document.head.appendChild(st);
  }

  // Live "Cmd+F"-style match state shared across the 5 buckets.
  var _findRanges = [];
  var _findIdx = -1;

  function clearHighlights() {
    _findRanges = []; _findIdx = -1;
    try { if (window.CSS && CSS.highlights) { CSS.highlights.delete("pp-find"); CSS.highlights.delete("pp-find-current"); } } catch (e) {}
  }

  // Paint all matches yellow except the current one, which is painted orange.
  function paintFindHighlights() {
    try {
      if (!(window.CSS && CSS.highlights && window.Highlight)) return;
      CSS.highlights.delete("pp-find");
      CSS.highlights.delete("pp-find-current");
      if (!_findRanges.length) return;
      var all = new Highlight();
      for (var i = 0; i < _findRanges.length; i++) if (i !== _findIdx && _findRanges[i] instanceof Range) all.add(_findRanges[i]);
      CSS.highlights.set("pp-find", all);
      if (_findIdx >= 0 && _findRanges[_findIdx] instanceof Range) {
        var cur = new Highlight(); cur.add(_findRanges[_findIdx]);
        CSS.highlights.set("pp-find-current", cur);
      }
    } catch (e) {}
  }

  // Bring the current match into view.
  function scrollFindCurrent() {
    var r = _findRanges[_findIdx];
    if (!r) return;
    if (r.box) { pocSelectInBox(r); return; }   // POC: a match inside a text box
    try {
      var el = r.startContainer.parentElement || r.startContainer;
      if (el && el.scrollIntoView) el.scrollIntoView({ block: "center", inline: "nearest" });
    } catch (e) {}
  }

  // Advance the current match by delta (wraps around). Returns 1-based index.
  function stepFind(delta) {
    if (!_findRanges.length) { _findIdx = -1; return 0; }
    if (_findIdx < 0) _findIdx = delta > 0 ? 0 : _findRanges.length - 1;   // none selected yet (POC boxes)
    else _findIdx = (_findIdx + delta + _findRanges.length) % _findRanges.length;
    paintFindHighlights();
    scrollFindCurrent();
    return _findIdx + 1;
  }

  function editorHost(el) {
    if (!el) return null;
    if (el.querySelector) {
      var inner = el.querySelector(".ProseMirror, .ql-editor, [contenteditable='true'], .tiptap");
      if (inner) return inner;
    }
    return el;
  }

  // Highlight matches on the page (non-destructive, via CSS Highlight API).
  var MENTION_SEL = '[data-type="mention"], .node-mention, .mention';

  // ---- shared text matcher (Find, Replace, highlights) ----
  // Text is matched per BLOCK (paragraph, list item, cell, heading…) on the
  // concatenated text of its text nodes, so a match / whole-word check sees
  // across formatting ("<b>Pay</b>ment" is one word). Variable chips and
  // line breaks are boundaries (never matched, never part of a word), and
  // plain-text references (@{{x}}, @((x)), @||x||) are masked exactly like
  // applyReplace() treats them — Find and Replace never touch them.
  var PLAIN_TOKEN_RE = /@(?:\{\{[^{}]+\}\}|\(\([^()]+\)\)|\|\|[^|]+\|\|)/g;
  var FIND_INLINE_TAGS = { STRONG: 1, B: 1, EM: 1, I: 1, U: 1, S: 1, DEL: 1, STRIKE: 1, INS: 1, A: 1, SPAN: 1, CODE: 1,
    MARK: 1, SUB: 1, SUP: 1, SMALL: 1, FONT: 1, ABBR: 1, Q: 1, CITE: 1, KBD: 1, VAR: 1, SAMP: 1, TIME: 1, DATA: 1, BDI: 1, BDO: 1, LABEL: 1 };
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, TEMPLATE: 1, TEXTAREA: 1, INPUT: 1, SELECT: 1, NOSCRIPT: 1 };
  var BOUNDARY = "\uFFFC";
  function textBlocks(root) {
    var groups = [], cur = null;
    function visit(n) {
      if (n.nodeType === 3) {
        if (!n.nodeValue) return;
        if (!cur) { cur = { text: "", parts: [] }; groups.push(cur); }
        cur.parts.push({ node: n, start: cur.text.length });
        cur.text += n.nodeValue;
        return;
      }
      if (n.nodeType !== 1) return;
      if (SKIP_TAGS[n.nodeName]) return;
      if (n.matches && n.matches(MENTION_SEL)) { if (cur) cur.text += BOUNDARY; return; }   // chip: a boundary, never searched
      if (n.nodeName === "BR" || n.nodeName === "IMG" || n.nodeName === "HR") { if (cur) cur.text += BOUNDARY; return; }
      var block = !FIND_INLINE_TAGS[n.nodeName];
      if (block) cur = null;
      for (var c = n.firstChild; c; c = c.nextSibling) visit(c);
      if (block) cur = null;
    }
    for (var c = root.firstChild; c; c = c.nextSibling) visit(c);
    return groups;
  }
  function maskTokens(text) {
    return text.replace(PLAIN_TOKEN_RE, function (t) { return t.replace(/[\s\S]/g, BOUNDARY); });
  }
  // [{start, end}] matches in one block's text.
  function blockMatches(text, query, opts) {
    var re = findRegex(query, opts), masked = maskTokens(text), out = [], mm;
    while ((mm = re.exec(masked))) {
      if (mm[0].length === 0) { re.lastIndex++; continue; }
      out.push({ start: mm.index, end: mm.index + mm[0].length });
    }
    return out;
  }
  // Group offset → { node, offset } (end positions bind to the earlier node).
  function partAt(g, pos, isEnd) {
    for (var i = 0; i < g.parts.length; i++) {
      var p = g.parts[i], len = p.node.nodeValue.length;
      if (pos >= p.start && (isEnd ? pos <= p.start + len : pos < p.start + len)) return { node: p.node, offset: pos - p.start };
    }
    return null;
  }
  // Rewrite matches (last first, so earlier offsets stay valid): the
  // replacement goes into the node where the match starts; the rest of a match
  // that spans formatting is removed from the following nodes.
  function replaceInBlocks(groups, query, repl, opts) {
    var count = 0;
    groups.forEach(function (g) {
      var ms = blockMatches(g.text, query, opts);
      count += ms.length;
      for (var k = ms.length - 1; k >= 0; k--) {
        var s0 = ms[k].start, e0 = ms[k].end, first = true;
        g.parts.forEach(function (p) {
          var v = p.node.nodeValue, ps = p.start, pe = p.start + v.length;
          if (pe <= s0 || ps >= e0) return;
          var a = Math.max(s0, ps) - ps, b = Math.min(e0, pe) - ps;
          if (first && ps <= s0) { p.node.nodeValue = v.slice(0, a) + repl + v.slice(b); first = false; }
          else p.node.nodeValue = v.slice(0, a) + v.slice(b);
        });
      }
    });
    return count;
  }

  // Replace inside an editor's own copied HTML — the same text Find searches —
  // never inside variable chips or plain-text references, and never across
  // markdown syntax (so "[END CALL]", "#", "|" or "*" behave like plain text).
  function replaceInHtml(html, query, replacement, opts) {
    var doc = new DOMParser().parseFromString("<div id='__rr'>" + String(html || "") + "</div>", "text/html");
    var root = doc.getElementById("__rr");
    var count = replaceInBlocks(textBlocks(root), query, String(replacement == null ? "" : replacement), opts);
    return { html: root.innerHTML, count: count };
  }

  // New layout, another section open: live typing never switches sections
  // (res.offPrompt); an explicit Find (opts.navigate) searches on the Prompt
  // section and comes back — the counts stay, the highlights can't.
  async function findAll(query, opts) {
    // Ringg, another section open: typing shows "open Prompt"; Find opens it and searches there.
    if (query && ringgOffPrompt()) {
      clearHighlights();
      var offR = { total: 0, per: [], supported: !!(window.CSS && CSS.highlights && window.Highlight), offPrompt: true };
      if (!(opts && opts.navigate)) return offR;
      if (!(await ringgToPrompt())) { offR.notOpened = "noprompt"; return offR; }
      return findAllHere(query, opts);
    }
    if (query && d2OffPrompt()) {
      clearHighlights();
      var off = { total: 0, per: [], supported: !!(window.CSS && CSS.highlights && window.Highlight), offPrompt: true };
      if (!(opts && opts.navigate)) return off;
      var r = await d2OnPromptSection(function () { return findAllHere(query, opts); }, "export");
      clearHighlights();   // painted on the Prompt section, which is closed again
      if (!r.ok) { off.notOpened = r.why; return off; }
      r.value.offPrompt = true; r.value.searched = true;
      return r.value;
    }
    return findAllHere(query, opts);
  }
  async function findAllHere(query, opts) {
    clearHighlights();
    ensureHighlightStyle();
    var res = { total: 0, per: [], supported: !!(window.CSS && CSS.highlights && window.Highlight) };
    if (!query) return res;
    await openCollapsedForFind();
    var map = findEditors();

    var ranges = [], fieldOnly = 0;
    for (var s = 0; s < map.length; s++) {
      var host = editorHost(map[s].el);
      if (!host) continue;
      var count = 0;
      if (host.tagName === "TEXTAREA" || host.tagName === "INPUT") {
        // A form field: search its LIVE value (its child text is only the
        // default). The CSS highlight can't paint inside a field, so these
        // matches are counted but not highlighted.
        if (isPoc()) {
          // POC: every match is kept with its place in the box, so ▲ ▼ can select it
          pocMatches(host.value || "", query, opts).forEach(function (m) { ranges.push({ box: host, start: m.start, end: m.end }); count++; });
          res.boxNav = true;
        } else {
          count = boxReplace(host.value || "", query, "", opts).count;
          fieldOnly += count;
        }
      } else {
        textBlocks(host).forEach(function (g) {
          blockMatches(g.text, query, opts).forEach(function (m) {
            var a = partAt(g, m.start, false), b = partAt(g, m.end, true);
            if (!a || !b) return;
            try {
              var r = document.createRange();
              r.setStart(a.node, a.offset);
              r.setEnd(b.node, b.offset);
              ranges.push(r);
              count++;
            } catch (e) {}
          });
        });
      }
      if (count) res.per.push({ title: map[s].title, count: count });
    }

    res.total = ranges.length + fieldOnly;
    if (fieldOnly) res.unpainted = fieldOnly;
    _findRanges = ranges;
    // POC: nothing is selected while typing (selecting moves the cursor into the box)
    _findIdx = ranges.length && !res.boxNav ? 0 : -1;
    if (res.supported && ranges.length && !res.boxNav) {
      paintFindHighlights();
      scrollFindCurrent();
    }
    return res;
  }

  // Replace across buckets via the trusted copy → markdown → paste round-trip.
  // Pure, testable replace: escapes $ in the replacement, and leaves mention
  // spans untouched by splitting the markdown around them and replacing ONLY the
  // text between spans (no placeholder tokens → nothing the query can collide with).
  function applyReplace(md, query, replacement, opts) {
    var safeRepl = String(replacement == null ? "" : replacement).replace(/\$/g, "$$$$");

    var src = String(md || "");
    var spanRe = /<span\b[^>]*>[\s\S]*?<\/span>|@(?:\{\{[^{}]+\}\}|\(\([^()]+\)\)|\|\|[^|]+\|\|)/gi;
    var segs = [], last = 0, m;
    while ((m = spanRe.exec(src))) {
      var tag = m[0];
      var isMention = tag.charAt(0) === "@" || /data-type="mention"/i.test(tag) || /class="[^"]*mention/i.test(tag) || /data-id=/i.test(tag);
      segs.push({ keep: false, v: src.slice(last, m.index) }); // replaceable text before the span
      segs.push({ keep: isMention, v: tag });                  // mention span kept verbatim
      last = m.index + tag.length;
    }
    segs.push({ keep: false, v: src.slice(last) });

    var count = 0;
    var out = segs.map(function (seg) {
      if (seg.keep) return seg.v;                              // never touch mention spans
      count += (seg.v.match(findRegex(query, opts)) || []).length;
      return seg.v.replace(findRegex(query, opts), safeRepl);
    }).join("");
    return { text: out, count: count };
  }

  // New layout, another section open: replace on the Prompt section (the edit
  // stays pending in the page-wide save bar), then come back.
  // onStep(title, i, n): optional progress callback (the panel shows it).
  async function replaceAllBuckets(query, replacement, opts, onStep) {
    // The write step scrolls each editor into view: put the page back where the user had it.
    var sx = window.scrollX, sy = window.scrollY;
    // Dashboards scroll inside a container too: remember each editor's scrolled ancestors.
    var scs = [];
    try {
      findEditors().forEach(function (m) {
        for (var a = m && m.el && m.el.parentElement; a && a !== document.body; a = a.parentElement) {
          if (a.scrollHeight > a.clientHeight + 1 && scs.every(function (x) { return x.el !== a; })) scs.push({ el: a, top: a.scrollTop, left: a.scrollLeft });
        }
      });
    } catch (e) {}
    var putBack = function () {
      try { window.scrollTo(sx, sy); } catch (e) {}
      scs.forEach(function (x) { try { if (x.el.isConnected) { x.el.scrollTop = x.top; x.el.scrollLeft = x.left; } } catch (e) {} });
    };
    try {
      if (ringgOffPrompt() && !(await ringgToPrompt())) { var noneR = []; noneR.notOpened = "noprompt"; return noneR; }
      if (d2OffPrompt()) {
        var r = await d2OnPromptSection(function () { return replaceAllHere(query, replacement, opts, onStep); }, "replace");
        if (r.ok) return r.value;
        var none = []; none.notOpened = r.why; return none;
      }
      return await replaceAllHere(query, replacement, opts, onStep);
    } finally {
      putBack(); try { requestAnimationFrame(putBack); } catch (e) {}
    }
  }
  // Let the page paint / take input between heavy steps on a big prompt.
  function yieldUi() { return new Promise(function (r) { setTimeout(r, 0); }); }
  var REPLACE_BIG = 200000;   // chars of field HTML: past this, fail fast and yield more
  // Failed results carry why: "paste" (the page ignored the edit), "mismatch"
  // (it took a different text), "readonly", "partial-read", "empty", "gone", "error".
  async function replaceAllHere(query, replacement, opts, onStep) {
    await openCollapsedForFind();
    var map = findEditors();

    var results = [];
    for (var s = 0; s < map.length; s++) {
      var m = map[s];
      if (!m.el) continue;
      if (!m.el.isConnected) { results.push({ title: m.title, n: 0, ok: false, why: "gone", undo: null }); continue; }
      var md;
      if (m.el.tagName === "TEXTAREA" || m.el.tagName === "INPUT") {
        md = m.el.value || "";
        var rep0 = boxReplace(md, query, replacement, opts);
        if (!rep0.count) continue;
        if (onStep) onStep(m.title, s, map.length);
        if (m.el.readOnly || m.el.disabled) { results.push({ title: m.title, n: rep0.count, ok: false, why: "readonly", undo: null }); continue; }
        try {
          var proto = Object.getPrototypeOf(m.el);
          var setter = Object.getOwnPropertyDescriptor(proto, "value").set;
          setter.call(m.el, rep0.text);
          m.el.dispatchEvent(new Event("input", { bubbles: true }));
          // Written only when the box now holds it (a controlled field may reset it).
          if ((m.el.value || "") === rep0.text) results.push({ title: m.title, n: rep0.count, ok: true, undo: { el: m.el, key: m.key, value: md, after: rep0.text } });
          else if ((m.el.value || "") === md) results.push({ title: m.title, n: rep0.count, ok: false, why: "paste", undo: null });
          else results.push({ title: m.title, n: rep0.count, ok: false, why: "mismatch", undo: { el: m.el, key: m.key, value: md, after: m.el.value || "" } });
        } catch (e) { results.push({ title: m.title, n: rep0.count, ok: false, why: "error", undo: null }); }
      } else {
        // A locked editor can't take the edit — say so before reading megabytes.
        var host = editorHost(m.el) || m.el;
        if (host.getAttribute("contenteditable") === "false" || host.getAttribute("aria-readonly") === "true") {
          var c0 = 0; try { textBlocks(host).forEach(function (g) { c0 += blockMatches(g.text, query, opts).length; }); } catch (e) {}
          if (c0) results.push({ title: m.title, n: c0, ok: false, why: "readonly", undo: null });
          continue;
        }
        var cap = await copyEditor(m.el);
        await yieldUi();
        // A read cut short would write the field back truncated: leave it.
        if (cap.partial) { results.push({ title: m.title, n: 0, ok: false, why: "partial-read", undo: null }); continue; }
        var count, outHtml, big = (cap.html || cap.text || "").length > REPLACE_BIG;
        if (cap.html) {
          // Preferred: edit the editor's own HTML (chips keep data-id, structure intact).
          var rh = replaceInHtml(cap.html, query, replacement, opts);
          count = rh.count;
          if (!count) continue;
          if (big) await yieldUi();
          outHtml = collapseStructuralWhitespace(sanitizeHtml(rh.html));
        } else {
          md = cap.text || "";
          var rep = applyReplace(md, query, replacement, opts);
          count = rep.count;
          if (!count) continue;
          outHtml = mdToHydratedHtml(rep.text);
        }
        if (onStep) onStep(m.title, s, map.length);
        // New layout: a field emptied by the replace can't be stored — left as is.
        if (d2NewUi() && isTwoField() && !htmlToText(outHtml).replace(/\s+/g, "")) {
          results.push({ title: m.title, n: count, ok: false, why: "empty", undo: null });
          continue;
        }
        // What the field held before, so the panel can undo the replace (the
        // editor's own Ctrl+Z does not reliably revert a scripted paste).
        // Built only when the field changed — a refused write needs no undo,
        // and a big prompt is spared one more full parse.
        var beforeSig = fieldSignature(m.el);
        if (big) await yieldUi();
        var ok = await pasteHtmlIntoEditor(m.el, outHtml, { failFast: big });
        var why = ok ? "" : (/doesn't match/.test(_pasteWhy) ? "mismatch" : "paste");
        // A refused write leaves the whole field selected (it looks "done") — drop that.
        if (!ok) { try { var sel0 = window.getSelection(); if (sel0) sel0.removeAllRanges(); } catch (e) {} }
        var touched = ok || fieldSignature(m.el) !== beforeSig;
        var beforeHtml = !touched ? null : cap.html ? collapseStructuralWhitespace(sanitizeHtml(cap.html)) : mdToHydratedHtml(cap.text || "");
        var rr = { title: m.title, n: count, ok: ok, undo: touched ? { el: m.el, key: m.key, html: beforeHtml } : null };
        if (!ok) rr.why = why;
        // The page's editor may turn * _ ~ ` in the replacement into formatting — say so.
        if (ok) { var dr = pasteDrift(outHtml, m.el); if (dr) rr.warn = dr; }
        if (ok) { var tw2 = v2TableSaveWarning(m.el); if (tw2) rr.warn = (rr.warn ? rr.warn + "; " : "") + tw2; }
        if (ok && cap.short) rr.warn = (rr.warn ? rr.warn + "; " : "") + "the field's read came back a bit shorter than it shows — check it";
        results.push(rr);
      }
      await sleep(150);
    }

    // What each field holds right after the replace — Undo checks it, so text
    // the user typed afterwards is never silently thrown away.
    results.forEach(function (r) { if (r.undo && typeof r.undo.value !== "string") r.undo.after = fieldSignature(r.undo.el); });
    return results;
  }

  // Plain-language reason + next step for a field Replace couldn't write.
  function replaceWhyText(r) {
    switch (r.why) {
      case "paste": return "the page didn't accept the change — click into the field once, then try again. Your text is unchanged.";
      case "mismatch": return "the page took the change differently than expected — check this field, or press Undo replace to put it back.";
      case "readonly": return "the field is locked (read-only) right now — make it editable on the page, then try again. Your text is unchanged.";
      case "partial-read": return "PromptPort couldn't read the whole field, so it left it alone — scroll through the field once so it fully loads, then try again. Your text is unchanged.";
      case "empty": return V2_NO_CLEAR + ".";
      case "gone": return "the field closed while replacing — open the Prompt section, then try again. Your text is unchanged.";
      default: return "something went wrong writing to the field — reload the page, then try again. Your text is unchanged.";
    }
  }

  // A rich editor's content, for "did the user edit it since?": its text plus
  // the variables its chips hold (selection / highlight state doesn't count).
  function fieldSignature(el) {
    var host = editorHost(el);
    if (!host) return "";
    if (host.tagName === "TEXTAREA" || host.tagName === "INPUT") return host.value || "";
    var ids = [].map.call(host.querySelectorAll(MENTION_SEL), function (c) { return c.getAttribute("data-id") || c.textContent; });
    return (host.textContent || "") + "\u0001" + ids.join("\u0002");
  }

  // Put back what replaceAllBuckets() changed, field by field. A field that
  // changed after the replace is skipped (changed: true) — never overwritten.
  // An editor the page re-mounted (e.g. the user left the section and came
  // back) is found again by its field key; its content check below still applies.
  async function undoReplaceAll(results) {
    if (d2OffPrompt() && results.some(function (r) { return r.undo && r.undo.el && !r.undo.el.isConnected; })) {
      var r = await d2OnPromptSection(function () { return undoReplaceHere(results); }, "replace");
      if (r.ok) return r.value;
    }
    return undoReplaceHere(results);
  }
  async function undoReplaceHere(results) {
    var out = [];
    for (var i = 0; i < results.length; i++) {
      var u = results[i].undo;
      if (u && u.el && !u.el.isConnected && u.key) {
        var re = findEditors().filter(function (x) { return x.key === u.key && x.el; })[0];
        if (re) u.el = re.el;
      }
      if (!u || !u.el || !u.el.isConnected) { if (results[i].ok) out.push({ title: results[i].title, ok: false }); continue; }
      var now = typeof u.value === "string" ? (u.el.value || "") : fieldSignature(u.el);
      if (typeof u.after === "string" && now !== u.after) { out.push({ title: results[i].title, ok: false, changed: true }); continue; }
      var ok = false;
      try {
        if (typeof u.value === "string") {
          var setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(u.el), "value").set;
          setter.call(u.el, u.value); u.el.dispatchEvent(new Event("input", { bubbles: true })); ok = true;
        } else ok = await pasteHtmlIntoEditor(u.el, u.html);
      } catch (e) { ok = false; }
      out.push({ title: results[i].title, ok: ok });
      await sleep(120);
    }
    return out;
  }

  // ---- v2 UI (Shadow-DOM design system) -----------------------------------
  var RS_CSS = `
:host{
  /* greys: the whole interface */
  --ink:#1a1a1a; --graphite:#4d4d4d; --steel:#6e6e6e; --ash:#cfcfcf; --mist:#ececec; --paper:#f7f7f7; --white:#ffffff;
  --rs:#dc2626;   /* red stroke: error callout border, error flash */
  /* corners (Wireframe Box v3, pencil-drawn-ui 2026-12): even, not hand-drawn —
     10 px controls, 14 px panel / cards, 6 px pills, round marks round */
  --panel:14px; --r-card:var(--panel);
  --r-ctl:10px; --r-ctl2:10px; --r-s:6px; --r-pill:999px;
  --blob:50%;
  --hatch:repeating-linear-gradient(-45deg,var(--mist) 0 2px,transparent 2px 8px);
  /* type + motion */
  --rs-font:Verdana,Geneva,"DejaVu Sans",sans-serif;
  --rs-dur:.2s; --rs-ease:cubic-bezier(.22,.9,.3,1); --rs-out:cubic-bezier(.16,1,.3,1); --rs-spring:cubic-bezier(.34,1.56,.64,1);
  /* shadows (v3): one hard ink shadow, no blur, three depths */
  --sh-s:2px 2px 0 var(--ink); --sh-card:3px 3px 0 var(--ink); --sh-pop:4px 5px 0 var(--ink); --sh-ctl:3px 3px 0 var(--ink); --sh-dk:3px 3px 0 var(--ink);
  /* comfortable type scale (PromptPort profile) */
  --fs-xs:11px; --fs-s:12px; --fs-m:13px; --fs-l:15px; --fs-tab:14px;
  /* control heights: default control / primary button */
  --h:40px; --hp:48px;
}
.rs-launcher,.rs-panel,.rs-toasts{font-family:var(--rs-font);color:var(--ink);font-style:normal;font-variant:normal;font-weight:normal;
  text-transform:none;letter-spacing:normal;word-spacing:normal;text-shadow:none;text-align:left;text-indent:0;white-space:normal;direction:ltr;
  line-height:1.45;font-size:var(--fs-m);-webkit-text-stroke:0;text-decoration:none}
.rs-panel button,.rs-panel input,.rs-panel select{font-family:var(--rs-font)}
/* ---- launcher ---- */
.rs-launcher{position:fixed;right:22px;bottom:22px;z-index:2147483647;display:inline-flex;align-items:center;gap:12px;
  min-height:62px;min-width:94px;justify-content:center;text-align:center;box-sizing:border-box;padding:10px 24px;border:2px solid var(--ink);border-radius:3px;cursor:pointer;
  color:var(--white);background:var(--ink);box-shadow:4px 5px 0 var(--steel);font-size:17px;font-weight:bold;
  transition:transform var(--rs-dur) var(--rs-ease),box-shadow var(--rs-dur) var(--rs-ease)}
.rs-ver{position:absolute;left:6px;top:5px;font-size:var(--fs-xs);line-height:1;font-weight:700;letter-spacing:.02em;opacity:.85;pointer-events:none}
@media(hover:hover){.rs-launcher:hover{transform:translate(-1px,-1px);box-shadow:5px 6px 0 var(--steel)}}
.rs-launcher:active{transform:translate(1px,1px);box-shadow:2px 2px 0 var(--steel)}
.rs-launcher.rs-tucked{transform:translateX(calc(100% - 14px))}
/* hover peek is mouse-only; touch and keyboard untuck in JS (a tap untucks and opens, focus or any key slides it out) */
@media(hover:hover){.rs-launcher.rs-tucked:hover{transform:translateX(calc(100% - 53px))}}
.rs-star{width:22px;height:22px;flex:none;display:block;transition:transform .6s var(--rs-spring)}
.rs-launcher .rs-badge{border-radius:2px;padding:3.2px 10px;font-size:var(--fs-tab);line-height:1.4;animation:rs-badge-in .32s cubic-bezier(.34,1.56,.64,1)}
.rs-badge{background:var(--white);color:var(--ink);border-radius:var(--r-ctl);padding:2.6px 8px;font-size:var(--fs-s);line-height:1.4}
.rs-badge:empty{display:none}
.rs-launcher.rs-tucked .rs-badge{display:none}
@keyframes rs-badge-in{from{opacity:0;transform:scale(.4)}to{opacity:1;transform:none}}
/* ---- panel shell ---- */
.rs-panel{position:fixed;right:22px;bottom:100px;z-index:2147483647;width:392px;max-width:calc(100% - 32px);
  max-height:min(780px,calc(100vh - 118px));display:flex;flex-direction:column;box-sizing:border-box;
  background:var(--white);border:2px solid var(--ink);border-radius:var(--r-card);box-shadow:var(--sh-pop);
  transform-origin:bottom right}
/* another PromptPort build in the same corner: launcher above its launcher, panel
   beside its panel (or above both launchers when the window is too narrow) */
:host([data-pp-coexist]) .rs-launcher{bottom:96px}
:host([data-pp-coexist]) .rs-panel{bottom:174px;max-height:min(780px,calc(100vh - 192px))}
.rs-panel.rs-swap{overflow-x:clip}
.rs-top{flex:none}
.rs-phead{display:flex;align-items:center;gap:8px;padding:6px 8px 0 18px;min-height:44px}
.rs-trust{flex:1;min-width:0;display:flex;align-items:center;gap:7px;font-size:var(--fs-s);color:var(--steel)}
.rs-trust svg{flex:none}
.rs-trust-t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rs-links{display:flex;flex-wrap:wrap;gap:6px;align-items:center;min-width:0}
.rs-links[hidden]{display:none}
.rs-links:not([hidden]){animation:rs-pop .35s var(--rs-ease)}
@keyframes rs-pop{from{opacity:0;transform:translateY(-4px) scale(.9)}to{opacity:1;transform:none}}
.rs-linkic{width:30px;height:30px;box-sizing:border-box;display:grid;place-items:center;background:var(--white);
  border:2px solid var(--ink);border-radius:var(--r-ctl);color:var(--ink);text-decoration:none;box-shadow:2px 2px 0 var(--ink);transition:transform .3s var(--rs-spring)}
.rs-linkic:nth-child(2){border-radius:var(--r-ctl2)}
@media(hover:hover){.rs-linkic:hover{background:var(--mist);box-shadow:3px 3px 0 var(--ink);transform:translate(-1px,-1px)}}
.rs-x{border:none;background:transparent;color:var(--ink);text-align:center;cursor:pointer;width:44px;height:44px;border-radius:var(--r-ctl2);display:grid;place-items:center;flex:none}
@media(hover:hover){.rs-x:hover{background:var(--paper)}}
.rs-tabs{display:flex;padding:4px 14px 0;border-bottom:2px dashed var(--ash)}
.rs-tab{flex:1;border:none;background:transparent;color:var(--steel);text-align:center;font-weight:bold;font-size:var(--fs-tab);padding:10px 4px 12px;min-height:44px;cursor:pointer;position:relative;text-decoration:none}
@media(hover:hover){.rs-tab:hover{color:var(--ink)}}
.rs-tab.active{color:var(--ink);text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:3px;text-decoration-color:currentColor}
.rs-body{flex:1 1 auto;min-height:0;padding:16px 18px;overflow-y:auto;overscroll-behavior:contain}
.rs-body>:first-child{margin-top:0}
.rs-body>:last-child{margin-bottom:0}
.rs-body.rs-more{-webkit-mask-image:linear-gradient(to bottom,#000 calc(100% - 26px),transparent);mask-image:linear-gradient(to bottom,#000 calc(100% - 26px),transparent)}
.rs-foot{flex:none;padding:14px 18px 14px;border-top:2px dashed var(--ash);background:var(--white);border-radius:0 0 18px 9px/0 0 7px 20px}
.rs-foot:empty{display:none}
.rs-foot>:first-child{margin-top:0}
/* ---- text ---- */
.rs-note{color:var(--graphite);font-size:12.5px;line-height:1.5;margin:10px 0}
.rs-muted{color:var(--steel);font-size:var(--fs-s);line-height:1.5;margin:10px 0}
.rs-lead{font-size:var(--fs-m);line-height:1.5;margin:0 0 12px;min-width:0;overflow-wrap:anywhere}
.rs-done-line b{color:var(--ink)}
.rs-introw{display:flex;gap:12px;align-items:flex-start}
.rs-introw svg{flex:none}
.rs-introw p{margin:0;font-size:var(--fs-m);line-height:1.5}
/* ---- export rows ---- */
.rs-card{display:flex;align-items:center;gap:10px;padding:9px 2px;border:0;border-bottom:2px dashed var(--ash);border-radius:0;margin:0;background:none}
.rs-card.rs-empty .rs-cname{color:var(--graphite)}
.rs-ic{width:24px;height:24px;flex:none;display:grid;place-items:center}
.rs-grow{flex:1;min-width:0}
.rs-cname{font-weight:bold;font-size:var(--fs-m);overflow-wrap:anywhere}
.rs-cmeta{font-size:var(--fs-s);color:var(--steel);text-align:right;flex:none}
.rs-card.rs-empty .rs-cmeta{color:var(--graphite);font-weight:bold;max-width:58%}
.rs-count{font-variant-numeric:tabular-nums}
.rs-sk{position:relative;overflow:hidden;background-color:var(--paper);background-image:var(--hatch);border-radius:var(--r-ctl)}
.rs-sk.rs-sk-dot{border-radius:var(--blob)}
.rs-sk-line{height:10px}
.rs-sk-meta{width:64px}
.rs-orphan{margin:6px 12px 0;font-weight:bold}
.rs-card.rs-loading{border-color:var(--ash)}
/* ---- buttons ---- */
.rs-row{display:flex;gap:12px;margin-top:12px}
.rs-btn{border:2px solid var(--ink);border-radius:var(--r-ctl);font-weight:bold;font-size:var(--fs-m);line-height:1.3;cursor:pointer;
  padding:10px 8px;min-height:var(--hp);box-shadow:var(--sh-ctl);flex:1 1 0;min-width:0;display:inline-flex;align-items:center;justify-content:center;gap:8px;text-align:center;
  background:var(--white);color:var(--ink);position:relative;overflow:hidden;isolation:isolate;
  transition:transform .28s var(--rs-spring),box-shadow .2s var(--rs-out),opacity .25s}
.rs-row>.rs-btn:nth-child(even){border-radius:var(--r-ctl2)}
.rs-btn:active{transform:translate(1px,1px)}
.rs-btn svg{flex:none;width:auto}
.rs-btn-primary,.rs-btn-danger{background:var(--ink);color:var(--white);box-shadow:var(--sh-dk)}
@media(hover:hover){.rs-btn-primary:hover,.rs-btn-danger:hover{box-shadow:4px 4px 0 var(--steel)}}
.rs-btn-ghost{background:var(--white);color:var(--ink)}
.rs-btn:disabled,.rs-btn[aria-disabled="true"]{background:var(--white) var(--hatch);color:var(--graphite);border-style:dashed;border-color:var(--steel);box-shadow:none;cursor:not-allowed;transform:none}
.rs-row.rs-three{display:grid;grid-template-columns:1fr 1.35fr 1fr;gap:10px}
.rs-ctas{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.rs-cta.rs-cta-wide{display:flex;width:100%;margin-top:12px;flex-direction:row;flex-wrap:wrap;align-items:center;justify-content:center;gap:0 8px;min-height:41px;height:auto;padding:4px 14px}
.rs-cta.rs-cta-wide svg{width:24px;height:19px;flex:none}
.rs-cta{flex-direction:column;gap:4px;padding:12px 8px 10px;min-height:126px;background:var(--mist);color:var(--ink);box-shadow:var(--sh-ctl);font-size:var(--fs-m);
  transition:transform .3s var(--rs-spring),box-shadow .2s var(--rs-out)}
.rs-cta:nth-child(even){border-radius:var(--r-ctl2)}
@media(hover:hover){.rs-cta:hover{box-shadow:4px 4px 0 var(--ink);transform:translate(-1px,-1px)}}
.rs-cta::after{content:attr(data-sub);font-size:var(--fs-s);font-weight:normal;color:var(--graphite)}
.rs-cta[data-sub=""]::after{display:none}
.rs-cta:disabled{background:var(--white) var(--hatch);border:2px dashed var(--steel);color:var(--graphite);box-shadow:none;transform:none;cursor:not-allowed}
.rs-cta:disabled svg [stroke="#1a1a1a"]{stroke:var(--graphite)}   /* tile art: ink strokes turn graphite when disabled (no opacity fading) */
.rs-foot-meta{display:flex;justify-content:flex-end;margin-top:6px}
.rs-textbtn{border:none;background:none;color:var(--ink);font-weight:bold;font-size:var(--fs-s);text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:3px;cursor:pointer;padding:6px 8px;min-height:36px;border-radius:0;white-space:nowrap;transition:transform var(--rs-dur) var(--rs-ease)}
@media(hover:hover){.rs-textbtn:not(:disabled):not([aria-disabled="true"]):hover{transform:translate(-1px,-1px)}}
.rs-textbtn:disabled{color:var(--graphite);cursor:not-allowed;background:none}
/* ---- callouts ---- */
.rs-callout{display:flex;gap:10px;align-items:flex-start;border:2px solid var(--ink);border-radius:var(--r-card);padding:9px 12px;font-size:12.5px;line-height:1.5;margin:10px 0;background:var(--paper);animation:rs-rise .38s var(--rs-out) .08s backwards}
.rs-callout svg{flex:none;margin-top:1px}
.rs-callout>div{min-width:0;overflow-wrap:anywhere}
.rs-callout.bad{background:var(--white);border-color:var(--rs)}
.rs-callout b{font-weight:bold}
.rs-callout-h{font-weight:bold;font-size:13.5px;margin-bottom:2px}
.rs-fivehint{margin:0 0 12px}
.rs-fivehint.rs-hint-ok{display:flex;gap:8px;align-items:center;font-size:var(--fs-s);font-weight:bold}
.rs-heads{display:grid;grid-template-columns:1fr 1fr;gap:3px 10px;margin:6px 0 4px}
.rs-head{display:flex;align-items:center;gap:6px;font-size:var(--fs-s)}
.rs-head.on{font-weight:bold}
.rs-head.off{color:var(--graphite)}
.rs-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
/* ---- import ---- */
.rs-dropzone{display:flex;flex-direction:column;align-items:center;gap:8px;width:100%;box-sizing:border-box;border:2px dashed var(--ink);border-radius:var(--r-card);
  padding:20px 16px 18px;text-align:center;cursor:pointer;background:var(--paper) var(--hatch);transition:transform .3s var(--rs-spring)}
@media(hover:hover){.rs-dropzone:hover{background-color:var(--white);transform:scale(1.015)}}
.rs-dropzone.over{border-style:solid;background:var(--mist);transform:scale(1.04) rotate(-.6deg)}
.rs-dz-title{font-weight:bold;font-size:var(--fs-l)}
.rs-dz-sub{font-size:var(--fs-s);font-weight:bold;text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:3px}
.rs-pills{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin:14px 0 4px}
.rs-pill{font-size:var(--fs-xs);font-weight:bold;letter-spacing:.02em;padding:2px 9px;background:var(--white);border:2px solid var(--ink);border-radius:var(--r-ctl)}
.rs-pill:nth-child(even){border-radius:var(--r-ctl2)}
.rs-detected{display:block;font-size:var(--fs-s);line-height:1.5;margin:-4px 0 10px}
.rs-detected b{font-weight:bold}
/* inline-block pills (1.3 + 1.5px margin) keep the old 25px line pitch and 3px gap between wrapped pills */
.rs-detected .rs-pill{display:inline-block;vertical-align:middle;max-width:100%;box-sizing:border-box;overflow-wrap:anywhere;font-size:var(--fs-xs);line-height:1.3;padding:2px 9px;margin:1.5px 0}
.rs-diff{border:0;border-bottom:2px dashed var(--ash);border-radius:0;padding:9px 2px;margin:0;background:none}
.rs-diff-h{display:flex;align-items:center;gap:8px}
.rs-diff-dot{font-weight:bold;width:14px;flex:none}
.rs-diff-name{flex:1;font-weight:bold;font-size:var(--fs-m)}
.rs-same .rs-diff-name{color:var(--graphite)}
.rs-diff-n{margin-left:auto;font-size:var(--fs-s);display:flex;gap:4px;align-items:center;flex:none}
.rs-same .rs-diff-n{color:var(--graphite)}
.rs-plus{font-weight:bold;background:var(--mist);border-radius:var(--r-ctl);padding:1px 6px}
.rs-minus{color:var(--graphite);text-decoration:line-through;padding:1px 4px}
.rs-diff-note{font-size:var(--fs-s);color:var(--graphite);margin:4px 0 0 22px}
.rs-view-changes{border:none;background:none;padding:2px 0 0 22px;font-size:var(--fs-s);font-weight:bold;color:var(--ink);text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:3px;cursor:pointer;min-height:24px}
.rs-diff-pre{margin:6px 0 2px;background:var(--paper);border:2px solid var(--ink);border-radius:var(--r-card);padding:7px 9px;font-size:var(--fs-xs);line-height:1.5;max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.rs-dl-add{background:var(--mist);font-weight:bold;padding:0 3px}
.rs-dl-del{color:var(--graphite);text-decoration:line-through}
.rs-dl-more{color:var(--steel)}
.rs-notes{margin:10px 0 2px;display:flex;flex-direction:column;gap:6px}
.rs-notes .rs-callout{margin:0}
.rs-line{display:flex;align-items:center;gap:10px;padding:8px 2px;border-bottom:2px dashed var(--ash);animation:rs-rise .36s var(--rs-out) backwards;animation-delay:var(--rs-d,0s)}
.rs-line:last-of-type{border-bottom:none}
.rs-line-dot{width:20px;height:20px;flex:none;display:grid;place-items:center;font-size:var(--fs-xs);font-weight:bold;border-radius:var(--blob);box-sizing:border-box;animation:rs-popin .55s var(--rs-out) backwards;animation-delay:calc(var(--rs-d,0s) + .18s)}
.rs-line-dot.ok{background:var(--ink);color:var(--white)}
.rs-line-dot.bad{border:2px solid var(--ink);background:var(--white)}
.rs-line-dot.warn{border:2px solid var(--ink);background:var(--white)}
.rs-line-dot.skip{border:2px dashed var(--steel);color:var(--graphite)}
.rs-line-dot.bullet{width:10px;height:10px;background:var(--ink)}
.rs-line-dot.bullet.alt{background:var(--white);border:2px solid var(--ink)}
.rs-line-body{flex:1;min-width:0}
.rs-line-label{font-weight:bold;font-size:var(--fs-m);overflow-wrap:anywhere}
.rs-line-meta{color:var(--steel);font-size:var(--fs-s);text-align:right;max-width:58%;line-height:1.4;overflow-wrap:anywhere}
.rs-line-sub{font-size:var(--fs-s);color:var(--graphite);line-height:1.45;overflow-wrap:anywhere}
.rs-line.skip .rs-line-label{color:var(--graphite)}
.rs-donehead{display:flex;align-items:center;gap:12px;margin-bottom:6px}
.rs-donehead-t{font-size:var(--fs-l);font-weight:bold;line-height:1.3;overflow-wrap:anywhere}
.rs-donehead-s{font-size:var(--fs-s);color:var(--graphite)}
.rs-choices{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:4px 0 0;border:none;padding:0}
.rs-choice{display:flex;align-items:center;gap:8px;font-size:var(--fs-s);padding:7px 10px;min-height:var(--h);box-sizing:border-box;border:2px solid var(--ink);border-radius:var(--r-ctl);background:var(--white);cursor:pointer}
.rs-choice:nth-child(even){border-radius:var(--r-ctl2)}
.rs-choice input{accent-color:var(--ink);margin:0;width:15px;height:15px;flex:none}
.rs-choice:has(input:checked){background:var(--mist);font-weight:bold}
/* ---- find ---- */
.rs-field{margin:0 0 12px}
.rs-flabel{display:block;font-size:12.5px;font-weight:bold;margin:0 0 5px 4px}
.rs-input{width:100%;box-sizing:border-box;height:var(--h);padding:0 12px;border:2px solid var(--ink);border-radius:var(--r-ctl);background:var(--white);color:var(--ink);font-size:var(--fs-m);outline:none}
.rs-input::placeholder{color:var(--steel)}
.rs-input:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
.rs-toast.rs-toast-info{box-shadow:var(--sh-dk)}
.rs-inline-toast{margin:0 0 10px!important}
.rs-cta-l{display:block}
@media (max-width:440px){.rs-cta-l{min-height:2.6em;display:flex;align-items:center;justify-content:center}
  .rs-phead:has(.rs-links:not([hidden])) .rs-trust-t{display:none}}
.rs-findrow{position:relative}
.rs-findrow .rs-input{padding-right:112px}
.rs-findnav{position:absolute;right:6px;top:50%;transform:translateY(-50%);display:flex;align-items:center;gap:2px}
.rs-iconbtn{width:30px;height:30px;border:none;background:transparent;border-radius:var(--r-ctl);cursor:pointer;color:var(--ink);text-align:center;display:grid;place-items:center}
@media(hover:hover){.rs-iconbtn:hover{background:var(--mist)}}
.rs-iconbtn:disabled{background:var(--white) var(--hatch);border:2px dashed var(--steel);color:var(--graphite);box-shadow:none;transform:none;cursor:not-allowed}
.rs-counter{min-width:40px;text-align:right;padding-right:4px;font-size:var(--fs-s);color:var(--graphite);font-variant-numeric:tabular-nums}
.rs-result{font-size:var(--fs-m)}
.rs-result-h{font-weight:bold;margin:14px 0 2px;font-size:var(--fs-m)}
.rs-result-h .rs-hl{background:var(--mist);padding:1px 5px;border-radius:var(--r-ctl)}
.rs-result-empty{color:var(--graphite);margin:12px 0 0;font-size:12.5px}
/* ---- toasts ---- */
/* bottom-right beside the launcher: intentionally differs from spec §6.24 (bottom-centre), a documented product decision */
.rs-toasts{position:fixed;right:22px;bottom:94px;max-width:calc(100vw - 44px);z-index:2147483647;display:flex;flex-direction:column;gap:8px;align-items:flex-end}
.rs-toast{display:flex;align-items:center;gap:9px;line-height:1.4;background:var(--white);border:2px solid var(--ink);border-radius:var(--r-card);
  padding:8px 13px;box-shadow:none;font-size:var(--fs-s);font-weight:bold;color:var(--ink);animation:rs-toast-in .55s var(--rs-spring);box-sizing:border-box;min-height:62px;position:relative;overflow:hidden}
.rs-tic{width:20px;height:20px;flex:none;display:block;animation:rs-popin .5s var(--rs-out) .12s backwards}
.rs-undo{margin-left:4px;cursor:pointer;font-weight:bold;text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:3px}
/* ---- a11y + small windows ---- */
.rs-launcher:focus-visible,.rs-x:focus-visible,.rs-btn:focus-visible,.rs-textbtn:focus-visible,.rs-iconbtn:focus-visible,
.rs-dropzone:focus-visible,.rs-view-changes:focus-visible,.rs-linkic:focus-visible,.rs-mp-keys-d>summary:focus-visible,
.rs-choice:has(input:focus-visible),.rs-mp-consent:has(input:focus-visible){outline:2px solid var(--ink);outline-offset:2px}
.rs-tab:focus-visible{outline:2px solid var(--ink);outline-offset:-2px;border-radius:0}
@media (max-height:620px){.rs-trust-t{display:none}.rs-cta{min-height:96px}.rs-cta svg{width:44px;height:34px}}
@media (max-height:560px){.rs-cta:not(.rs-cta-wide){min-height:76px;padding:8px 6px 7px;gap:2px}.rs-cta:not(.rs-cta-wide) svg{width:32px;height:25px}.rs-cta.rs-cta-wide{min-height:37px;margin-top:8px}}
@media (max-height:560px){.rs-panel{overflow-y:auto;overscroll-behavior:contain}.rs-panel>.rs-body{flex:none;overflow:visible}.rs-panel>.rs-foot{position:sticky;bottom:0;z-index:1}.rs-panel.rs-foot-free>.rs-foot{position:static}}
@media (max-height:420px){.rs-panel .rs-foot{padding-top:7px;padding-bottom:7px}.rs-cta:not(.rs-cta-wide){min-height:40px}.rs-cta:not(.rs-cta-wide)::after{display:none}.rs-foot-meta .rs-textbtn{min-height:28px;padding:2px 8px}}
@media (max-height:480px){.rs-phead{min-height:34px;padding-top:2px}.rs-x{width:36px;height:36px}.rs-tab{min-height:34px;padding:6px 4px 8px}.rs-foot{padding:9px 14px 9px}.rs-cta:not(.rs-cta-wide){min-height:48px;padding:6px 6px}.rs-cta:not(.rs-cta-wide) svg{display:none}.rs-cta.rs-cta-wide{min-height:35px;margin-top:6px}.rs-foot-meta{margin-top:2px}}
/* ---- motion system: paper, ink and springs (all off under reduced-motion) ---- */
@keyframes rs-in{0%{opacity:0;transform:translate(22px,34px) scale(.8) rotate(3.5deg)}55%{opacity:1;transform:translate(-2px,-4px) scale(1.018) rotate(-.7deg)}78%{transform:translate(1px,1px) scale(.996) rotate(.25deg)}100%{opacity:1;transform:none}}
.rs-panel.rs-enter{animation:rs-in .6s var(--rs-out)}
@keyframes rs-rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes rs-fade{from{opacity:.2}to{opacity:1}}
@keyframes rs-slide-r{from{opacity:0;transform:translateX(30px)}to{opacity:1;transform:none}}
@keyframes rs-slide-l{from{opacity:0;transform:translateX(-30px)}to{opacity:1;transform:none}}
@keyframes rs-sheet{0%{opacity:0;transform:translateY(-18px) rotate(var(--rs-r,-2.5deg)) scale(.97)}60%{opacity:1;transform:translateY(2px) rotate(calc(var(--rs-r,-2.5deg) * -.3))}100%{opacity:1;transform:none}}
@keyframes rs-draw{to{stroke-dashoffset:0}}
@keyframes rs-popin{0%{transform:scale(.3) rotate(-25deg);opacity:0}55%{transform:scale(1.25) rotate(6deg);opacity:1}80%{transform:scale(.94)}100%{transform:none;opacity:1}}
@keyframes rs-twinkle{0%,100%{transform:none;opacity:1}50%{transform:scale(1.8) rotate(90deg);opacity:.75}}
@keyframes rs-shake{0%,100%{transform:none}15%{transform:translateX(-6px) rotate(-7deg)}30%{transform:translateX(6px) rotate(6deg)}45%{transform:translateX(-4px) rotate(-4deg)}60%{transform:translateX(4px) rotate(3deg)}80%{transform:translateX(-2px)}}
@keyframes rs-bob{0%,100%{transform:none}50%{transform:translateY(-5px)}}
@keyframes rs-dive{0%,100%{transform:none}45%{transform:translateY(9px)}}
@keyframes rs-spin{to{transform:rotate(360deg)}}
@keyframes rs-hello{0%,100%{transform:none}20%{transform:rotate(-4deg) scale(1.04)}40%{transform:rotate(3.5deg) scale(1.04)}60%{transform:rotate(-2deg)}80%{transform:rotate(1deg)}}
@keyframes rs-hello-star{from{transform:none}to{transform:rotate(360deg) scale(1)}}
@keyframes rs-timer{to{transform:scaleX(0)}}
@keyframes rs-shine{from{opacity:1;background-position:0 0}to{opacity:0;background-position:22.62px 0}}
@keyframes rs-march{to{stroke-dashoffset:-24}}
@keyframes rs-catch{0%,100%{transform:none}12%{transform:scale(1.06) rotate(-1deg)}30%{transform:none}}
@keyframes rs-breathe{0%,100%{opacity:.55}50%{opacity:1}}
/* overlay layer for bursts, confetti and flying files */
.rs-fx{position:fixed;inset:0;pointer-events:none;z-index:2147483647}
.rs-fx-ray{position:fixed;width:3px;height:10px;border-radius:2px;background:var(--ink);pointer-events:none;display:block}
.rs-fx-bit{position:fixed;margin:-4px 0 0 -4px;pointer-events:none;display:block}
.rs-fx-rect{width:6px;height:11px;border-radius:1px}
.rs-fx-dot{width:8px;height:8px;border-radius:50%}
.rs-fx-star svg,.rs-fx-squig svg{display:block}
.rs-fx-file{position:fixed;width:30px;height:30px;pointer-events:none;display:block;filter:drop-shadow(2px 2px 0 var(--ink))}
/* screen changes inside an open panel: slide toward the chosen tab, or cross-fade */
.rs-panel.rs-swap .rs-body,.rs-panel.rs-swap .rs-foot{animation:rs-fade .22s ease-out}
.rs-panel.rs-swap.rs-dir-r .rs-body,.rs-panel.rs-swap.rs-dir-r .rs-foot{animation:rs-slide-r .38s var(--rs-out)}
.rs-panel.rs-swap.rs-dir-l .rs-body,.rs-panel.rs-swap.rs-dir-l .rs-foot{animation:rs-slide-l .38s var(--rs-out)}
/* buttons: lift on hover, squash-and-stamp into the paper on press */
@media(hover:hover){.rs-btn-primary:not(:disabled):not([aria-disabled="true"]):hover,.rs-btn-danger:not(:disabled):hover{transform:translate(-1px,-1px);box-shadow:4px 4px 0 var(--steel)}
  .rs-btn-ghost:not(:disabled):not([aria-disabled="true"]):hover{transform:translate(-1px,-1px);box-shadow:4px 4px 0 var(--ink)}}
.rs-btn:not(:disabled):not([aria-disabled="true"]):active,.rs-cta:not(:disabled):active{transform:translate(3px,3px) scale(.97,.94);box-shadow:0 0 0 var(--ink);transition-duration:.06s}
/* press feedback that also shows on a quick trackpad tap or a key press (:active alone is too brief):
   the button stamps into the paper (shadow collapses), its icon squashes, an ink ripple spreads from the
   touch point, and on release it springs back past its rest position */
.rs-btn.rs-pressed,.rs-cta.rs-pressed{transform:translate(3px,3px) scale(.97,.94)!important;box-shadow:0 0 0 var(--ink)!important;transition-duration:.06s!important}
.rs-cta.rs-cta-wide.rs-pressed{transform:translate(3px,3px) scale(.985,.9)!important}
.rs-cta svg{transition:transform .25s var(--rs-spring)}
.rs-cta.rs-pressed svg{transform:scale(.88,.84);transition-duration:.06s}
.rs-panel .rs-btn.rs-popped,.rs-panel .rs-cta.rs-popped{animation:none}
.rs-panel .rs-btn.rs-pop,.rs-panel .rs-cta.rs-pop{animation:rs-press-pop .46s var(--rs-spring)}
.rs-panel .rs-cta.rs-cta-wide.rs-pop{animation:rs-press-pop-wide .46s var(--rs-spring)}
@keyframes rs-press-pop{0%{transform:translate(3px,3px) scale(.97,.94)}55%{transform:translate(-1px,-2px) scale(1.02,1.04)}100%{transform:none}}
@keyframes rs-press-pop-wide{0%{transform:translate(3px,3px) scale(.985,.9)}55%{transform:translate(-1px,-1px) scale(1.01,1.06)}100%{transform:none}}
.rs-rip-wrap{position:absolute;inset:0;overflow:hidden;border-radius:inherit;pointer-events:none;z-index:-1}
.rs-rip{position:absolute;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;background:currentColor;opacity:.22;transform:scale(0);animation:rs-rip .55s var(--rs-out) forwards}
@keyframes rs-rip{to{transform:scale(var(--rs-rip-s,30));opacity:0}}
/* a tile that is preparing its download: moving hatch, so "working" is visible at a glance */
.rs-panel .rs-cta.rs-preparing{cursor:progress;background-image:var(--hatch);background-size:11.31px 11.31px;animation:rs-hatch .9s linear infinite}
@keyframes rs-hatch{to{background-position:11.31px 0}}
.rs-panel .rs-cta.rs-preparing.rs-pop{animation:rs-press-pop .46s var(--rs-spring),rs-hatch .9s linear infinite}
/* a button that just woke up: one pass of moving hatch under its label, then it fades */
.rs-btn.rs-shine::after{content:"";position:absolute;inset:0;border-radius:inherit;background:var(--hatch);z-index:-1;animation:rs-shine .75s var(--rs-out) forwards;pointer-events:none}
/* download tiles: pages fan out like a hand of cards; Magic Port's cube hops and its arrow orbits */
@media(hover:hover){.rs-cta:not(:disabled):not([aria-disabled="true"]):hover{transform:translate(-1px,-1px);box-shadow:4px 4px 0 var(--ink)}}
.rs-pg,.rs-pt{transform-box:view-box;transform-origin:29px 46px;transition:transform .5s var(--rs-spring)}
@media(hover:hover){
.rs-cta:not(:disabled):not([aria-disabled="true"]):hover .rs-pg1{transform:translate(-7px,1px) rotate(-11deg)}
.rs-cta:not(:disabled):not([aria-disabled="true"]):hover .rs-pg2{transform:translate(-3.5px,-1px) rotate(-5.5deg)}
.rs-cta:not(:disabled):not([aria-disabled="true"]):hover .rs-pg3{transform:translateY(-4px)}
.rs-cta:not(:disabled):not([aria-disabled="true"]):hover .rs-pg4{transform:translate(3.5px,-1px) rotate(5.5deg)}
.rs-cta:not(:disabled):not([aria-disabled="true"]):hover .rs-pg5{transform:translate(7px,1px) rotate(11deg)}
.rs-cta:not(:disabled):not([aria-disabled="true"]):hover .rs-pt1{transform:translate(-6px,-1px) rotate(-10deg)}
.rs-cta:not(:disabled):not([aria-disabled="true"]):hover .rs-pt2{transform:translate(6px,-2px) rotate(8deg)}}
.rs-cube{transform-box:view-box;transform-origin:22px 26px;transition:transform .5s var(--rs-spring)}
.rs-orbit{transform-box:view-box;transform-origin:22px 26px;transition:transform .8s var(--rs-out)}
@media(hover:hover){
.rs-cta:not(:disabled):not([aria-disabled="true"]):hover .rs-cube{transform:translateY(-4px) rotate(-10deg) scale(1.06)}
.rs-cta:not(:disabled):not([aria-disabled="true"]):hover .rs-orbit{transform:rotate(360deg)}}
.rs-spark{transform-box:fill-box;transform-origin:center}
@media(hover:hover){.rs-cta:not(:disabled):not([aria-disabled="true"]):hover .rs-spark{animation:rs-twinkle .7s var(--rs-out) .15s}}
.rs-ctas>.rs-cta{animation:rs-rise .45s var(--rs-spring) backwards}
.rs-ctas>.rs-cta:nth-child(2){animation-delay:.07s}
.rs-cta-wide{animation:rs-rise .45s var(--rs-spring) .14s backwards}
/* lists: sheets of paper drop onto the stack; ticks pop and draw; chars roll up */
.rs-card:not(.rs-loading){animation:rs-sheet .5s var(--rs-out) backwards;animation-delay:var(--rs-d,0s);transition:transform .3s var(--rs-spring)}
.rs-card:nth-child(even){--rs-r:2.5deg}
.rs-card:nth-child(2),.rs-line:nth-child(2){--rs-d:.05s}
.rs-card:nth-child(3),.rs-line:nth-child(3){--rs-d:.1s}
.rs-card:nth-child(4),.rs-line:nth-child(4){--rs-d:.15s}
.rs-card:nth-child(5),.rs-line:nth-child(5){--rs-d:.2s}
.rs-card:nth-child(6),.rs-line:nth-child(6){--rs-d:.25s}
.rs-card:nth-child(7),.rs-line:nth-child(7){--rs-d:.3s}
.rs-card:nth-child(n+8),.rs-line:nth-child(n+8){--rs-d:.35s}
.rs-card:not(.rs-loading) .rs-ic svg{animation:rs-popin .55s var(--rs-out) backwards;animation-delay:calc(var(--rs-d,0s) + .18s)}
.rs-drawp{stroke-dasharray:1;stroke-dashoffset:1;animation:rs-draw .4s var(--rs-out) forwards;animation-delay:calc(var(--rs-d,0s) + .38s)}
.rs-card.rs-loading .rs-ic,.rs-card.rs-loading .rs-sk{animation:rs-breathe 1.1s ease-in-out infinite}
/* results: the big mark pops and draws (confetti follows); a failure mark shakes */
.rs-donehead svg{animation:rs-popin .6s var(--rs-out) backwards}
.rs-donehead .rs-drawp{animation-delay:.35s;animation-duration:.5s}
.rs-donehead svg.rs-shake{animation:rs-popin .45s var(--rs-out) backwards,rs-shake .6s ease-in-out .45s}
/* "Porting Successful": the face draws itself, the smile follows, the eyes pop and blink once */
@keyframes rs-blink{0%,100%{transform:none}50%{transform:scaleY(.1)}}
.rs-smile{animation:rs-popin .6s var(--rs-out) backwards}
.rs-smile circle{stroke-dasharray:1;stroke-dashoffset:1;animation:rs-draw .65s var(--rs-out) .15s forwards}
.rs-smile path{stroke-dasharray:1;stroke-dashoffset:1;animation:rs-draw .45s var(--rs-out) .7s forwards}
.rs-smile line{transform-box:fill-box;transform-origin:center;animation:rs-popin .4s var(--rs-out) .95s backwards,rs-blink .32s ease-in-out 2.1s}
.rs-mp-success .rs-donehead-t{animation:rs-rise .55s var(--rs-spring) .55s backwards;font-size:17px}
.rs-mp-success .rs-donehead-s{animation:rs-rise .5s var(--rs-out) .7s backwards}
/* callouts, checkboxes, consent */
.rs-mp-consent{transition:transform .3s var(--rs-spring)}
.rs-mp-keys{margin:8px 0}
.rs-mp-consent-cb{margin:1px 0 0;width:18px;height:18px;flex:0 0 auto;cursor:pointer;accent-color:var(--ink)}
.rs-mp-consent-text{cursor:pointer}
.rs-foot .rs-mp-consent-foot{margin:0 0 10px;padding-top:8px;padding-bottom:8px;align-items:center}
.rs-mp-success{display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px;padding:22px 8px}
.rs-co-list{margin-top:4px}
.rs-co-line{font-size:12.5px;line-height:1.5}
.rs-mp-keys-d{border:2px solid var(--ink);border-radius:var(--r-card);background:var(--paper);padding:0;font-size:12.5px}
.rs-mp-keys-d>summary{cursor:pointer;padding:8px 12px;font-weight:bold;list-style-position:inside;text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:3px}
.rs-mp-keys-t{border-top:2px dashed var(--ash);max-height:200px;overflow:auto;padding:4px 0}
.rs-mp-key{display:flex;justify-content:space-between;gap:10px;padding:3px 12px;line-height:1.45}
.rs-mp-key-n{font-size:var(--fs-s);min-width:0;overflow-wrap:anywhere}
.rs-mp-key-t{flex:none;font-weight:bold;white-space:nowrap}
.rs-mp-key.flag{background:#fff7ed}.rs-mp-key.flag .rs-mp-key-t{color:#b45309}
.rs-mp-addr .rs-line{padding:6px 12px}.rs-mp-addr>.rs-line{background:#fff7ed}.rs-mp-risk{font-weight:bold;color:#b45309}
.rs-mp-consent:has(input:checked){border-color:#16a34a;background:#f0fdf4}
.rs-mp-consent:has(input:disabled),.rs-mp-consent.rs-mp-consent-off{background:var(--white) var(--hatch);border-style:dashed;border-color:var(--steel);color:var(--graphite);box-shadow:none;transform:none;animation:none}
.rs-mp-consent:has(input:disabled) .rs-mp-consent-text,.rs-mp-consent-cb:disabled{cursor:not-allowed}
.rs-mp-consent-cb:checked,.rs-choice input:checked{animation:rs-popin .45s var(--rs-out)}
/* toasts: spring in with a tilt; a bar shows how long they stay */
@keyframes rs-toast-in{from{opacity:0;transform:translateX(48px) rotate(5deg) scale(.88)}to{opacity:1;transform:none}}
.rs-toast::after{content:"";position:absolute;left:0;right:0;bottom:0;height:3px;background:var(--ink);opacity:.22;transform-origin:left;animation:rs-timer 3.6s linear forwards}
/* small icons */
.rs-launcher.rs-hello{animation:rs-hello .9s var(--rs-out)}
.rs-launcher.rs-hello .rs-star{animation:rs-hello-star .9s var(--rs-out)}
@media(hover:hover){.rs-launcher:hover .rs-star{transform:rotate(144deg) scale(1.3)}}
.rs-x svg{transition:transform .35s var(--rs-spring)}
@media(hover:hover){.rs-x:hover svg{transform:rotate(90deg) scale(1.15)}}
.rs-links:not([hidden]) .rs-linkic{animation:rs-popin .5s var(--rs-out) backwards}
.rs-links:not([hidden]) .rs-linkic:nth-child(2){animation-delay:.08s}
.rs-links:not([hidden]) .rs-linkic:nth-child(3){animation-delay:.16s}
.rs-undo-ic{transition:transform .6s var(--rs-out)}
@media(hover:hover){.rs-btn:hover .rs-undo-ic{transform:rotate(-360deg)}
  .rs-btn:hover .rs-dl-ic{animation:rs-dive .7s var(--rs-out)}}
/* import tray: the arrow keeps diving in while hovered; a dragged file drops the page in */
.rs-dz-arrow,.rs-dz-paper{transform-box:view-box;transition:transform .45s var(--rs-spring)}
@media(hover:hover){.rs-dropzone:hover .rs-dz-arrow{animation:rs-dive .9s var(--rs-out) infinite}
  .rs-dropzone:hover .rs-dz-paper{transform:translateY(-4px) rotate(-3deg)}}
.rs-dropzone.over .rs-dz-paper{transform:translateY(16px) rotate(2deg)}
/* migration: the port scene */
.rs-port{display:block;margin:4px auto 2px;max-width:330px}
.rs-port-path{stroke-dasharray:6 6;animation:rs-march .8s linear infinite}
.rs-port-dst{transform-box:fill-box;transform-origin:center;animation:rs-catch .6s ease-out infinite}
.rs-port-spark{transform-box:fill-box;transform-origin:center;animation:rs-twinkle 1.4s ease-in-out infinite}
.rs-port-spark.s2{animation-delay:.7s}
.rs-working{display:inline-flex;align-items:center;gap:8px}
.rs-working svg{flex:none;animation:rs-spin .9s linear infinite}
@media (forced-colors:active){.rs-star path{fill:currentColor;stroke:currentColor}.rs-launcher .rs-badge{border:1px solid currentColor}
  .rs-line-dot.ok,.rs-line-dot.bullet{forced-color-adjust:none;background:CanvasText;color:Canvas}.rs-line-dot.bullet.alt{background:Canvas;border-color:CanvasText}
  .rs-panel,.rs-btn,.rs-cta,.rs-input,.rs-callout,.rs-callout.bad,.rs-toast,.rs-pill,.rs-check,.rs-choice,.rs-dropzone,.rs-linkic,.rs-diff-pre,.rs-mp-keys-d{border-color:CanvasText}
  .rs-btn:disabled,.rs-btn[aria-disabled="true"],.rs-cta:disabled{border-style:dashed;border-color:GrayText;color:GrayText;background-image:none}
  .rs-tab.active{text-decoration-color:CanvasText}
  .rs-rip-wrap{display:none}}
@media (prefers-reduced-motion:reduce){:host *,:host *::before,:host *::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}.rs-rip-wrap{display:none}.rs-drawp,.rs-smile circle,.rs-smile path{stroke-dashoffset:0!important}}
/* == SKILL ALIGNMENT 4.2.3 (pencil-drawn-ui §6.7 toggles, §6.28 disclosures) == */
.rs-check{position:relative;display:inline-flex;align-items:center;gap:10px;min-height:32px;padding:3px 0;border:0;border-radius:0;background:none;font-size:var(--fs-s);color:var(--ink);cursor:pointer;user-select:none}
.rs-check input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer;z-index:1;accent-color:var(--ink)}
.rs-trk{position:relative;flex:none;width:34px;height:20px;box-sizing:border-box;background:var(--white);border:2px solid var(--ink);border-radius:10px 7px 9px 6px/7px 9px 6px 10px;box-shadow:var(--sh-ctl);transition:transform var(--rs-dur) var(--rs-ease),box-shadow var(--rs-dur) var(--rs-ease),background-color .15s}
.rs-trk::after{content:"";position:absolute;top:2.5px;left:2.5px;width:11px;height:11px;border-radius:var(--blob);background:var(--ink);transition:transform .38s var(--rs-spring)}
.rs-check input:checked+.rs-trk{background:var(--ink);box-shadow:var(--sh-dk)}
.rs-check input:checked+.rs-trk::after{transform:translateX(14px);background:var(--white)}
.rs-check:has(input:checked)>span:last-child{font-weight:bold}
.rs-check input:focus-visible+.rs-trk{outline:2px solid var(--ink);outline-offset:2px}
@media(hover:hover){.rs-check:hover .rs-trk{transform:translate(-1px,-1px);box-shadow:4px 4px 0 var(--ink)}.rs-check:hover input:checked+.rs-trk{box-shadow:4px 4px 0 var(--steel)}}
.rs-check:active .rs-trk{transform:translate(2px,2px) scale(.97,.94);box-shadow:0 0 0 var(--ink);transition-duration:.06s}
.rs-opts{display:flex;flex-wrap:wrap;gap:6px 22px;margin:2px 0 6px}
.rs-wt{margin:10px 0 4px;font-size:12.5px;color:var(--graphite);line-height:1.5}
.rs-wt>summary{display:inline-flex;align-items:center;min-height:28px;cursor:pointer;font-weight:bold;color:var(--ink);text-decoration:underline;text-decoration-thickness:2px;text-underline-offset:3px;list-style:none}
.rs-wt>summary::-webkit-details-marker{display:none}
.rs-wt>summary::before{content:"?";display:inline-block;flex:none;width:16px;height:16px;box-sizing:border-box;line-height:12px;margin-right:6px;border:1.5px solid var(--ink);border-radius:var(--blob);text-align:center;font-size:var(--fs-xs);text-decoration:none}
.rs-wt[open]>summary{margin-bottom:3px}
.rs-wt>p{margin:0;padding:8px 12px;background:var(--white);border:2px solid var(--ink);border-radius:var(--r-card)}
.rs-wt>summary:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
@media (forced-colors:active){.rs-trk{forced-color-adjust:none;background:Canvas;border-color:CanvasText}.rs-trk::after{background:CanvasText}.rs-check input:checked+.rs-trk{background:Highlight;border-color:Highlight}.rs-check input:checked+.rs-trk::after{background:HighlightText}.rs-wt>p{border-color:CanvasText}}
/* == END SKILL ALIGNMENT == */
/* ===== Wireframe Box v3 layer (pencil-drawn-ui, 2026-12) =====
   Same markup and behaviour; only the look: even corners, ink-only hard shadows,
   bold capitals on buttons / tabs / labels / pills, flat ghost buttons, white
   callouts, the v3 switch. Sentences stay in normal case. */
.rs-launcher{border-radius:var(--r-ctl);box-shadow:var(--sh-pop)}
@media(hover:hover){.rs-launcher:hover{box-shadow:5px 6px 0 var(--ink)}}
.rs-launcher:active{box-shadow:var(--sh-s)}
.rs-launcher .rs-badge{border-radius:var(--r-s)}
.rs-foot{border-radius:0 0 calc(var(--r-card) - 2px) calc(var(--r-card) - 2px)}
.rs-btn,.rs-cta,.rs-tab,.rs-textbtn,.rs-pill{text-transform:uppercase;letter-spacing:.03em}
/* v3: a button is always one line — when two don't fit side by side, the row wraps */
.rs-row{flex-wrap:wrap}
.rs-row>.rs-btn{white-space:nowrap;flex:1 1 auto;min-width:min-content}
.rs-flabel{text-transform:uppercase;letter-spacing:.04em;font-size:var(--fs-xs);color:var(--graphite)}
.rs-cta::after{text-transform:none;letter-spacing:normal}
.rs-btn-ghost{box-shadow:none;border-color:var(--steel)}
@media(hover:hover){.rs-btn-ghost:not(:disabled):not([aria-disabled="true"]):hover{transform:none;box-shadow:none;border-color:var(--ink)}}
.rs-btn-ghost:not(:disabled):active{background:var(--mist);transform:none;box-shadow:none}
.rs-pill,.rs-pill:nth-child(even){border-width:1.5px;border-radius:var(--r-s)}
.rs-callout{background:var(--white);border-radius:var(--r-ctl);box-shadow:var(--sh-s);padding:12px}
.rs-callout.bad{border-color:var(--rs)}
.rs-trk{width:40px;height:22px;border-radius:var(--r-pill);box-shadow:none}
.rs-trk::after{top:2px;left:2px;width:14px;height:14px;border-radius:50%}
.rs-check input:checked+.rs-trk{box-shadow:none}
.rs-check input:checked+.rs-trk::after{transform:translateX(18px)}
@media(hover:hover){.rs-check:hover .rs-trk,.rs-check:hover input:checked+.rs-trk{transform:none;box-shadow:none}}
.rs-check:active .rs-trk{transform:none}
@media(hover:hover){.rs-btn-primary:not(:disabled):not([aria-disabled="true"]):hover,.rs-btn-danger:not(:disabled):hover{box-shadow:4px 4px 0 var(--ink)}}
/* v3 checkbox (added to the system for Magic Port's What to migrate, Raj 2026-12-08):
   2 px ink box, small even corners, ink fill + white tick when on, ink bar when part-ticked,
   hatched dashed steel when off-limits; the label row is the tap target. */
.rs-box{position:relative;display:flex;align-items:center;gap:10px;min-height:32px;cursor:pointer;font-weight:bold;font-size:var(--fs-s)}
.rs-box input{position:absolute;opacity:0;width:0;height:0;margin:0}
.rs-cb{position:relative;flex:none;width:18px;height:18px;box-sizing:border-box;border:2px solid var(--ink);border-radius:var(--r-s);background:var(--white);transition:background var(--rs-dur) var(--rs-ease)}
.rs-box input:checked+.rs-cb,.rs-box input:indeterminate+.rs-cb{background:var(--ink)}
.rs-box input:checked+.rs-cb::after{content:"";position:absolute;left:4px;top:0;width:5px;height:9px;border:solid var(--white);border-width:0 2px 2px 0;transform:rotate(45deg)}
.rs-box input:indeterminate+.rs-cb::after{content:"";position:absolute;left:2px;right:2px;top:6px;height:2px;background:var(--white)}
.rs-box input:focus-visible+.rs-cb{outline:2px solid var(--ink);outline-offset:2px}
.rs-box input:disabled+.rs-cb{background:var(--white) var(--hatch);border-style:dashed;border-color:var(--steel)}
.rs-box:has(input:disabled){cursor:not-allowed;color:var(--graphite);font-weight:normal}
.rs-wtm-head{display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:2px solid var(--ink);padding-bottom:4px;margin-bottom:2px}
.rs-wtm-head .rs-flabel{margin:0}
.rs-wtm-all{min-height:24px;font-size:var(--fs-xs,11px)}
.rs-wtm-list{flex-direction:column;align-items:stretch;gap:0}
.rs-wtm-list>.rs-box{min-height:26px}
.rs-wtm-why{font-size:var(--fs-xs);margin-top:4px}
.rs-wtm-why .rs-line-label{font-size:var(--fs-xs);font-weight:normal;line-height:1.35}
.rs-wtm-ph{display:flex;flex-wrap:wrap;gap:4px 16px;padding-left:28px}
.rs-wtm-ph .rs-box{min-height:24px;font-weight:normal}
.rs-box-sub{margin-left:auto;padding-left:8px;text-align:right;font-weight:normal;color:var(--steel)}
@media (forced-colors:active){.rs-cb{forced-color-adjust:none;border-color:CanvasText;background:Canvas}.rs-box input:checked+.rs-cb,.rs-box input:indeterminate+.rs-cb{background:Highlight;border-color:Highlight}}

`;

  var UI = { host: null, root: null, launcher: null, card: null, badge: null, links: null };
  // ---- UI 2.0 icons (inline SVG strings; greyscale, hand-drawn feel) ----
  var IC = {
    star: '<svg class="rs-star" viewBox="0 0 18 18" aria-hidden="true"><path d="M9 1l2 6 6 2-6 2-2 6-2-6-6-2 6-2z" fill="#ececec" stroke="#ffffff" stroke-width="1.2" stroke-linejoin="round"/></svg>',
    lock: '<svg width="12" height="14" viewBox="0 0 14 16" aria-hidden="true"><path d="M2 7h10l-.5 7.5h-9z" fill="#ececec" stroke="#1a1a1a" stroke-width="1.5" stroke-linejoin="round"/><path d="M4 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="#1a1a1a" stroke-width="1.5"/></svg>',
    x: '<svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true"><path d="M3 3c4 4 8 9 12 12M15 3C11 7 7 11 3 15" stroke="#1a1a1a" stroke-width="2.2" fill="none" stroke-linecap="round"/></svg>',
    tick: '<svg width="24" height="24" viewBox="0 0 26 26" aria-hidden="true"><path d="M13 2c7 0 11 5 11 11s-5 11-11 11S2 19 2 13 7 2 14 2" fill="#1a1a1a"/><path class="rs-drawp" pathLength="1" d="M7.5 13l4 4 7-8.5" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    bang: '<svg width="24" height="24" viewBox="0 0 26 26" aria-hidden="true"><path d="M13 2c7 0 11 5 11 11s-5 11-11 11S2 19 2 13 7 2 14 2" fill="#fff" stroke="#1a1a1a" stroke-width="1.8"/><path d="M13 7.5v7M13 18v.5" stroke="#1a1a1a" stroke-width="2.4" stroke-linecap="round"/></svg>',
    warn: '<svg width="18" height="18" viewBox="0 0 22 22" aria-hidden="true"><path d="M11 2l9 17H2z" fill="#fff" stroke="#1a1a1a" stroke-width="1.6" stroke-linejoin="round"/><path d="M11 8v5M11 16v.5" stroke="#1a1a1a" stroke-width="2" stroke-linecap="round"/></svg>',
    info: '<svg width="18" height="18" viewBox="0 0 22 22" aria-hidden="true"><path d="M11 2c5 0 9 4 9 9s-4 9-9 9-9-4-9-9 4-9 10-9" fill="#fff" stroke="#1a1a1a" stroke-width="1.6"/><path d="M11 10v6M11 6.5v.5" stroke="#1a1a1a" stroke-width="2" stroke-linecap="round"/></svg>',
    shield: '<svg width="18" height="18" viewBox="0 0 22 22" aria-hidden="true"><path d="M11 2l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V5z" fill="#ececec" stroke="#1a1a1a" stroke-width="1.6" stroke-linejoin="round"/></svg>',
    err: '<svg width="24" height="24" viewBox="0 0 26 26" aria-hidden="true"><path d="M13 2c7 0 11 5 11 11s-5 11-11 11S2 19 2 13 7 2 14 2" fill="#1a1a1a"/><path d="M9 9l8 8M17 9l-8 8" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/></svg>',
    note: '<svg width="30" height="30" viewBox="0 0 34 34" aria-hidden="true"><path d="M6 8c1-3 20-4 22-1s1 18-2 20-18 2-20-1-1-15 0-18z" fill="#ececec" stroke="#1a1a1a" stroke-width="1.8"/><path d="M11 14h12M11 19h9" stroke="#1a1a1a" stroke-width="1.8" stroke-linecap="round"/></svg>',
    five: '<svg width="58" height="46" viewBox="0 0 58 46" aria-hidden="true"><g fill="#fff" stroke="#1a1a1a" stroke-width="1.8"><g class="rs-pg rs-pg1"><rect x="4" y="2" width="26" height="32" rx="2" transform="rotate(-6 17 18)"/></g><g class="rs-pg rs-pg2"><rect x="10" y="4" width="26" height="32" rx="2" transform="rotate(-3 23 20)"/></g><g class="rs-pg rs-pg3"><rect x="16" y="6" width="26" height="32" rx="2"/></g><g class="rs-pg rs-pg4"><rect x="22" y="8" width="26" height="32" rx="2" transform="rotate(3 35 24)"/></g><g class="rs-pg rs-pg5"><rect x="28" y="10" width="26" height="32" rx="2" transform="rotate(5 41 26)"/><path d="M33 18h14M33 23h12M33 28h9" stroke-width="1.6" stroke-linecap="round" transform="rotate(5 41 26)"/></g></g></svg>',
    magic: '<svg width="58" height="46" viewBox="0 0 58 46" aria-hidden="true"><g class="rs-cube" fill="#fff" stroke="#1a1a1a" stroke-width="1.8" stroke-linejoin="round"><path d="M8 18l14-7 14 7v16l-14 7-14-7z"/><path d="M8 18l14 7 14-7M22 25v16"/></g><g class="rs-orbit"><path d="M38 14c6-6 12-4 14 2" fill="none" stroke="#1a1a1a" stroke-width="1.8" stroke-linecap="round"/><path d="M49 11l3 5-6 1" fill="none" stroke="#1a1a1a" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></g><path class="rs-spark" d="M44 30l1.5 4 4 1.5-4 1.5-1.5 4-1.5-4-4-1.5 4-1.5z" fill="#1a1a1a"/></svg>',
    two: '<svg width="58" height="46" viewBox="0 0 58 46" aria-hidden="true"><g fill="#fff" stroke="#1a1a1a" stroke-width="1.8"><g class="rs-pt rs-pt1"><rect x="12" y="4" width="26" height="32" rx="2" transform="rotate(-5 25 20)"/></g><g class="rs-pt rs-pt2"><rect x="22" y="8" width="26" height="32" rx="2" transform="rotate(4 35 24)"/><path fill="none" d="M27 16h15M27 21h13M27 26h15M27 31h8" stroke="#1a1a1a" stroke-width="1.6" stroke-linecap="round" transform="rotate(4 35 24)"/></g></g></svg>',
    tray: '<svg width="96" height="72" viewBox="0 0 96 72" aria-hidden="true"><g class="rs-dz-paper"><path d="M30 6c1-2 30-3 32 0s2 34 0 36-30 2-32 0-1-34 0-36z" fill="#fff" stroke="#1a1a1a" stroke-width="2"/><path d="M37 16h18M37 22h14M37 28h17" stroke="#1a1a1a" stroke-width="1.8" stroke-linecap="round"/></g><path d="M8 40l8 26h64l8-26" fill="#ececec" stroke="#1a1a1a" stroke-width="2" stroke-linejoin="round"/><path d="M8 40h22c1 6 4 9 18 9s17-3 18-9h22" fill="none" stroke="#1a1a1a" stroke-width="2" stroke-linejoin="round"/><g class="rs-dz-arrow"><path d="M78 6v20M71 13l7-7 7 7" fill="none" stroke="#1a1a1a" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></g></svg>',
    done: '<svg width="42" height="42" viewBox="0 0 44 44" aria-hidden="true"><path d="M22 6c9 0 16 7 16 16s-7 16-16 16S6 31 6 22 13 6 23 6" fill="#1a1a1a"/><path class="rs-drawp" pathLength="1" d="M14 22l6 6 11-12" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/><path d="M22 1v3M40 8l-2 2M43 22h-3M4 8l2 2M1 22h3" stroke="#1a1a1a" stroke-width="2" stroke-linecap="round"/></svg>',
    undo: '<svg class="rs-undo-ic" width="16" height="15" viewBox="0 0 18 16" aria-hidden="true"><path d="M6 2L2 6l4 4M2 6h9a5 5 0 0 1 0 10H8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    dl: '<svg class="rs-dl-ic" width="14" height="16" viewBox="0 0 16 18" aria-hidden="true"><path d="M8 2v10M4 8l4 4 4-4M2 16h12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    up: '<svg width="13" height="9" viewBox="0 0 14 10" aria-hidden="true"><path d="M2 8l5-6 5 6" fill="none" stroke="#1a1a1a" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    down: '<svg width="13" height="9" viewBox="0 0 14 10" aria-hidden="true"><path d="M2 2l5 6 5-6" fill="none" stroke="#1a1a1a" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    spin: '<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2.5a7.5 7.5 0 1 1-7.3 5.8" fill="none" stroke="#1a1a1a" stroke-width="2.4" stroke-linecap="round"/></svg>',
    pause: '<svg class="rs-pause-ic" width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" style="animation:none"><path d="M7 4.5v11M13 4.5v11" fill="none" stroke="#1a1a1a" stroke-width="2.6" stroke-linecap="round"/></svg>',
    hx: '<svg width="11" height="11" viewBox="0 0 14 14" aria-hidden="true"><path d="M2 2l10 10M12 2L2 12" stroke="#1a1a1a" stroke-width="2.2" stroke-linecap="round"/></svg>',
    hok: '<svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><path d="M2 7.5l3.5 3.5L12 3" fill="none" stroke="#1a1a1a" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    // Author links — official LinkedIn / GitHub / Figma marks (Simple Icons, CC0), in greyscale.
    li: '<svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path fill="#1a1a1a" d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z"/></svg>',
    gh: '<svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path fill="#1a1a1a" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>',
    fg: '<svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path fill="#1a1a1a" d="M15.852 8.981h-4.588V0h4.588c2.476 0 4.49 2.014 4.49 4.49s-2.014 4.491-4.49 4.491zM12.735 7.51h3.117c1.665 0 3.019-1.355 3.019-3.019s-1.355-3.019-3.019-3.019h-3.117V7.51zm0 1.471H8.148c-2.476 0-4.49-2.014-4.49-4.49S5.672 0 8.148 0h4.588v8.981zm-4.587-7.51c-1.665 0-3.019 1.355-3.019 3.019s1.354 3.02 3.019 3.02h3.117V1.471H8.148zm4.587 15.019H8.148c-2.476 0-4.49-2.014-4.49-4.49s2.014-4.49 4.49-4.49h4.588v8.98zM8.148 8.981c-1.665 0-3.019 1.355-3.019 3.019s1.355 3.019 3.019 3.019h3.117V8.981H8.148zM8.172 24c-2.489 0-4.515-2.014-4.515-4.49s2.014-4.49 4.49-4.49h4.588v4.441c0 2.503-2.047 4.539-4.563 4.539zm-.024-7.51a3.023 3.023 0 0 0-3.019 3.019c0 1.665 1.365 3.019 3.044 3.019 1.705 0 3.093-1.376 3.093-3.068v-2.97H8.148zm7.704 0h-.098c-2.476 0-4.49-2.014-4.49-4.49s2.014-4.49 4.49-4.49h.098c2.476 0 4.49 2.014 4.49 4.49s-2.014 4.49-4.49 4.49zm-.097-7.509c-1.665 0-3.019 1.355-3.019 3.019s1.355 3.019 3.019 3.019h.098c1.665 0 3.019-1.355 3.019-3.019s-1.355-3.019-3.019-3.019h-.098z"/></svg>'
  };
  var AUTHOR_LINKS = [
    { href: "https://www.linkedin.com/in/rbsavla/", name: "LinkedIn", ic: "li" },
    { href: "https://github.com/rbsavla24", name: "GitHub", ic: "gh" },
    { href: "https://www.figma.com/proto/rbg9lBuYizIhEdBllsHOvu/Demo-FoS-app", name: "Figma", ic: "fg" }
  ];
  // Author links show after an action that changes or saves something finishes,
  // and hide the moment the next such action starts. Reset only on page reload.
  var _linksOn = false;
  function setLinks(on) {
    _linksOn = !!on;
    if (UI.links) UI.links.hidden = !_linksOn;
  }
  function svgEl(markup) { var t = document.createElement("span"); t.innerHTML = markup; return t.firstChild; }

  // ---- FX: bursts, confetti, flying files, wake-ups. Purely decorative: every
  // call is guarded, does nothing under reduced-motion, and can never throw
  // into the feature code that calls it.
  var FX = (function () {
    var lastCta = null;
    function on() { try { return !!(UI.root && !reduceMotion() && document.body.animate); } catch (e) { return false; } }
    function layer() {
      var r = UI.root; if (!r) return null;
      var l = r.querySelector(".rs-fx");
      if (!l) { l = document.createElement("div"); l.className = "rs-fx"; l.setAttribute("aria-hidden", "true"); }
      if (r.lastChild !== l) r.appendChild(l);   // keep it above the panel and toasts
      return l;
    }
    function play(node, kf, opt, after) {
      var a = null, done = false;
      var fin = function () { if (done) return; done = true; try { after && after(); } catch (e) {} };
      try { a = node.animate(kf, opt); } catch (e) {}
      if (!a) { fin(); return a; }
      a.onfinish = fin; a.oncancel = fin;
      // Safety net: a background/throttled tab may never fire onfinish — never leave a decorative node behind.
      if (after && opt && isFinite(opt.iterations === undefined ? 1 : opt.iterations)) setTimeout(fin, (+opt.duration || 0) * (opt.iterations || 1) + (+opt.delay || 0) + 400);
      return a;
    }
    function burst(x, y, color, n) {
      if (!on()) return; var L = layer(); if (!L) return;
      n = n || 9;
      for (var i = 0; i < n; i++) {
        var d = document.createElement("i"); d.className = "rs-fx-ray";
        d.style.left = x + "px"; d.style.top = y + "px"; if (color) d.style.background = color;
        L.appendChild(d);
        var ang = (360 / n) * i + (Math.random() * 18 - 9), r0 = 8, r1 = 20 + Math.random() * 12;
        (function (dd) {
          play(dd, [
            { transform: "translate(-50%,-50%) rotate(" + ang + "deg) translateY(-" + r0 + "px) scaleY(.3)", opacity: 1 },
            { transform: "translate(-50%,-50%) rotate(" + ang + "deg) translateY(-" + r1 + "px) scaleY(1)", opacity: 0 }
          ], { duration: 430 + Math.random() * 140, easing: "cubic-bezier(.16,1,.3,1)" }, function () { dd.remove(); });
        })(d);
      }
    }
    var STAR = '<svg viewBox="0 0 10 10" width="11" height="11"><path d="M5 0l1.2 3.8L10 5 6.2 6.2 5 10 3.8 6.2 0 5l3.8-1.2z" fill="currentColor"/></svg>';
    var SQUIG = '<svg viewBox="0 0 16 6" width="16" height="6"><path d="M1 4c2-3 4 2 7 0s4-3 7 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
    function confetti(x, y, n, power) {
      if (!on()) return; var L = layer(); if (!L) return;
      n = n || 30; power = power || 1;
      var shapes = ["rect", "dot", "star", "squig"], cols = ["#1a1a1a", "#4d4d4d", "#8a8a8a", "#cfcfcf", "#22c55e", "#1a1a1a"];
      for (var i = 0; i < n; i++) {
        var sh = shapes[i % 4], c = cols[Math.floor(Math.random() * cols.length)];
        var p = document.createElement("i"); p.className = "rs-fx-bit rs-fx-" + sh;
        if (sh === "star" || sh === "squig") { p.style.color = c; p.innerHTML = sh === "star" ? STAR : SQUIG; } else p.style.background = c;
        p.style.left = x + "px"; p.style.top = y + "px"; L.appendChild(p);
        var ang = (-90 + (Math.random() * 150 - 75)) * Math.PI / 180, v = (150 + Math.random() * 190) * power;
        var vx = Math.cos(ang) * v, vy = Math.sin(ang) * v, g = 620, T = 1.05 + Math.random() * .6, rot = Math.random() * 900 - 450, kf = [];
        for (var k = 0; k <= 8; k++) {
          var t = T * k / 8, px = vx * t * (1 - .25 * k / 8), py = vy * t + .5 * g * t * t;
          kf.push({ transform: "translate(" + px.toFixed(1) + "px," + py.toFixed(1) + "px) rotate(" + (rot * k / 8).toFixed(0) + "deg) scale(" + (k === 0 ? .4 : 1) + ")", opacity: k < 6 ? 1 : (k === 6 ? .85 : (k === 7 ? .5 : 0)) });
        }
        (function (pp) { play(pp, kf, { duration: T * 1000, easing: "linear" }, function () { pp.remove(); }); })(p);
      }
    }
    function noteCta(elm) {
      try { var r = elm.getBoundingClientRect(); lastCta = { x: r.left + r.width / 2, y: r.top + r.height / 2, t: Date.now() }; } catch (e) {}
    }
    function gulp() {
      if (!UI.launcher) return;
      play(UI.launcher, [{ transform: "scale(1)" }, { transform: "scale(1.22,.82)" }, { transform: "scale(.92,1.1)" }, { transform: "scale(1.04,.97)" }, { transform: "scale(1)" }], { duration: 520, easing: "ease-out" });
    }
    function fly() {
      if (!on() || !UI.launcher) return;
      var a = lastCta; lastCta = null;
      if (!a || Date.now() - a.t > 15000) return;
      var L = layer(); if (!L) return;
      var b = UI.launcher.getBoundingClientRect();
      var d = document.createElement("i"); d.className = "rs-fx-file"; d.innerHTML = IC.note;
      d.style.left = (a.x - 15) + "px"; d.style.top = (a.y - 15) + "px"; L.appendChild(d);
      var dx = b.left + b.width / 2 - a.x, dy = b.top + b.height / 2 - a.y;
      play(d, [
        { transform: "translate(0,0) scale(.6) rotate(0deg)", opacity: 0 },
        { transform: "translate(0,-14px) scale(1.15) rotate(-8deg)", opacity: 1, offset: .15 },
        { transform: "translate(" + (dx * .5).toFixed(0) + "px," + (dy * .5 - 110).toFixed(0) + "px) scale(1.25) rotate(-28deg)", opacity: 1, offset: .55 },
        { transform: "translate(" + dx.toFixed(0) + "px," + dy.toFixed(0) + "px) scale(.3) rotate(25deg)", opacity: .9 }
      ], { duration: 820, easing: "cubic-bezier(.45,0,.55,1)" }, function () {
        d.remove(); gulp();
        var r = UI.launcher.getBoundingClientRect(); confetti(r.left + r.width / 2, r.top + 6, 14, .7);
      });
    }
    function wake(btn) {
      if (!on() || !btn) return;
      play(btn, [{ transform: "scale(1)" }, { transform: "scale(1.08) rotate(-1.5deg)" }, { transform: "scale(.97) rotate(.5deg)" }, { transform: "scale(1)" }], { duration: 520, easing: "ease-out" });
      btn.classList.remove("rs-shine"); void btn.offsetWidth; btn.classList.add("rs-shine");
      setTimeout(function () { try { btn.classList.remove("rs-shine"); } catch (e) {} }, 800);
    }
    function celebrate(head, big) {
      if (!on() || !head) return;
      function wave(n, pw) {
        try {
          var sv = head.querySelector("svg"); if (!sv || !sv.isConnected) return;
          var r = sv.getBoundingClientRect(); confetti(r.left + r.width / 2, r.top + r.height / 2, n, pw);
        } catch (e) {}
      }
      setTimeout(function () { wave(big ? 56 : 40, big ? 1.35 : 1.15); }, big ? 900 : 420);
      if (big) setTimeout(function () { wave(26, .9); }, 1250);
    }
    function fold(card) {
      // Detach the closing panel from the live UI (no .rs-panel class, no ids) and fold it into the launcher.
      try {
        if (!on()) { card.remove(); return; }
        var cs = getComputedStyle(card), r = card.getBoundingClientRect();
        card.querySelectorAll("[id]").forEach(function (n) { n.removeAttribute("id"); });
        card.removeAttribute("role"); card.setAttribute("aria-hidden", "true"); card.inert = true;
        card.setAttribute("style", "position:fixed;margin:0;left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:" + r.height + "px;box-sizing:border-box;z-index:2147483646;overflow:hidden;display:flex;flex-direction:column;pointer-events:none;transform-origin:bottom right;" +
          "background:" + cs.backgroundColor + ";border:" + cs.border + ";border-radius:" + cs.borderRadius + ";box-shadow:" + cs.boxShadow + ";font-family:" + cs.fontFamily + ";font-size:" + cs.fontSize + ";line-height:" + cs.lineHeight + ";color:" + cs.color);
        card.className = "rs-leaving";
        play(card, [{ opacity: 1, transform: "none" }, { opacity: .9, transform: "translate(-3px,-6px) scale(1.01) rotate(-.6deg)", offset: .25 }, { opacity: 0, transform: "translate(14px,46px) scale(.72) rotate(3deg)" }],
          { duration: 300, easing: "cubic-bezier(.5,0,.75,0)" }, function () { card.remove(); });
      } catch (e) { try { card.remove(); } catch (e2) {} }
    }
    function hello(b) {
      if (!on() || !b) return;
      setTimeout(function () { try { b.classList.add("rs-hello"); setTimeout(function () { b.classList.remove("rs-hello"); }, 1000); } catch (e) {} }, 700);
    }
    function portScene(srcName, dstName) {
      var anim = on();
      var cube = function (k) {
        var begin = (k * 0.6).toFixed(1) + "s";
        return '<g opacity="' + (anim ? 0 : 1) + '"' + (anim ? '' : ' transform="translate(160 22)"') + '><path d="M-7 -3l7-4 7 4v8l-7 4-7-4z" fill="#fff" stroke="#1a1a1a" stroke-width="1.6" stroke-linejoin="round"/><path d="M-7 -3l7 4 7-4M0 1v8" fill="none" stroke="#1a1a1a" stroke-width="1.3"/>' +
          (anim ? '<animateMotion dur="1.8s" begin="' + begin + '" repeatCount="indefinite" path="M98 62 C140 -8 180 -8 222 62" keyPoints="0;1" keyTimes="0;1" calcMode="spline" keySplines=".45 0 .55 1"/>' +
            '<animate attributeName="opacity" dur="1.8s" begin="' + begin + '" repeatCount="indefinite" values="0;1;1;0" keyTimes="0;.12;.86;1"/>' : '') + '</g>';
      };
      var card = function (x, label, cls) {
        return '<g' + (cls ? ' class="' + cls + '"' : '') + '><path d="M' + x + ' 46c1-3 72-4 74 0s2 40 0 42-72 2-74 0-1-39 0-42z" fill="' + (cls ? '#fff' : '#f7f7f7') + '" stroke="#1a1a1a" stroke-width="2"/>' +
          '<path d="M' + (x + 12) + ' 62h50M' + (x + 12) + ' 70h38M' + (x + 12) + ' 78h44" stroke="#cfcfcf" stroke-width="3" stroke-linecap="round"/>' +
          '<text x="' + (x + 37) + '" y="104" text-anchor="middle" font-family="Verdana,Geneva,sans-serif" font-size="11" font-weight="bold" fill="#1a1a1a">' + esc(label) + '</text></g>';
      };
      return '<svg class="rs-port" viewBox="0 0 320 112" aria-hidden="true">' +
        card(22, srcName, "") + card(224, dstName, "rs-port-dst") +
        '<path class="rs-port-path" d="M98 62 C140 -8 180 -8 222 62" fill="none" stroke="#1a1a1a" stroke-width="1.8" stroke-linecap="round"/>' +
        '<path class="rs-port-spark" d="M160 46l2 5 5 2-5 2-2 5-2-5-5-2 5-2z" fill="#1a1a1a"/>' +
        '<path class="rs-port-spark s2" d="M196 14l1.4 3.4 3.4 1.4-3.4 1.4-1.4 3.4-1.4-3.4-3.4-1.4 3.4-1.4z" fill="#22c55e"/>' +
        cube(0) + (anim ? cube(1) + cube(2) : '') + '</svg>';
    }
    return { on: on, burst: burst, confetti: confetti, fly: fly, noteCta: noteCta, wake: wake, celebrate: celebrate, fold: fold, hello: hello, portScene: portScene, gulp: gulp };
  })();


  var panel = null;        // the scrollable content body of the current panel
  var currentTab = null;

  function el(tag, cls, txt) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt != null) e.textContent = txt;
    return e;
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  function reduceMotion() {
    try { return !!(window.matchMedia && matchMedia("(prefers-reduced-motion:reduce)").matches); }
    catch (e) { return false; }
  }

  // Kept apart from RS_CSS so the base look stays byte-identical: only hosts
  // marked data-pp-lift (Rezolv panels) move up, by 74px, above their save bar.
  var RS_LIFT_CSS =
    ":host([data-pp-lift]) .rs-launcher{bottom:96px}" +
    ":host([data-pp-lift]) .rs-panel{bottom:174px;max-height:min(780px,calc(100vh - 192px))}" +
    ":host([data-pp-lift]) .rs-toasts{bottom:168px}" +
    ":host([data-pp-lift][data-pp-coexist]) .rs-launcher{bottom:170px}" +
    ":host([data-pp-lift][data-pp-coexist]) .rs-panel{bottom:248px;max-height:min(780px,calc(100vh - 266px))}";
  var PP_HOST_ID = "promptport-host-v41";
  var PP_VERSION = (function () { try { return chrome.runtime.getManifest().version || "4.1.0"; } catch (e) { return "4.1.0"; } })();
  // Another PromptPort build in the same browser (4.0's host is a
  // div[id$="-studio-host"] under <body>; older ones used #promptport-host)
  // sits in the same bottom-right corner: mark our host so the CSS moves this
  // launcher above that one and the panel beside (or above) it. Re-checked
  // when <body>'s direct children change (cheap: no subtree).
  // "5.0.2" < "5.1.0" (numeric parts); a missing / unreadable version counts as not older.
  function ppVersionLess(a, b) {
    if (!a || !b) return false;
    var x = String(a).split(".").map(Number), y = String(b).split(".").map(Number);
    for (var i = 0; i < Math.max(x.length, y.length); i++) {
      var p = i < x.length ? x[i] : 0, q = i < y.length ? y[i] : 0;
      if (isNaN(p) || isNaN(q)) return false;   // not a version: never "older"
      if (p !== q) return p < q;
    }
    return false;
  }
  function ppOtherHost() {
    try {
      var kids = [].slice.call(document.body ? document.body.children : []).concat([].slice.call(document.documentElement.children));
      return kids.some(function (h) {
        if (h === UI.host || h.tagName !== "DIV") return false;
        if (/-studio-host$/.test(h.id || "") || h.id === "promptport-host") return true;
        // An OLDER build with the same host id (e.g. v5.0.x installed beside this
        // one): this newer copy moves up so the two launchers don't sit on top of
        // each other. Only the newer one moves, so two copies never both jump.
        return h.id === PP_HOST_ID && ppVersionLess(h.getAttribute("data-pp-version"), PP_VERSION);
      });
    } catch (e) { return false; }
  }
  function ppCoexistSync() {
    try { if (UI.host) UI.host.toggleAttribute("data-pp-coexist", ppOtherHost()); } catch (e) {}
  }
  function ppCoexistWatch() {
    ppCoexistSync();
    var watched = null;
    var watchBody = function () {
      if (!document.body || document.body === watched) return;
      watched = document.body;
      try { new MutationObserver(ppCoexistSync).observe(watched, { childList: true }); } catch (e) {}
      ppCoexistSync();
    };
    watchBody();
    try { new MutationObserver(function () { watchBody(); ppCoexistSync(); }).observe(document.documentElement, { childList: true }); } catch (e) {}
  }
  // Press feedback for buttons and CTAs: a quick trackpad tap or a key press is
  // too short for :active to show, so the pressed look is held for at least
  // ~120 ms, then the button springs back (rs-pop). A ripple spreads from the
  // touch point (the centre for keys). Purely visual; clicks are untouched.
  function ppWirePress(root) {
    var SEL = ".rs-btn,.rs-cta";
    var cur = null, downAt = 0;
    function usable(b) { return b && !b.disabled && b.getAttribute("aria-disabled") !== "true"; }
    function ripple(b, x, y) {
      if (reduceMotion()) return;
      try {
        var r = b.getBoundingClientRect();
        var wrap = b.querySelector(":scope > .rs-rip-wrap");
        if (!wrap) { wrap = document.createElement("span"); wrap.className = "rs-rip-wrap"; wrap.setAttribute("aria-hidden", "true"); b.insertBefore(wrap, b.firstChild); }
        var dot = document.createElement("span"); dot.className = "rs-rip";
        // the ripple layer sits inside the border: measure from the padding box
        var px = x == null ? b.clientWidth / 2 : x - r.left - b.clientLeft, py = y == null ? b.clientHeight / 2 : y - r.top - b.clientTop;
        dot.style.left = px + "px"; dot.style.top = py + "px";
        var cw = b.clientWidth, ch = b.clientHeight;
        var far = Math.max(Math.hypot(px, py), Math.hypot(cw - px, py), Math.hypot(px, ch - py), Math.hypot(cw - px, ch - py));
        dot.style.setProperty("--rs-rip-s", String(Math.ceil(far / 5) + 1));
        wrap.appendChild(dot);
        setTimeout(function () { try { dot.remove(); if (!wrap.firstChild) wrap.remove(); } catch (e) {} }, 650);
      } catch (e) {}
    }
    function press(b, x, y) {
      if (!usable(b)) return;
      if (cur && cur !== b) release(true);
      cur = b; downAt = Date.now();
      b._ppPress = (b._ppPress || 0) + 1;   // a newer press on this button voids its pending release / pop timers
      b.classList.remove("rs-pop"); b.classList.add("rs-pressed");
      ripple(b, x, y);
    }
    function release(now) {
      var b = cur; if (!b) return;
      cur = null;
      var id = b._ppPress, wait = now ? 0 : Math.max(0, 120 - (Date.now() - downAt));
      setTimeout(function () {
        if (b._ppPress !== id) return;
        b.classList.remove("rs-pressed");
        if (reduceMotion() || !b.isConnected) return;
        // rs-popped (animation:none) stays, so dropping rs-pop never replays the tile's entrance animation
        void b.offsetWidth; b.classList.add("rs-popped", "rs-pop");
        setTimeout(function () { if (b._ppPress === id) b.classList.remove("rs-pop"); }, 480);
      }, wait);
    }
    root.addEventListener("pointerdown", function (e) {
      if (e.button !== 0) return;
      var b = e.target && e.target.closest && e.target.closest(SEL);
      if (b) press(b, e.clientX, e.clientY);
    }, true);
    ["pointerup", "pointercancel"].forEach(function (ty) { root.addEventListener(ty, function () { release(false); }, true); });
    window.addEventListener("pointerup", function () { release(false); }, true);
    root.addEventListener("keydown", function (e) {
      if ((e.key !== "Enter" && e.key !== " ") || e.repeat) return;
      var b = e.target && e.target.closest && e.target.closest(SEL);
      if (b && b === e.target) { press(b, null, null); if (e.key === "Enter") release(false); }
    }, true);
    window.addEventListener("keyup", function (e) { if (e.key === " ") release(false); }, true);
    root.addEventListener("focusout", function (e) { if (cur && e.target === cur) release(false); }, true);
  }
  function ensureHost() {
    // The page took our host out (and keepHost backed off for now): every use
    // of the UI puts it back under <html>.
    if (UI.root) {
      try { if (UI.host && UI.host.parentNode !== document.documentElement && document.documentElement) document.documentElement.appendChild(UI.host); } catch (e) {}
      return UI.root;
    }
    var host = document.createElement("div");
    // A distinct id and a version mark, so this build never shares (or fights
    // over) the host of an older PromptPort installed in the same browser.
    host.id = PP_HOST_ID;
    try { host.setAttribute("data-pp-version", PP_VERSION); } catch (e) {}
    try { host.style.all = "initial"; } catch (e) {}
    var root = host.attachShadow({ mode: "closed" });   // closed: the page can't reach in via host.shadowRoot (UI.root keeps our reference)
    var st = document.createElement("style");
    st.textContent = RS_CSS + RS_LIFT_CSS;
    root.appendChild(st);
    // Rezolv voicebot panels (production + QA) have a fixed save bar along the
    // bottom (Review / Discard / Save): lift the launcher, panel and toasts
    // clear of it. Not the client panels (/client/), which show no launcher.
    try {
      if (/^panels\.(gorezolv\.com|qa\.devrezolv\.com)$/i.test(location.hostname || "") &&
          !/^\/client(?:\/|$)/.test(location.pathname || "")) host.setAttribute("data-pp-lift", "");
      // POC template editor: its Cancel / Save changes bar sits along the bottom too.
      if (isPoc()) host.setAttribute("data-pp-lift", "");
    } catch (e) {}
    // Live under <html>, not <body>: a body with transform/filter/contain would
    // otherwise become the containing block of our position:fixed UI.
    (document.documentElement || document.body).appendChild(host);
    UI.host = host; UI.root = root;
    keepHost(host);
    syncZoom();
    window.addEventListener("resize", syncZoom);
    // A page zoom set on <html> without a resize (style / class change) too.
    try { new MutationObserver(syncZoom).observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] }); } catch (e) {}
    ppCoexistWatch();
    ppWirePress(root);
    root.addEventListener("pointerdown", function (e) {
      try {
        var t = e.target && e.target.closest && e.target.closest(".rs-btn,.rs-cta,.rs-tab,.rs-launcher,.rs-check,.rs-linkic,.rs-dropzone,.rs-textbtn,.rs-x,.rs-choice");
        if (!t || t.disabled || t.getAttribute("aria-disabled") === "true") return;
        if (t.classList.contains("rs-cta")) FX.noteCta(t);
        FX.burst(e.clientX, e.clientY, null, t.classList.contains("rs-cta") || t.classList.contains("rs-btn-primary") ? 11 : 8);
      } catch (err) {}
    }, true);
    // Busy lock: controls drawn while a job runs are disabled too, and a click /
    // drop that still reaches one is stopped with a short explanation.
    try {
      new MutationObserver(function () { if (_ppBusy) ppPaintBusy(); }).observe(root, { childList: true, subtree: true });
    } catch (e) {}
    function busyStop(e) {
      if (!_ppBusy) return;
      // A file dragged onto the panel while busy is refused anywhere in it (and
      // never falls through to the browser, which would open it and leave the page).
      if (e.type === "dragover") { e.preventDefault(); e.stopPropagation(); try { e.dataTransfer.dropEffect = "none"; } catch (x) {} return; }
      if (e.type === "drop") { e.preventDefault(); e.stopPropagation(); toast(ppBusyText(), null, "info"); return; }
      var t = e.target && e.target.closest && e.target.closest("[data-pp-busy]");
      if (!t) return;
      e.preventDefault(); e.stopPropagation();
      toast(ppBusyText(), null, "info");
    }
    ["click", "drop", "dragover"].forEach(function (ty) { root.addEventListener(ty, busyStop, true); });
    return root;
  }

  // Put the host back under <html> if the page removes or moves it. Bounded, so
  // we never fight another script forever: only a removal that comes right
  // after our own re-append (a script fighting us) counts, and after 50 of those
  // in a row we back off for a while and then try once more. A page that just
  // removes it now and then (e.g. on a route change) never uses the budget up.
  var KEEP_FIGHT_MS = 250, KEEP_MAX = 50, KEEP_BACKOFF_MS = 30000;
  function keepHost(host) {
    try {
      var n = 0, lastPut = 0, backoff = null;
      var put = function () {
        var de = document.documentElement;
        if (!de || host.parentNode === de) return;
        lastPut = Date.now(); de.appendChild(host);
      };
      new MutationObserver(function () {
        var de = document.documentElement;
        if (!de || host.parentNode === de) return;
        if (Date.now() - lastPut > KEEP_FIGHT_MS) n = 0;   // not a fight: a fresh budget
        if (n >= KEEP_MAX) {
          if (!backoff) backoff = setTimeout(function () { backoff = null; n = 0; put(); }, KEEP_BACKOFF_MS);
          return;
        }
        n++; put();
      }).observe(document.documentElement, { childList: true });
    } catch (e) {}
  }
  // Undo a page-level CSS zoom on <html> so the panel keeps its size and stays on-screen.
  function syncZoom() {
    try {
      if (!UI.host) return;
      var z = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
      var want = z > 0 && Math.abs(z - 1) > 0.001 ? String(1 / z) : "";
      if (UI.host.style.zoom !== want) UI.host.style.zoom = want;
    } catch (e) {}
  }

  // Launcher pill (formerly the FAB).
  // The launcher tucks itself into the right wall after a spell of inactivity,
  // leaving a small pulsing sliver. Clicking the sliver brings it out and opens the panel.
  var _tuckTimer = null;
  var TUCK_MS = 7000;
  function tuckLauncher() {
    if (UI.launcher && !UI.card) UI.launcher.classList.add("rs-tucked");
  }
  // The idle countdown never tucks it away from under keyboard focus or a resting mouse.
  function autoTuck() {
    try { if (UI.launcher && ((UI.root.activeElement === UI.launcher && UI.launcher.matches(":focus-visible")) || UI.launcher.matches(":hover"))) return; } catch (e) {}
    tuckLauncher();
  }
  function untuckLauncher() {
    if (UI.launcher) UI.launcher.classList.remove("rs-tucked");
  }
  function resetTuckTimer() {
    clearTimeout(_tuckTimer);
    _tuckTimer = setTimeout(autoTuck, TUCK_MS);
  }

  // ---- only inside the dashboard app -------------------------------------
  // On the 2-field panel host the scripts load on every page of the host (so
  // in-app navigation into /voicebot/ still has them), but the launcher and
  // panel exist only inside the app (PPHost.inApp). Captures are not gated.
  function ppInApp() {
    try { return !(window.PPHost && typeof window.PPHost.inApp === "function") || !!window.PPHost.inApp(); } catch (e) { return true; }
  }
  // Toolbar switches (settings.js): a tool works only when PromptPort and its own switch are on.
  function ppOn(tool) { try { return !!(window.PPSettings && window.PPSettings.has(tool)); } catch (e) { return false; } }
  // Magic Port counts only where it exists (not on the POC sites).
  function ppPanelOn() { return ppOn("prompt") || (ppOn("magic") && !!window.MagicPort); }
  function ppOffText(name) { return name + " is turned off. Click the PromptPort icon in Chrome's toolbar and turn on " + name + " to use this file."; }
  function ppShowHost(on) {
    try {
      if (!UI.host) return;
      if (on) UI.host.style.removeProperty("display"); else UI.host.style.setProperty("display", "none", "important");
    } catch (e) {}
  }
  // Re-checked on in-app navigation: show the launcher inside the app, hide it
  // (and close the panel) outside. Never while a Magic Port run drives the page.
  var _appPath = null;
  function ppAppCheck() {
    var p = location.pathname;
    if (p === _appPath || _mpRun) return;
    _appPath = p;
    if (ppInApp() && ppPanelOn()) { ensureUI(); ppShowHost(true); }
    else { if (UI.card) closePanel(); ppShowHost(false); }
  }

  function ensureUI() {
    // _swAfterTask: a task finished after its switch went off — its report still shows.
    if ((!ppInApp() || !ppPanelOn()) && !_mpRun && !_swAfterTask) { ppShowHost(false); return; }
    var root = ensureHost();
    // The page took our host out (and keepHost gave up for now): put it back.
    try { if (UI.host && !UI.host.isConnected && document.documentElement) document.documentElement.appendChild(UI.host); } catch (e) {}
    if (UI.launcher) return;
    var b = el("button", "rs-launcher");
    b.innerHTML = IC.star + '<span class="rs-badge"></span><span class="rs-ver" aria-hidden="true">' + esc("v" + PP_VERSION) + '</span>';
    b.title = "PromptPort v" + PP_VERSION;
    b.setAttribute("aria-label", "PromptPort v" + PP_VERSION);
    b.setAttribute("aria-expanded", "false");
    UI.badge = b.querySelector(".rs-badge");
    var lastPtr = "", ptrAt = 0, kbDown = false;
    b.addEventListener("pointerdown", function (e) { lastPtr = e.pointerType || ""; ptrAt = Date.now(); });
    b.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") kbDown = true;
      else if (b.classList.contains("rs-tucked")) { untuckLauncher(); clearTimeout(_tuckTimer); }   // any key while focused brings it out
    });
    b.addEventListener("click", function (e) {
      var ptr = e.pointerType || lastPtr, kb = kbDown; lastPtr = ""; kbDown = false;
      // A click on the tucked sliver slides the pill out AND opens the panel in
      // one go (it used to need a second click, which often landed on the page).
      if (b.classList.contains("rs-tucked")) untuckLauncher();
      if (UI.card) closePanel(e.detail === 0);
      else {
        openPanel();
        if (e.detail === 0) setTimeout(function () { var a = UI.card && UI.card.querySelector(".rs-tab.active"); if (a) a.focus(); }, 0);
      }
      resetTuckTimer();
    });
    // Hovering or focusing keeps it out; the idle countdown restarts on leave.
    b.addEventListener("mouseenter", function () { clearTimeout(_tuckTimer); });
    b.addEventListener("mouseleave", function () { resetTuckTimer(); });
    b.addEventListener("focus", function () { if (Date.now() - ptrAt > 500) untuckLauncher(); clearTimeout(_tuckTimer); });   // a press focuses it too: the click decides then
    b.addEventListener("blur", function () { kbDown = false; if (!b.matches(":hover")) resetTuckTimer(); });
    root.appendChild(b);
    UI.launcher = b;
    wireEscape(root);
    // The toast live region exists before its first message, so it is announced.
    if (!root.querySelector(".rs-toasts")) { var tw = el("div", "rs-toasts"); tw.setAttribute("role", "status"); tw.setAttribute("aria-live", "polite"); root.appendChild(tw); }
    FX.hello(b);
    resetTuckTimer(); // start the 7s countdown; it tucks if left idle
    mpInterruptNotice();   // a migration on this bot was cut off by a reload / login redirect
  }

  // Escape closes the panel and returns focus to the launcher — from anywhere in
  // the panel, and also when focus fell to the page's <body> from the panel
  // (e.g. a control vanished). Keys typed in the page's own inputs/editors are
  // never touched.
  function wireEscape(root) {
    var fromPanel = false;
    root.addEventListener("focusin", function () { fromPanel = true; });
    root.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || !UI.card || e.defaultPrevented) return;
      e.preventDefault(); e.stopPropagation(); if (!mpAckBlocks()) closePanel(true);
    });
    document.addEventListener("focusin", function (e) { if (e.target !== UI.host && e.isTrusted) fromPanel = false; }, true);
    document.addEventListener("pointerdown", function (e) { if (e.target !== UI.host && e.isTrusted) { fromPanel = false; _pageInputAt = Date.now(); } }, true);
    document.addEventListener("keydown", function (e) { if (e.target !== UI.host && e.isTrusted) _pageInputAt = Date.now(); }, true);
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || !UI.card || e.defaultPrevented || !fromPanel) return;
      if (e.target !== document.body && e.target !== document.documentElement) return;
      e.preventDefault(); if (!mpAckBlocks()) closePanel(true);
    });
  }

  function updateBadge(n, total) {
    if (UI.badge && total != null) {
      UI.badge.textContent = n + "/" + total; UI.badge.title = n + " of " + total + " sections found on this page";
      if (UI.launcher) UI.launcher.setAttribute("aria-label", "PromptPort — " + n + " of " + total + " sections found on this page");
    }
  }

  // The current card's Resize/Mutation observers: disconnected when the card is
  // swapped for a new one or the panel closes (else each repaint adds more).
  var _shellObs = [];
  function dropShellObservers() {
    var o = _shellObs; _shellObs = [];
    o.forEach(function (x) { try { x.disconnect(); } catch (e) {} });
  }
  // Build the panel shell (header row + tabs) and return its scrollable body.
  // Header row: lock + "runs in your browser" · author links (after an action
  // finishes) · close. No product name or logo.
  function shell(active) {
    var root = ensureHost();
    syncZoom();
    var wasOpen = !!(UI.card && UI.card.parentNode);
    var tabChanged = !wasOpen || currentTab !== active;
    var TAB_ORDER = ["export", "import", "find"];
    var prevIdx = wasOpen ? TAB_ORDER.indexOf(currentTab) : -1, newIdx = TAB_ORDER.indexOf(active);
    if (currentTab === "find" && active !== "find") clearHighlights();   // leaving Find: take its highlights off the page
    // Remember what had focus so the repaint can put it back (else it drops to <body>).
    var fEl = wasOpen && root.activeElement && UI.card.contains(root.activeElement) ? root.activeElement : null;
    var fWas = fEl ? (fEl === UI._fbEl && UI._fbWant) || { tag: fEl.tagName, name: focusName(fEl), tab: fEl.classList.contains("rs-tab") } : null;
    if (wasOpen) UI.card.parentNode.removeChild(UI.card);
    dropShellObservers();   // the old card's observers go with it
    var card = el("div", "rs-panel " + (wasOpen ? "rs-swap" : "rs-enter") + (wasOpen && tabChanged && prevIdx >= 0 && newIdx >= 0 ? (newIdx > prevIdx ? " rs-dir-r" : " rs-dir-l") : "")); UI.card = card;
    card.setAttribute("role", "dialog"); card.setAttribute("aria-label", "PromptPort v" + PP_VERSION);
    if (UI.launcher) UI.launcher.setAttribute("aria-expanded", "true");

    var top = el("div", "rs-top");
    var head = el("div", "rs-phead");
    var trust = el("div", "rs-trust");
    trust.innerHTML = IC.lock + '<span class="rs-trust-t">runs in your browser</span>';
    trust.title = "Runs in your browser — nothing is sent anywhere";
    head.appendChild(trust);

    var nav = el("nav", "rs-links"); nav.setAttribute("aria-label", "Author links");
    AUTHOR_LINKS.forEach(function (L) {
      var a = el("a", "rs-linkic"); a.href = L.href; a.target = "_blank"; a.rel = "noopener noreferrer";
      a.title = L.name; a.setAttribute("aria-label", L.name + " (opens in a new tab)");
      a.innerHTML = IC[L.ic];
      nav.appendChild(a);
    });
    nav.hidden = !_linksOn; UI.links = nav;
    head.appendChild(nav);

    var x = el("button", "rs-x"); x.innerHTML = IC.x; x.title = "Close"; x.setAttribute("aria-label", "Close");
    x.addEventListener("click", function () { if (!mpAckBlocks()) closePanel(); }); head.appendChild(x);

    var tabs = el("div", "rs-tabs"); tabs.setAttribute("role", "tablist"); tabs.setAttribute("aria-label", "Sections");
    var TABS = [["export", "Export", openPanel], ["import", "Import", renderImportHome]];
    if (ppOn("prompt")) TABS.push(["find", "Find", renderFindReplace]);
    function activate(i, kb, clicked) {
      if (TABS[i][0] !== currentTab && mpAckBlocks()) return;
      // Pressing the Find tab while on it keeps the screen (a replace result and its Undo / Save stay).
      if (TABS[i][0] === "find" && currentTab === "find" && UI.card && UI.card.isConnected) {
        if (kb) { var fa = UI.card.querySelector(".rs-tab.active"); if (fa) fa.focus(); }
        return;
      }
      // Clicking the Import tab while already on it starts over at the drop zone
      // (a kept review / Magic Port confirm is shown again when coming back from another tab).
      if (clicked && TABS[i][0] === "import" && currentTab === "import") { _pendingReview = null; _pendingMpConfirm = null; }
      UI._kbTab = !!kb;
      TABS[i][2]();
      if (kb) setTimeout(function () { var a = UI.card && UI.card.querySelector(".rs-tab.active"); if (a) a.focus(); }, 0);
      if (kb) setTimeout(function () { UI._kbTab = false; }, 120);
      else UI._kbTab = false;
    }
    TABS.forEach(function (t, i) {
        var on = t[0] === active;
        var sliding = on && wasOpen && tabChanged && prevIdx >= 0;
        var b = el("button", "rs-tab" + (on ? " active" + (sliding ? " rs-slide" : (tabChanged ? " rs-fresh" : "")) : ""), t[1]);
        if (sliding) b.style.setProperty("--rs-from", (((prevIdx - i) / 0.6) * 100).toFixed(1) + "%");
        b.id = "rs-tab-" + t[0];
        b.setAttribute("role", "tab"); b.setAttribute("aria-selected", on ? "true" : "false");
        b.setAttribute("aria-controls", "rs-tabpanel"); b.tabIndex = on ? 0 : -1;
        b.addEventListener("click", function (e) { activate(i, e.detail === 0, true); });
        b.addEventListener("keydown", function (e) {
          var n = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[e.key];
          if (n == null) return;
          e.preventDefault();
          activate((n + TABS.length) % TABS.length, true);
        });
        tabs.appendChild(b);
      });

    top.appendChild(head); top.appendChild(tabs);
    if (ppOrphaned()) {
      // Reloaded / updated extension: this page still runs the old copy.
      var orphan = el("div", "rs-note rs-orphan", PP_ORPHAN_TEXT);
      orphan.setAttribute("role", "alert");
      top.appendChild(orphan);
    }
    var body = el("div", "rs-body"); panel = body;
    body.id = "rs-tabpanel"; body.setAttribute("role", "tabpanel"); body.setAttribute("aria-labelledby", "rs-tab-" + active);
    var foot = el("div", "rs-foot"); UI.foot = foot;   // sticky actions (hidden when empty)
    card.appendChild(top); card.appendChild(body); card.appendChild(foot);
    // Short windows scroll the whole panel with the footer pinned: keep focused or
    // scrolled-to items clear of it, and unpin a footer that would fill most of the panel.
    try {
      var footRO = new ResizeObserver(function () {
        var big = foot.offsetHeight > card.clientHeight * 0.7;
        card.classList.toggle("rs-foot-free", big);
        card.style.scrollPaddingBottom = big ? "" : foot.offsetHeight + "px";
      });
      footRO.observe(foot); footRO.observe(card);
      _shellObs.push(footRO);
    } catch (e) {}
    // Fade the body's bottom edge while more content sits below it, so a cut-off line reads as "scroll".
    function moreHint() { body.classList.toggle("rs-more", body.scrollHeight - body.scrollTop - body.clientHeight > 2); }
    try {
      body.addEventListener("scroll", moreHint, { passive: true }); body.addEventListener("animationend", moreHint);
      var moreMO = new MutationObserver(moreHint), moreRO = new ResizeObserver(moreHint);
      _shellObs.push(moreMO, moreRO);
      moreMO.observe(body, { childList: true, subtree: true, characterData: true });
      moreRO.observe(body);
    } catch (e) {}
    root.appendChild(card);
    currentTab = active;
    if (fWas) Promise.resolve().then(function () { restoreFocus(card, fWas); });   // after the caller has filled the body
    return body;
  }
  // Reading the page clicks its own buttons/editors, which pulls focus out of the
  // panel. If focus was in the panel when the read began and the user hasn't
  // touched the page since, put it back afterwards.
  var _pageInputAt = 0;
  function focusKeeper() {
    var a = UI.root && UI.root.activeElement, card = UI.card;
    if (!a || !card || !card.contains(a)) return function () {};
    var was = (a === UI._fbEl && UI._fbWant) || { tag: a.tagName, name: focusName(a), tab: a.classList.contains("rs-tab") }, t0 = Date.now();
    return function () {
      if (_pageInputAt >= t0 || !UI.card || document.activeElement === UI.host) return;
      if (a !== UI._fbEl && a.isConnected && UI.card.contains(a) && !a.disabled) { try { a.focus({ preventScroll: true }); } catch (e) {} }
      else restoreFocus(UI.card, was, true);
    };
  }
  // The "Not imported" report is on screen and not yet acknowledged: ✕, Escape
  // and tab switches point at the acknowledgement instead of leaving it. (The
  // launcher still hides the panel; the report then waits on the Import tab.)
  function mpAckBlocks() {
    var pm = _pendingMp;
    if (!(pm && pm.ack === false && pm.nagEl && UI.card && UI.card.contains(pm.nagEl))) return false;
    try { pm.nagEl.click(); } catch (e) {}
    return true;
  }
  function focusName(e) { return ((e.getAttribute && e.getAttribute("aria-label")) || e.textContent || "").replace(/\s+/g, " ").trim(); }
  // Put focus back inside a freshly painted card: the same control (by tag +
  // name) if it is still there, else the screen's heading, else its first control.
  function restoreFocus(card, was, force) {
    if (UI.card !== card || !card.isConnected) return;
    var a = UI.root.activeElement;
    if (a && card.contains(a) && a !== UI._fbEl) return;   // the screen already placed focus itself
    if (!force && document.activeElement && document.activeElement !== document.body && document.activeElement !== UI.host) return;   // the user moved on to the page
    var sel = "button:not([disabled]),a[href],input:not([disabled]),select,textarea,summary,[tabindex]:not([tabindex='-1'])";
    var vis = function (e) { return e.getClientRects().length && !e.closest("[hidden]"); };
    var all = [].slice.call(card.querySelectorAll(sel)).filter(vis);
    var t = was.tab ? card.querySelector(".rs-tab.active") : null;
    if (!t) t = all.filter(function (e) { return e.tagName === was.tag && focusName(e) === was.name && was.name; })[0];
    if (!t) {
      var body = card.querySelector(".rs-body");
      t = body && body.querySelector(".rs-donehead-t,.rs-callout-h,h1,h2,h3");
      if (t && !vis(t)) t = null;
      if (t && t.tabIndex < 0 && !t.hasAttribute("tabindex")) t.tabIndex = -1;
    }
    var exact = !!t && !was.tab && focusName(t) === was.name;
    if (!t) t = all.filter(function (e) { return !e.closest(".rs-top"); })[0] || card.querySelector(".rs-tab.active");
    try { if (t) t.focus({ preventScroll: true }); } catch (e) {}
    // A stand-in (e.g. the control was disabled mid-read): go back to the real one on the next repaint.
    UI._fbEl = exact || was.tab ? null : t; UI._fbWant = exact || was.tab ? null : was;
  }

  function clearBody() {
    var fEl = UI.card && UI.root.activeElement && UI.card.contains(UI.root.activeElement) && (!UI.root.activeElement.closest(".rs-top") || UI.root.activeElement === UI._fbEl) ? UI.root.activeElement : null;
    if (fEl) { var fWas = (fEl === UI._fbEl && UI._fbWant) || { tag: fEl.tagName, name: focusName(fEl), tab: false }, card = UI.card; Promise.resolve().then(function () { restoreFocus(card, fWas); }); }
    if (panel) panel.innerHTML = "";
    if (UI.foot) {
      var keep = UI.foot.querySelector(".rs-inline-toast");   // a message still on screen survives a repaint
      UI.foot.innerHTML = "";
      if (keep) UI.foot.appendChild(keep);
    }
    return panel;
  }
  function footer() { return UI.foot || panel; }

  function closePanel(returnFocus) {
    var hadFocus = !!(UI.card && UI.root && UI.root.activeElement && UI.card.contains(UI.root.activeElement));
    clearHighlights();   // Find highlights never outlive the panel
    if (UI.card && _pendingMp && _pendingMp.ack === false && currentTab === "import") toast("The “Not imported” list is kept — open Import to review it.", null, "info");
    if (UI.card && UI.card.parentNode) FX.fold(UI.card);
    dropShellObservers();
    UI.card = null; panel = null; currentTab = null; UI.links = null;
    if (UI.launcher) UI.launcher.setAttribute("aria-expanded", "false");
    if ((returnFocus === true || hadFocus) && UI.launcher) { try { UI.launcher.focus(); } catch (e) {} }
    resetTuckTimer(); // panel closed → begin the idle countdown to tuck away
  }

  // Animated count-up for the character totals.
  function countUp(elm) {
    var target = +(elm.getAttribute("data-n") || 0);
    if (reduceMotion()) { elm.textContent = target.toLocaleString(); return; }
    var start = null, dur = 560;
    function step(ts) {
      if (start == null) start = ts;
      var p = Math.min(1, (ts - start) / dur), e = 1 - Math.pow(1 - p, 3);
      elm.textContent = Math.round(target * e).toLocaleString();
      if (p < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
    // Fallback: rAF is paused in background tabs, so guarantee the final value.
    setTimeout(function () { elm.textContent = target.toLocaleString(); }, dur + 140);
  }

  // Non-blocking toast, optional Undo callback.
  function toastKind(msg) { return /^(Couldn't|Can't|No |Nothing|Already|Clicked Save)| 0 fields /.test(String(msg)) ? "info" : "ok"; }
  var _toastSeq = 0;   // bumped per toast, so a delayed follow-up can tell it was superseded
  // Dismiss after ms; an info/error message waits while hovered or focused.
  function toastTimer(node, ms, info, done) {
    if (node._sticky) return;   // an error: stays until dismissed or replaced
    var tm = setTimeout(done, ms);
    if (!info) return;
    var stop = function () { clearTimeout(tm); }, go = function () { clearTimeout(tm); tm = setTimeout(done, 2500); };
    node.addEventListener("mouseenter", stop); node.addEventListener("focusin", stop);
    node.addEventListener("mouseleave", go); node.addEventListener("focusout", go);
  }
  // kind "error": looks like "info" but never auto-hides — it stays until its
  // Dismiss is pressed, the next toast replaces it, or the next export starts
  // (dismissErrorToasts). Success / info toasts still hide on their own.
  function stickyToast(node, sticky) {
    if (!sticky) return;
    node._sticky = true; node.classList.add("rs-toast-err");
    var x = el("button", "rs-undo rs-toast-x", "Dismiss");
    x.type = "button";
    x.style.cssText = "border:0;background:none;color:inherit;font:inherit;padding:0 2px";
    x.addEventListener("click", function () {
      var msg = "";
      try { msg = String(node.textContent || "").replace(/Dismiss$/, "").trim(); } catch (e) {}
      try { node.remove(); } catch (e) {}
      // The same error also sits in the Export status line: clear it there too.
      try {
        if (_mpErrMsg && msg && msg.indexOf(String(_mpErrMsg).trim()) !== -1) {
          var em = String(_mpErrMsg).trim(); _mpErrMsg = null;
          if (UI.root) [].slice.call(UI.root.querySelectorAll("div,p,span")).forEach(function (n) {
            if (!n.closest(".rs-toast-err") && n.children.length === 0 && String(n.textContent || "").trim() === em) n.textContent = "";
          });
        }
      } catch (e) {}
    });
    node.appendChild(x);
  }
  function dismissErrorToasts() {
    try { if (UI.root) [].slice.call(UI.root.querySelectorAll(".rs-toast-err")).forEach(function (x) { x.remove(); }); } catch (e) {}
  }
  function toast(msg, undoFn, kind) {
    _toastSeq++;
    var sticky = kind === "error";
    if (sticky) kind = "info";
    kind = kind || toastKind(msg);
    var life = kind === "info" ? 6000 : 3600;   // warnings/errors stay long enough to read
    try { if (/ZIP downloaded|Backup downloaded/.test(String(msg))) FX.fly(); } catch (e) {}
    var root = ensureHost();
    var wrap = root.querySelector(".rs-toasts");
    if (!wrap) { wrap = el("div", "rs-toasts"); wrap.setAttribute("role", "status"); wrap.setAttribute("aria-live", "polite"); root.appendChild(wrap); }
    // One message at a time — a new one replaces the last, so they never stack up over the panel.
    wrap.innerHTML = "";
    [].slice.call(root.querySelectorAll(".rs-inline-toast")).forEach(function (x) { x.remove(); });
    var room = placeToasts(wrap);
    if (!room && UI.card && UI.foot) {
      // Narrow window with the panel open: show it inside the panel's footer instead.
      var c = callout(kind === "info" ? "warn" : "ok", null, msg);
      c.classList.add("rs-inline-toast"); c.setAttribute("role", "status");
      stickyToast(c, sticky);
      UI.foot.insertBefore(c, UI.foot.firstChild);
      toastTimer(c, life, kind === "info", function () { try { c.remove(); } catch (e) {} });
      return;
    }
    var t = el("div", "rs-toast" + (kind === "info" ? " rs-toast-info" : ""));
    t.innerHTML = (kind === "info" ? IC.bang : IC.tick).replace('width="24" height="24"', 'class="rs-tic"');
    t.appendChild(el("span", null, msg));
    if (undoFn) {
      var u = el("span", "rs-undo", "Undo");
      u.addEventListener("click", function () { try { t.remove(); } catch (e) {} undoFn(); });
      t.appendChild(u);
    }
    stickyToast(t, sticky);
    wrap.appendChild(t);
    // Safety net: if it would still touch the open panel, show it inside the panel instead.
    try {
      if (UI.card && UI.foot) {
        var a = t.getBoundingClientRect(), b = UI.card.getBoundingClientRect();
        if (!(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom)) {
          wrap.innerHTML = "";
          var c2 = callout(kind === "info" ? "warn" : "ok", null, msg);
          c2.classList.add("rs-inline-toast"); c2.setAttribute("role", "status");
          stickyToast(c2, sticky);
          UI.foot.insertBefore(c2, UI.foot.firstChild);
          toastTimer(c2, life, kind === "info", function () { try { c2.remove(); } catch (e) {} });
          return;
        }
      }
    } catch (e) {}
    toastTimer(t, life, kind === "info", function () {
      t.style.transition = "opacity .3s,transform .3s";
      t.style.opacity = "0"; t.style.transform = "translateX(20px)";
      setTimeout(function () { try { t.remove(); } catch (e) {} }, 320);
    });
  }

  // Toasts sit to the LEFT of the launcher pill, bottom-aligned with it, so they
  // never cover the panel's action buttons. On a very narrow window they fall
  // back to the top-right corner.
  // Returns true when there's room beside the launcher (bottom-aligned with it,
  // below the panel); false means "show it somewhere else".
  function placeToasts(wrap) {
    try {
      var L = UI.launcher && UI.launcher.getBoundingClientRect();
      var W = window.innerWidth, Hh = window.innerHeight;
      if (L && L.width && L.left - 22 >= 300) {
        wrap.style.right = Math.round(W - L.left + 10) + "px";
        wrap.style.bottom = Math.round(Hh - L.bottom) + "px";
        wrap.style.top = "auto";
        // Never wider than the space under the open panel (it shouldn't poke out past its left edge).
        var cap = Math.min(420, Math.round(L.left - 22)), P = UI.card && UI.card.getBoundingClientRect();
        if (P && P.width && L.left - 10 - P.left >= 220) cap = Math.min(cap, Math.round(L.left - 10 - P.left));
        wrap.style.maxWidth = cap + "px";
        return true;
      }
      if (!UI.card && L && L.width) {
        // Panel closed on a narrow window: just above the launcher.
        wrap.style.right = "16px"; wrap.style.top = "auto";
        wrap.style.bottom = Math.round(Hh - L.top + 10) + "px";
        wrap.style.maxWidth = "calc(100vw - 32px)";
        return true;
      }
      return false;
    } catch (e) { return true; }
  }

  // Open a file picker that accepts BOTH .zip and .md, routing by extension.
  function openAnyImportPicker() {
    pickFile(".zip,.md,.markdown,.txt,.csv,.json,application/zip,text/markdown,text/plain,text/csv,application/json", handleImportFile);
  }

  // Import tab home: ONE affordance — a click-or-drop zone for .zip or .md.
  function renderImportHome() {
    ++opGen; // supersede any in-flight Export collect so it can't re-render over this tab
    if (_mpRun) { _mpRun.paint(); return; }   // a migration is running: show its progress, not the drop zone
    if (_pendingMp) { var pm = _pendingMp.out; _pendingMp = null; renderMagicPortResults(pm); return; }
    var cut = mpInterruptedHere();
    if (cut) { _mpCut = null; mpRunClear(); renderMagicPortResults(mpInterruptedOut(cut)); return; }
    if (_pendingResults) { var pr = _pendingResults; _pendingResults = null; renderImportResults(pr.results, pr.opts); return; }
    if (_pendingMpConfirm) { renderMagicPortConfirm(_pendingMpConfirm.config, _pendingMpConfirm.buf); return; }
    if (_pendingReview) { var rv = _pendingReview; renderImportPlan(rv.plan, rv.curMap, rv.src, rv.ropts, rv); return; }
    var body = shell("import");
    var dz = el("button", "rs-dropzone");
    dz.type = "button";
    // Only the file types of the tools that are on (toolbar switches).
    var kinds = ppOn("prompt") ? ".zip or .md" : ".zip";
    dz.setAttribute("aria-label", "Choose a " + kinds + " file to import");
    dz.innerHTML = IC.tray + '<span class="rs-dz-title">Drop a ' + kinds + ' here</span>' +
      '<span class="rs-dz-sub">or click to choose a file</span>';
    dz.addEventListener("click", openAnyImportPicker);
    dz.addEventListener("dragover", function (e) { e.preventDefault(); dz.classList.add("over"); });
    dz.addEventListener("dragleave", function () { dz.classList.remove("over"); });
    dz.addEventListener("drop", function (e) {
      e.preventDefault(); dz.classList.remove("over");
      var fl = e.dataTransfer && e.dataTransfer.files;
      if (fl && fl.length > 1) {
        ++opGen; setLinks(false);
        renderImportPlan({ error: "Drop one file at a time (a .zip holds a full set)." }, null);
        return;
      }
      handleImportFile(fl && fl[0]);
    });
    body.appendChild(dz);
    var pills = el("div", "rs-pills");
    var pillList = [];
    if (ppOn("prompt")) pillList.push("5-bucket ZIP", "2-bucket ZIP", "single .md");
    if (ppOn("magic") && window.MagicPort) pillList.push("Magic Port ZIP");
    if (ppOn("keys") && !isPoc()) pillList.push("keys file");
    pillList.forEach(function (t) { pills.appendChild(el("span", "rs-pill", t)); });
    if (pillList.length) body.appendChild(pills);
    // Was "What happens to my file?" — re-purposed (Raj, 2026-12-02): downloads
    // the post-call analysis keys sample (Excel, 1 example row, type dropdown).
    var sampleRow = el("div", "rs-foot-meta");
    var sampleBtn = el("button", "rs-textbtn", "Download Sample");
    sampleBtn.type = "button";
    sampleBtn.title = "Download a sample post-call analysis keys file (Excel)";
    sampleBtn.addEventListener("click", akDownloadSample);
    sampleRow.appendChild(sampleBtn);
    // POC: keys are imported with the Output fields buttons, not here — say where the sample goes.
    if (isPoc()) {
      sampleBtn.title = "Download a sample post-call analysis keys file (Excel) — import it with Import keys under Output fields";
      sampleRow.appendChild(el("span", "rs-muted", " — keys sample, for Import keys under Output fields"));
    }
    if (ppOn("keys")) body.appendChild(sampleRow);   // the keys sample: only with Post Call Analysis on
    // The last import can still be undone after leaving its results screen.
    if (_lastBackup && !_lastBackup.undone && _lastBackup.importedKeys && _lastBackup.importedKeys.length && backupIsHere(_lastBackup)) {
      appendBackupActions(footer(), "Last import " + friendlyTime(_lastBackup.when).replace(/^at /, "at ") +
        " can still be undone — " + backupWhat() + " as they were just before it.");
    }
  }

  // Greyscale callout: kind = info | warn | ok | bad; head optional.
  function callout(kind, head, text) {
    var c = el("div", "rs-callout" + (kind === "ok" ? " ok" : kind === "bad" ? " bad" : ""));
    if (kind === "warn" || kind === "bad") c.setAttribute("data-pp-kind", kind);   // counted by Magic Port's Details line
    c.insertAdjacentHTML("afterbegin", kind === "ok" ? IC.shield : kind === "warn" ? IC.warn : kind === "bad" ? IC.err.replace(/width="24" height="24"/, 'width="20" height="20"') : IC.info);
    var t = el("div");
    if (head) t.appendChild(el("div", "rs-callout-h", head));
    if (text != null) t.appendChild(typeof text === "string" ? document.createTextNode(text) : text);
    c.appendChild(t);
    return c;
  }

  // Route a dropped/picked file by extension, reusing the existing pipelines.
  var MAX_IMPORT_BYTES = 20 * 1024 * 1024;
  var WRONG_FILE_TYPE = "That isn't a .zip, .md, .csv or .json file — choose a PromptPort export, a Markdown file, or a post-call analysis keys file.";
  // What the user sees when reading a file failed. Our own readers throw plain,
  // complete sentences ("The zip looks damaged …") — those are shown; anything
  // else (a script error) stays in the console and gets a friendly line.
  function importErrorText(err) {
    try { console.debug("[PromptPort] import failed:", err); } catch (e) {}
    var m = err && err.message ? String(err.message) : "";
    var own = err && err.constructor === Error && /^(This|The|Not a)\b/.test(m) && /\.$/.test(m) &&
      !/Cannot read|is not a function|is not defined|undefined|\[object /.test(m);
    return own ? m : "Couldn't read that file — choose a PromptPort export (.zip) or a Markdown (.md) file.";
  }
  // Text that is really a binary file (image, PDF, Office document) read as text.
  function looksBinary(txt) {
    var t = String(txt || "");
    if (t.indexOf("\u0000") !== -1) return true;
    var bad = (t.match(/\uFFFD/g) || []).length;
    return bad >= 8 || (bad > 0 && bad / t.length > 0.01);
  }
  // Decode a picked .md file's bytes. UTF-8 (with or without BOM) and UTF-16 as
  // before; a file that is not valid UTF-8 and has no NUL bytes is an "ANSI"
  // (Windows-1252 / Latin-1) text file from an older editor — decoded as such
  // instead of being refused or mangled into U+FFFD.
  function decodeImportBytes(u8) {
    var txt = window.PPUnzip && window.PPUnzip.decodeText ? window.PPUnzip.decodeText(u8) : new TextDecoder("utf-8").decode(u8);
    if (String(txt).indexOf("\uFFFD") === -1) return txt;
    try { new TextDecoder("utf-8", { fatal: true }).decode(u8); return txt; } catch (e) {}   // real U+FFFD in valid UTF-8
    if (u8.indexOf(0) !== -1) return txt;   // NUL bytes: UTF-16 or binary — leave it to looksBinary
    try {
      var ansi = new TextDecoder("windows-1252").decode(u8);
      var ctl = (ansi.match(/[\u0000-\u0008\u000B\u000E-\u001F\u007F]/g) || []).length;
      return ctl > 0 && ctl / ansi.length > 0.01 ? txt : ansi;   // many control bytes: binary, not text
    } catch (e) { return txt; }
  }
  // The "another job holds the page" toast (import, export, Replace).
  var BUSY_MSG = "Wait for the current task to finish.";
  function handleImportFile(file) {
    if (!file) return;
    if (_akBusy) { toast("A post-call analysis keys task is running — wait for it to finish.", null, "info"); return; }
    if (_mpRun) { toast("A Magic Port migration is running — wait for it to finish before importing another file.", null, "info"); return; }
    // Reading the file and the current fields drives the page: one task at a time.
    if (typeof ppLock === "function" && !ppLock("import")) { toast(BUSY_MSG, null, "info"); return; }
    var locked = true, unlock = function () { if (locked && typeof ppUnlock === "function") ppUnlock("import"); locked = false; };
    _pendingReview = null; _pendingMpConfirm = null;
    ++opGen;
    setLinks(false);   // a new activity started
    if (file.size > MAX_IMPORT_BYTES) {
      unlock();
      renderImportPlan({ error: "“" + file.name + "” is " + (Math.ceil(file.size / 1048576 * 10) / 10).toFixed(1) + " MB — too large to import (the limit is 20 MB). Prompt files are usually well under 1 MB." }, null);
      return;
    }
    var name = (file.name || "").toLowerCase();
    // POC: keys files go through the Output fields buttons (template-keys.js).
    if (isPoc() && /\.(csv|json)$/.test(name)) {
      unlock();
      renderImportPlan({ error: "On this page, post-call analysis keys are imported with Import keys under Post-call analysis → Output fields." }, null);
      return;
    }
    if (/\.(csv|json)$/.test(name) && !ppOn("keys")) { unlock(); renderImportPlan({ error: ppOffText("Post Call Analysis") }, null); return; }
    if (/\.(csv|json)$/.test(name)) {
      // a CSV or JSON here can only be a post-call analysis keys file
      var isCsv = /\.csv$/.test(name);
      (isCsv ? akReadCsvFile(file) : akReadTextFile(file)).then(function (ak) {
        unlock();
        if (ak.notKeys) { renderImportPlan({ error: isCsv ? AK_CSV_NOT_KEYS : "That .json isn't a post-call analysis keys file — use the .json or .zip from Export keys." }, null); return; }
        if (ak.error) { renderImportPlan({ error: ak.error }, null); return; }
        if (!ak.keys.length) { renderImportPlan({ error: "The file lists no post-call analysis keys." }, null); return; }
        akRunImport(ak);
      }).catch(function () { unlock(); renderImportPlan({ error: "Couldn't read the file." }, null); });
      return;
    }
    if (!/\.(zip|md|markdown|txt)$/.test(name)) {
      unlock();
      renderImportPlan({ error: isPoc() ? "That isn't a .zip or .md file — choose a PromptPort export or a Markdown file." : WRONG_FILE_TYPE }, null);
      return;
    }
    if (/\.zip$/.test(name)) {
      file.arrayBuffer().then(function (buf) {
        // Post-call analysis keys only? (post-call-analysis-keys.json) -> open the
        // analysis section and add the missing keys (akRunImport takes its own lock).
        return akPeekZip(buf).then(function (ak) {
          if (ak && ak.error) { unlock(); renderImportPlan({ error: ak.error }, null); return true; }
          if (ak && !ppOn("keys")) { unlock(); renderImportPlan({ error: ppOffText("Post Call Analysis") }, null); return true; }
          if (ak && isPoc()) { unlock(); renderImportPlan({ error: "On this page, post-call analysis keys are imported with Import keys under Post-call analysis → Output fields." }, null); return true; }
          if (ak) {
            unlock();
            if (!ak.keys.length) { renderImportPlan({ error: "The file lists no post-call analysis keys." }, null); return true; }
            akRunImport(ak);
            return true;
          }
          return false;
        }).then(function (handled) {
        if (handled) return;
        // Magic Port zip? (contains magicport.json) -> full-bot migration.
        // (PPUnzip parses the buffer once; readZipSource reuses that result.)
        return peekMagicPort(buf).then(function (mp) {
          if (mp && mp.error) { unlock(); renderImportPlan({ error: mp.error }, null); return; }
          // v5.9.4: Magic Port only migrates onto a 2-field bot. Anywhere else
          // (Ringg) a Magic Port ZIP — PromptPort's own or PromptSmith's — imports
          // its PROMPT files only, through the normal review (diff, Confirm, Undo).
          if (mp && window.MagicPort.hostPlatform() !== window.MagicPort.DASH2 && ppOn("prompt")) {
            return readZipSource(buf).then(function (src) {
              if (src && !src.error) src.notes = (src.notes || []).concat([MP_PROMPT_ONLY_NOTE]);
              return beginImport(src);
            }).then(unlock, function (e) { unlock(); throw e; });
          }
          if (mp && !ppOn("magic")) { unlock(); renderImportPlan({ error: ppOffText("Magic Port") }, null); return; }
          if (mp) { unlock(); renderMagicPortConfirm(mp.config, buf); return; }
          // otherwise the existing prompt-only import
          if (!ppOn("prompt")) { unlock(); renderImportPlan({ error: ppOffText("Main Prompt") }, null); return; }
          return readZipSource(buf).then(function (src) {
            // A Magic Port ZIP where Magic Port isn't available (the POC page):
            // only its prompt is imported — say so, as on Ringg.
            if (src && !src.error && (src.unmatched || []).some(function (n) { return /(^|[\/\\])magicport\.json$/i.test(String(n)); }))
              src.notes = (src.notes || []).concat([MP_PROMPT_ONLY_NOTE]);
            return beginImport(src);
          }).then(unlock, function (e) { unlock(); throw e; });
        });
        });
      }).catch(function (err) { unlock(); renderImportPlan({ error: importErrorText(err) }, null); });
    } else {
      // Read the bytes and decode them ourselves: a UTF-16 ("Unicode" in
      // Notepad) or BOM-prefixed UTF-8 file is text too.
      var rd = file.arrayBuffer ? file.arrayBuffer().then(function (ab) {
        return decodeImportBytes(new Uint8Array(ab));
      }) : (file.text ? file.text() : new Promise(function (res, rej) {
        var fr = new FileReader(); fr.onload = function () { res(fr.result); }; fr.onerror = rej; fr.readAsText(file);
      }));
      Promise.resolve(rd).then(function (txt) {
        txt = String(txt == null ? "" : txt).replace(/^\uFEFF/, "");
        if (!txt || !txt.trim()) { unlock(); renderImportPlan({ error: "That file was empty." }, null); return; }
        if (looksBinary(txt)) { unlock(); renderImportPlan({ error: WRONG_FILE_TYPE }, null); return; }
        // an exported keys file saved as .md / .txt: keys, not a prompt
        var akT = keysJsonIn(txt) ? akParseText(txt) : null;
        if (akT && !akT.notKeys) {
          unlock();
          if (isPoc()) { renderImportPlan({ error: "On this page, post-call analysis keys are imported with Import keys under Post-call analysis → Output fields." }, null); return; }
          if (!ppOn("keys")) { renderImportPlan({ error: ppOffText("Post Call Analysis") }, null); return; }
          if (akT.error || !akT.keys || !akT.keys.length) { renderImportPlan({ error: akT.error || "The file lists no post-call analysis keys." }, null); return; }
          akRunImport(akT); return;
        }
        if (!ppOn("prompt")) { unlock(); renderImportPlan({ error: ppOffText("Main Prompt") }, null); return; }
        return Promise.resolve(beginImport(sourceFromMd(txt, file.name))).then(unlock, unlock);
      }).catch(function () { unlock(); renderImportPlan({ error: "Couldn't read the file." }, null); });
    }
  }

  // ---- Magic Port import (full-bot migration) -----------------------------
  // Peek a zip for magicport.json; return {config, names} or null.
  async function peekMagicPort(arrayBuffer) {
    if (!window.MagicPort) return null;
    var entries;
    try { entries = await window.PPUnzip.read(arrayBuffer); } catch (e) { return null; }
    var names = [].map.call(entries, function (f) { return f.name; });
    // A magicport.json that couldn't be read (bad CRC, name too long, too big)
    // is a damaged Magic Port file — never a silent prompt-only import.
    var skippedMp = (entries.skipped || []).some(function (x) {
      var n = String((x && x.name) || ""); return /(^|[\/\\])magicport\.json(…)?$/i.test(n) && !/(^|[\/\\])__MACOSX[\/\\]/i.test(n);
    });
    if (!window.MagicPort.isMagicPortZip(names)) return skippedMp ? { error: MP_DAMAGED } : null;
    // Same test as isMagicPortZip (Windows zips may use backslashes); macOS
    // "__MACOSX/" copies are not real entries.
    var cfgEntries = [].slice.call(entries).filter(function (f) {
      var n = String(f.name);
      return /(^|[\/\\])magicport\.json$/i.test(n) && !/(^|[\/\\])__MACOSX[\/\\]/i.test(n);
    });
    // Two configs (same name twice, or in two folders): which one is meant is
    // unknown — never pick one silently.
    if (cfgEntries.length > 1) return { error: MP_AMBIGUOUS };
    var cfgEntry = cfgEntries[0];
    if (!cfgEntry) return null;
    var config;
    try { config = JSON.parse(cfgEntry.text); } catch (e) { return { error: MP_DAMAGED }; }
    if (!mpConfigShapeOk(config)) return { error: MP_DAMAGED };
    return { config: config, names: names };
  }
  var MP_DAMAGED = "This Magic Port file is damaged — export it again.";
  var MP_PROMPT_ONLY_NOTE = "This is a Magic Port file. On this page only its prompt is imported — variables, analysis, tools and webhooks are not changed.";
  var MP_AMBIGUOUS = "This file has more than one magicport.json — re-export it with Magic Port.";
  // magicport.json must have the shapes the confirm screen and the engine read:
  // objects where objects go, lists where lists go, a text bot name. (A missing
  // or null field is fine — it just means "nothing of that kind".)
  function mpConfigShapeOk(c) {
    var isObj = function (v) { return v != null && typeof v === "object" && !Array.isArray(v); };
    var objOrNone = function (v) { return v == null || isObj(v); };
    // A list's entries must be objects (or text, for the prompt file names) —
    // a null / number / nested-list entry would crash the confirm screen.
    var listOrNone = function (v, str) {
      return v == null || (Array.isArray(v) && v.every(function (x) { return str ? typeof x === "string" : isObj(x); }));
    };
    if (!isObj(c)) return false;
    if (!listOrNone(c.notes, true)) return false;   // notes: a list of text, or none
    if (!objOrNone(c.data) || !objOrNone(c.source) || !objOrNone(c.notPortable)) return false;
    var src = c.source || {}, d = c.data || {}, np = c.notPortable || {};
    if (src.botName != null && typeof src.botName !== "string") return false;
    if (!listOrNone(d.variables) || !listOrNone(d.events) || !listOrNone(d.promptFiles, true) || !listOrNone(np.nonApiTools)) return false;
    if (!objOrNone(d.customAnalysis) || !objOrNone(d.tools) || !objOrNone(d.languageVoice) || !objOrNone(d.llmStt) || !objOrNone(d.callConfig)) return false;
    if (d.customAnalysis && !listOrNone(d.customAnalysis.keys)) return false;
    if (d.tools && !["pre_call", "on_call", "post_call"].every(function (p) { return listOrNone(d.tools[p]); })) return false;
    return true;
  }

  // Analysis keys with their source type and the type they will be created as on
  // this dashboard. Types matter (a Number key written as String breaks reporting),
  // so the mapping is shown BEFORE migrating, and any key whose type cannot be
  // matched exactly is called out in a warning that cannot be collapsed away.
  function mpKeyTypeTable(keys, exact) {
    var wrap = el("div", "rs-mp-keys");
    var cap = function (t) { t = String(t == null ? "" : t).trim(); return t ? t.charAt(0).toUpperCase() + t.slice(1) : "String"; };
    // exact: the keys come from another 2-field bot, already in this
    // dashboard's types — they are created exactly as they are.
    var rows = keys.map(function (k) {
      if (exact) return { name: k.name || k.key, from: cap(k.type), to: cap(k.type), flagged: false, why: "" };
      var m = window.MagicPort.mapKeyTypeDash5ToDash2(k.type); return { name: k.name, from: cap(k.type), to: m.type, flagged: m.flagged, why: m.why }; });
    var flagged = rows.filter(function (r) { return r.flagged; });
    var tally = {}; rows.forEach(function (r) { tally[r.to] = (tally[r.to] || 0) + 1; });
    if (flagged.length) {
      wrap.appendChild(callout("warn", flagged.length + " analysis key type" + (flagged.length > 1 ? "s" : "") + " can't be matched exactly",
        flagged.map(function (r) { return r.name + ": " + r.from + " → String (" + (r.why || "no matching type") + ")"; }).join("; ") + ". Check these after migrating."));
    }
    var det = document.createElement("details"); det.className = "rs-mp-keys-d";
    if (flagged.length || rows.length <= 8) det.open = true;
    var sum = document.createElement("summary");
    sum.textContent = "Analysis keys & types (" + rows.length + ") — " + Object.keys(tally).map(function (t) { return tally[t] + " " + t; }).join(" · ");
    det.appendChild(sum);
    var tb = el("div", "rs-mp-keys-t");
    rows.forEach(function (r) {
      var line = el("div", "rs-mp-key" + (r.flagged ? " flag" : ""));
      line.appendChild(el("span", "rs-mp-key-n", r.name));
      var changed = r.from.toLowerCase() !== r.to.toLowerCase();
      line.appendChild(el("span", "rs-mp-key-t", changed ? (r.from + " → " + r.to) : r.to));
      tb.appendChild(line);
    });
    det.appendChild(tb); wrap.appendChild(det);
    return wrap;
  }

  // A red consent block (checkbox + message). Returns { wrap, checkbox }.
  function mpConsentBlock(innerHtml) {
    var wrap = el("div", "rs-callout rs-mp-consent");
    var cb = document.createElement("input");
    cb.type = "checkbox"; cb.className = "rs-mp-consent-cb";
    cb.checked = false; // never pre-ticked: the user must tick it themselves
    var txt = el("label", "rs-mp-consent-text");
    txt.innerHTML = innerHtml;
    var id = "rs-mp-consent-" + Date.now() + "-" + Math.floor(Math.random() * 1e4);
    cb.id = id; txt.setAttribute("for", id);
    wrap.appendChild(cb); wrap.appendChild(txt);
    return { wrap: wrap, checkbox: cb };
  }

  // Wire a button so it's gated by a consent checkbox: looks disabled until
  // checked; a click while unchecked wiggles the consent block.
  // A tick / click that matters (consent, Migrate, the acknowledgement) must come
  // from the user — the panel's shadow root is open, so a script in the page
  // could otherwise tick and click for them.
  function ppTrusted(e) {
    try { return !!(e && e.isTrusted); } catch (x) { return false; }
  }
  // A page script's checkbox.click() fires a TRUSTED change event, so a tick only
  // counts when the user really pressed / tapped / keyed on the consent block
  // (the box or its label) just before it. Returns e => true for a user's tick.
  var PP_TICK_MS = 1500;
  function ppUserTick(consentEl) {
    if (!consentEl._ppTick) {
      var at = 0;
      var mark = function (e) { if (e.isTrusted) at = Date.now(); };
      ["pointerdown", "mousedown", "touchstart", "keydown"].forEach(function (ty) { consentEl.addEventListener(ty, mark, true); });
      consentEl._ppTick = function (e) { return ppTrusted(e) && at > 0 && Date.now() - at <= PP_TICK_MS; };
    }
    return consentEl._ppTick;
  }
  // proceedFn may return false: the action did not start (the button works again).
  function mpWireConsentGate(consentEl, checkbox, btn, proceedFn) {
    var wasOn = false, ticked = false;   // ticked: the box was ticked by the user
    function sync() {
      var on = checkbox.checked && ticked;
      if (on && !wasOn) {
        try { var cr = checkbox.getBoundingClientRect(); FX.burst(cr.left + cr.width / 2, cr.top + cr.height / 2, "#22c55e", 12); } catch (e) {}
        setTimeout(function () { FX.wake(btn); }, 120);
      }
      wasOn = on;
      btn.setAttribute("aria-disabled", on ? "false" : "true");
    }
    function wiggle(node) {
      try {
        node.animate(
          [{ transform: "translateX(0)" }, { transform: "translateX(-7px)" }, { transform: "translateX(7px)" },
           { transform: "translateX(-5px)" }, { transform: "translateX(5px)" }, { transform: "translateX(0)" }],
          { duration: 420, easing: "ease-in-out" });
        var ob = node.style.borderColor; node.style.borderColor = "#dc2626";
        setTimeout(function () { node.style.borderColor = ob || ""; }, 500);
      } catch (e) {}
      try { node.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (e) {}
    }
    var userTick = ppUserTick(consentEl);
    checkbox.addEventListener("change", function (e) { ticked = checkbox.checked && userTick(e); sync(); }); sync();
    var fired = false;   // a double/triple click must never start the action twice
    btn.addEventListener("click", function (e) {
      if (!(checkbox.checked && ticked)) { wiggle(consentEl); try { checkbox.focus(); } catch (x) {} return; }
      if (!ppTrusted(e)) return;
      if (fired) return;
      fired = true;
      if (proceedFn() === false) fired = false;
    });
  }

  // The host a Magic Port file was exported from (read from the file).
  function mpSourceHost(src) {
    if (!src) return "";
    if (src.host) return String(src.host);
    try { return src.url ? new URL(src.url).hostname : ""; } catch (e) { return ""; }
  }
  // 2-field dashboard hosts from manifest.json, split into production and test
  // environments (a test host has a "qa" or "dev…" label). Nothing hard-coded.
  // Read once at boot and kept: after the extension is reloaded or updated, this
  // (orphaned) script can no longer read the manifest, and the production /
  // test-environment warnings must not silently disappear.
  var _mpHostsCache = null;
  function mpDash2Hosts() {
    if (_mpHostsCache && (_mpHostsCache.prod.length || _mpHostsCache.test.length)) return _mpHostsCache;
    var hosts = [];
    try {
      var cs = chrome.runtime.getManifest().content_scripts || [];
      ((cs[2] && cs[2].matches) || []).forEach(function (m) {
        var h = (/^[^:]+:\/\/([^/]+)/.exec(m) || [])[1];
        if (h && hosts.indexOf(h) === -1) hosts.push(h.replace(/^\*\./, ""));
      });
    } catch (e) {}
    var isTest = function (h) { return h.split(".").some(function (l) { return /^(qa|dev[a-z0-9-]*|staging|test)$/i.test(l); }); };
    _mpHostsCache = { prod: hosts.filter(function (h) { return !isTest(h); }), test: hosts.filter(isTest) };
    return _mpHostsCache;
  }
  // The extension was reloaded / updated while this page stayed open: this copy
  // of the script is cut off from it ("Extension context invalidated").
  function ppOrphaned() {
    try { return !(chrome && chrome.runtime && chrome.runtime.id); } catch (e) { return true; }
  }
  var PP_ORPHAN_TEXT = "PromptPort was updated — reload this page.";
  function mpIsProductionHost(hostname) {
    var H = mpDash2Hosts(), h = String(hostname || "").toLowerCase();
    return H.prod.some(function (p) { p = p.toLowerCase(); return h === p || h.slice(-(p.length + 1)) === "." + p; });
  }
  // Tool / webhook URLs in the file that point at a test environment: "qa." or
  // a dev-environment label taken from the manifest's test hosts.
  // Label-based on the address's host name: a label that is, or starts / ends
  // with, qa / staging / stage / dev / test / uat / sandbox / preview (qa.x,
  // qa-api.x, x-staging.y), plus the dev-environment labels of the manifest's
  // test hosts. A production host that merely contains the letters (api.iqa.ai)
  // is not flagged.
  var MP_TEST_LABEL_RE = /(^|[.-])(qa|staging|stage|dev|test|uat|sandbox|preview)([.-]|$)/i;
  function mpTestEnvUrls(d) {
    var marks = [];
    mpDash2Hosts().test.forEach(function (h) {
      h.split(".").forEach(function (l) { if (/^dev[a-z0-9-]+$/i.test(l) && marks.indexOf(l.toLowerCase()) === -1) marks.push(l.toLowerCase()); });
    });
    function hostOf(u) {
      var m = /^[a-z][a-z0-9+.\-]*:\/\/([^\/?#]+)/i.exec(u) || /^\/*([^\/?#\s]+)/.exec(u);
      return m ? m[1].replace(/^[^@]*@/, "").replace(/:\d+$/, "").toLowerCase() : "";
    }
    // Returns one label per item ("tool fetch_due: test-environment address");
    // the full address is listed per tool / webhook on the confirm screen.
    var out = [], seen = [];
    function check(u, who) {
      u = String(u || "").trim(); if (!u) return;
      var h = hostOf(u);
      if (h && (MP_TEST_LABEL_RE.test(h) || h.split(".").some(function (l) { return marks.indexOf(l) !== -1; }))) {
        var k = who + "\n" + u; if (seen.indexOf(k) !== -1) return;
        seen.push(k); out.push(who + ": test-environment address");
      }
    }
    ["pre_call", "on_call", "post_call"].forEach(function (p) {
      ((d.tools || {})[p] || []).forEach(function (t) {
        if (!t) return;
        check(t.url || (t.raw && t.raw.config && t.raw.config.url) || (t.raw && t.raw.url), "tool " + (t.name ? String(t.name) : "(unnamed)"));
      });
    });
    (d.events || []).forEach(function (e, i) { if (e) check(e.url, "webhook " + (i + 1) + (e.name ? " (" + e.name + ")" : "")); });
    return out;
  }

  // Tool / webhook URLs on a PRODUCTION site (the registrable domain of the
  // manifest's production panel host, e.g. api.<prod-site>), without a test label.
  // Shown when migrating onto a test-environment bot: calls from a test bot
  // would reach production (live data, live credentials).
  function mpProdEnvUrls(d) {
    var sites = [];
    mpDash2Hosts().prod.forEach(function (h) { var s2 = String(h).toLowerCase().split(".").slice(-2).join("."); if (s2.indexOf(".") !== -1 && sites.indexOf(s2) === -1) sites.push(s2); });
    function hostOf(u) {
      var m = /^[a-z][a-z0-9+.\-]*:\/\/([^\/?#]+)/i.exec(u) || /^\/*([^\/?#\s]+)/.exec(u);
      return m ? m[1].replace(/^[^@]*@/, "").replace(/:\d+$/, "").toLowerCase() : "";
    }
    var out = [], seen = [];
    function check(u, who) {
      u = String(u || "").trim(); if (!u || !sites.length) return;
      var h = hostOf(u);
      if (!h || MP_TEST_LABEL_RE.test(h)) return;
      if (!sites.some(function (st) { return h === st || h.slice(-(st.length + 1)) === "." + st; })) return;
      var k = who + "\n" + u; if (seen.indexOf(k) !== -1) return;
      seen.push(k); out.push(who + " → " + h);
    }
    ["pre_call", "on_call", "post_call"].forEach(function (p) {
      ((d.tools || {})[p] || []).forEach(function (t) {
        if (!t) return;
        check(t.url || (t.raw && t.raw.config && t.raw.config.url) || (t.raw && t.raw.url), "tool " + (t.name ? String(t.name) : "(unnamed)"));
      });
    });
    (d.events || []).forEach(function (e, i) { if (e) check(e.url, "webhook " + (i + 1) + (e.name ? " (" + e.name + ")" : "")); });
    return out;
  }

  // "1 tool" / "2 tools" — one helper for every count on the Magic Port screens.
  function mpCount(n, one, many) { n = +n || 0; return n + " " + (n === 1 ? one : (many || one + "s")); }
  // ---- pre-consent preview of every tool / webhook address (H2) -------------
  // Text from the file shown on screen: bidi / zero-width format characters
  // (Unicode Cf) removed, so a planted address can't be disguised.
  var MP_CF_RE = (function () {
    try { return new RegExp("\\p{Cf}", "gu"); }
    catch (e) { return /[­؀-؅؜۝܏᠎​-‏‪-‮⁠-⁤⁦-⁯﻿￹-￻]/g; }
  })();
  function mpShow(s) { return String(s == null ? "" : s).replace(MP_CF_RE, ""); }
  // Why an address deserves a close look ([] = nothing found). Checks the address
  // as written and as the browser would read it (numeric IPv4 forms, IDN hosts).
  function mpUrlRisks(u) {
    var raw = String(u == null ? "" : u).trim(), out = [];
    if (!raw) { out.push("no address"); return out; }
    if (mpShow(raw) !== raw) out.push("hidden control characters");
    var s = mpShow(raw);
    var m = /^([a-z][a-z0-9+.\-]*):\/\/([^\/?#]*)/i.exec(s);
    // "{{base_url}}/x": the host comes from a variable — not a risk (see mpUrlInfo).
    if (!m) { if (!mpUrlTemplated(s)) out.push("not a full https:// address"); return out; }
    if (m[1].toLowerCase() !== "https") out.push("not https");
    var auth = m[2], at = auth.lastIndexOf("@");
    if (at !== -1) { out.push("user name / password in the address"); auth = auth.slice(at + 1); }
    var host = (/^\[[^\]]*\]/.exec(auth) || [auth.replace(/:[^:]*$/, "")])[0].toLowerCase().replace(/\.$/, "");
    if (/[^\x00-\x7f]/.test(host)) out.push("non-ASCII characters in the host");
    var parsed = host;
    try { parsed = new URL(s).hostname.toLowerCase().replace(/\.$/, ""); } catch (e) {}
    if (/(^|\.)xn--/i.test(host) || /(^|\.)xn--/i.test(parsed)) { if (out.indexOf("non-ASCII characters in the host") === -1) out.push("punycode (xn--) host"); }
    var h = parsed || host, v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (h === "localhost" || /\.localhost$/.test(h)) out.push("localhost");
    else if (v4) {
      var a = +v4[1], b = +v4[2];
      var priv = a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
      out.push(priv ? "private / local IP address" : "IP address instead of a host name");
    } else if (/^\[.*\]$/.test(h)) {
      var i6 = h.slice(1, -1);
      var priv6 = i6 === "::1" || i6 === "::" || /^f[cd][0-9a-f]{0,2}:/.test(i6) || /^fe[89ab][0-9a-f]?:/.test(i6) || /^::ffff:/.test(i6);
      out.push(priv6 ? "private / local IP address" : "IP address instead of a host name");
    }
    return out;
  }
  // The host part of an address is a {{variable}} / ((variable)) template: it
  // can't be checked here, only after migrating. Info, not a risk.
  var MP_TPL_RE = /\{\{[^{}]*\}\}|\(\([^()]*\)\)/;
  function mpUrlTemplated(u) {
    var s = mpShow(String(u == null ? "" : u).trim());
    var m = /^[a-z][a-z0-9+.\-]*:\/\/([^\/?#]*)/i.exec(s);
    return MP_TPL_RE.test(m ? m[1] : (/^[^\/?#]*/.exec(s) || [""])[0]);
  }
  function mpUrlInfo(u) { return mpUrlTemplated(u) ? "address set by a variable — check it after migrating" : ""; }
  var MP_PHASE_LABEL = { pre_call: "pre-call", on_call: "on-call", post_call: "post-call" };
  // One list (tools or webhooks): flagged rows always visible, the rest in a
  // collapsible box. rows = [{ label, url, sub, risks }].
  function mpAddressList(title, rows) {
    var wrap = el("div", "rs-mp-keys rs-mp-addr");
    function row(r) {
      var lr = lineRow(r.risks.length ? "!" : "•", null, r.label);
      var body = lr.querySelector(".rs-line-body");
      body.appendChild(el("div", "rs-line-sub rs-mp-url", r.url || "(no address)"));
      if (r.sub) body.appendChild(el("div", "rs-line-sub", r.sub));
      if (r.info) body.appendChild(el("div", "rs-line-sub", "ℹ " + r.info));
      if (r.risks.length) body.appendChild(el("div", "rs-line-sub rs-mp-risk", "⚠ Check: " + r.risks.join("; ")));
      return lr;
    }
    var flagged = rows.filter(function (r) { return r.risks.length; });
    var rest = rows.filter(function (r) { return !r.risks.length; });
    flagged.forEach(function (r) { wrap.appendChild(row(r)); });
    if (rest.length) {
      var det = document.createElement("details"); det.className = "rs-mp-keys-d";
      if (rows.length <= 4) det.open = true;
      var sum = document.createElement("summary");
      sum.textContent = title + " (" + rest.length + (flagged.length ? " more, no flags" : "") + ")";
      det.appendChild(sum);
      var tb = el("div", "rs-mp-keys-t");
      rest.forEach(function (r) { tb.appendChild(row(r)); });
      det.appendChild(tb); wrap.appendChild(det);
    }
    return wrap;
  }
  function mpToolRows(d) {
    var rows = [], MP = window.MagicPort || {};
    ["pre_call", "on_call", "post_call"].forEach(function (p) {
      ((d.tools || {})[p] || []).forEach(function (t) {
        if (!t) return;
        var parts = null;
        try { if (typeof MP.extractToolParts === "function") parts = MP.extractToolParts(t); } catch (e) {}
        parts = parts || { name: t.name, method: t.method, url: t.url || (t.raw && t.raw.config && t.raw.config.url) || (t.raw && t.raw.url) };
        var url = String(parts.url == null ? "" : parts.url);
        try { if (typeof MP.dash2ToolUrl === "function") { var fx = MP.dash2ToolUrl(url); if (fx && fx.added) url = String(fx.url); } } catch (e) {}
        // Key names only — never their values.
        var keys = [];
        [["headers", "header"], ["query", "query"], ["path", "path"], ["body", "body"]].forEach(function (s) {
          var ks = (parts[s[0]] || []).map(function (it) { return mpShow(it && it.key); }).filter(Boolean);
          if (ks.length) keys.push(s[1] + ": " + ks.join(", "));
        });
        rows.push({
          label: mpShow([MP_PHASE_LABEL[p] || p, parts.name ? String(parts.name) : "(unnamed)", String(parts.method || "POST").toUpperCase()].join(" · ")),
          url: mpShow(url), sub: keys.length ? "Keys — " + keys.join(" · ") : "", risks: mpUrlRisks(url), info: mpUrlInfo(url)
        });
      });
    });
    return rows;
  }
  function mpHookRows(d, srcPlatform) {
    var MP = window.MagicPort || {};
    var seenTo = {};   // Ringg → Rezolv: two webhooks that end up at one address are added once
    return (d.events || []).filter(Boolean).map(function (e, i) {
      var evs = (Array.isArray(e.events) ? e.events : []).map(mpShow).filter(Boolean);
      // The address actually written here (Ringg → Rezolv: the greenbot callback
      // becomes the voicebot webhook) — shown as "old → new" when it changes.
      var to = e.url;
      try { if (typeof MP.webhookUrlForDest === "function") to = MP.webhookUrlForDest(e.url, srcPlatform, MP.hostPlatform()); } catch (x) {}
      var swapped = to !== e.url;
      var key = "", dupOf = 0;
      try { key = typeof MP.voicebotWebhookKey === "function" ? MP.voicebotWebhookKey(to) : ""; } catch (x) {}
      var toVoicebot = !!key;
      var swapRule = false;   // does the Ringg → Rezolv swap apply to this source and this page?
      try { var cb = "https://external-gateway.gorezolv.com/api/v1/rezolv/greenbot/callback/voicebot"; swapRule = MP.webhookUrlForDest(cb, srcPlatform, MP.hostPlatform()) !== cb; } catch (x) {}
      if (toVoicebot && swapRule) {
        if (seenTo[key]) dupOf = seenTo[key]; else seenTo[key] = i + 1;
      }
      return {
        label: mpShow("Webhook " + (i + 1) + (e.name ? " · " + e.name : "") + (e.method && String(e.method).toUpperCase() !== "POST" ? " · " + String(e.method).toUpperCase() : "")),
        url: swapped ? mpShow(e.url) + " → " + mpShow(to) : mpShow(e.url),
        sub: (dupOf ? "Same address as webhook " + dupOf + " — added once. " : "") + (swapped ? "Set to the Rezolv voicebot webhook. " : "") + "Events — " + (evs.join(", ") || "(none)"),
        risks: mpUrlRisks(to), info: mpUrlInfo(to)
      };
    });
  }
  // "What to migrate": a switch per part the file has, a "Select all" on top, and
  // Tools split into Pre-call / On-call / Post-call. Returns
  // { el, skip(), skipPhases(), anyOn() }. Defaults: all on except the tool phases.
  var MP_PHASES = [["pre_call", "Pre-call"], ["on_call", "On-call"], ["post_call", "Post-call"]];
  function mpWhatToMigrate(d, toolN, srcDash2) {
    var MP = window.MagicPort || {};
    var lv = d.languageVoice || {}, ca = d.customAnalysis || {};
    var nVars = (d.variables || []).filter(function (v) { return !(v && String(v.name || "").trim().toLowerCase() === "mobile_number"); }).length;
    var nKeys = (ca.keys || []).length, nHooks = (d.events || []).length, nFiles = (d.promptFiles || []).length;
    var hasLv = Object.keys(lv).some(function (k) { return lv[k] != null && lv[k] !== ""; });
    var hasLlm = !!(d.llmStt && (d.llmStt.llm || d.llmStt.stt));
    var hasCc = !!(d.callConfig && typeof d.callConfig === "object" && Object.keys(d.callConfig).length);
    // Languages by name, primary first, then the secondary (if any).
    var langName = function (v) { try { return typeof MP.langToName === "function" ? MP.langToName(v) : String(v); } catch (e) { return String(v); } };
    var langs = [lv.primaryLanguage, lv.secondaryLanguage].filter(function (x) { return x != null && String(x).trim() !== ""; }).map(langName);
    var voiceName = lv.voice && lv.voice.name ? String(lv.voice.name) : "";
    var langSub = langs.join(", ") + (srcDash2 && voiceName ? (langs.length ? " · " : "") + "voice " + voiceName : "");
    var phN = {};
    MP_PHASES.forEach(function (p) { phN[p[0]] = ((d.tools || {})[p[0]] || []).length; });
    var rows = [
      { key: "prompt", label: "Prompt", sub: mpCount(nFiles, "file"), show: nFiles > 0, on: true },
      { key: "variables", label: "Variables", sub: String(nVars), show: nVars > 0, on: true },
      { key: "languageVoice", label: srcDash2 ? "Language and voice" : "Language", sub: langSub, show: hasLv, on: true },
      { key: "analysis", label: "Post-call analysis", sub: [nKeys ? mpCount(nKeys, "key") : "", ca.prompt ? "prompt" : ""].filter(Boolean).join(" + "), show: nKeys > 0 || !!ca.prompt, on: true },
      { key: "tools", label: "Tools", sub: "", show: toolN > 0, on: false, parent: true },
      { key: "events", label: "Webhooks", sub: String(nHooks), show: nHooks > 0, on: true },
      { key: "llmStt", label: "LLM and STT", sub: "", show: hasLlm, on: true },
      { key: "callConfig", label: "Call settings", sub: "", show: hasCc, on: true }
    ];
    var wrap = el("div", "rs-field");
    wrap.setAttribute("data-pp-wtm", "1");
    // heading line: "What to migrate" on the left, "Select all" on the right
    var head = el("div", "rs-wtm-head");
    head.appendChild(el("div", "rs-flabel", "What to migrate"));
    wrap.appendChild(head);
    var box = el("div", "rs-opts rs-wtm-list");
    var sw = {}, ph = {}, toolsSw = null, toolsSub = null;
    // a v3 checkbox row: [box] Label ........ count
    function row(label, sub, indent, into) {
      var w = el("label", "rs-box");
      var input = document.createElement("input"); input.type = "checkbox";
      var cb = el("span", "rs-cb"); cb.setAttribute("aria-hidden", "true");
      w.appendChild(input); w.appendChild(cb); w.appendChild(el("span", null, label));
      if (indent) w.style.paddingLeft = "28px";
      var c = { wrap: w, input: input };
      if (sub) { c.sub = el("span", "rs-box-sub", sub); w.appendChild(c.sub); }
      (into || box).appendChild(w);
      return c;
    }
    var all = row("Select all", "", false, head);
    all.input.setAttribute("data-pp-wtm-all", "1");
    all.wrap.classList.add("rs-wtm-all");
    rows.forEach(function (r) {
      if (!r.show) return;
      if (r.parent) {
        var t = row(r.label, " ", false);
        toolsSw = t.input; toolsSub = t.sub;
        t.input.setAttribute("data-pp-wtm-key", "tools");
        // the phases sit side by side on one indented line; a phase with no
        // tools in the file is left out (nothing to choose)
        var phRow = el("div", "rs-wtm-ph");
        box.appendChild(phRow);
        MP_PHASES.forEach(function (p) {
          var n = phN[p[0]];
          if (!n) return;
          var c2 = row(p[1] + " (" + n + ")", "", false, phRow);
          c2.input.setAttribute("data-pp-wtm-phase", p[0]);
          c2.input.checked = false;
          ph[p[0]] = c2.input;
          c2.input.addEventListener("change", paint);
        });
        t.input.addEventListener("change", function () {
          Object.keys(ph).forEach(function (k) { ph[k].checked = toolsSw.checked; });
          paint();
        });
        return;
      }
      var c = row(r.label, r.sub, false);
      c.input.checked = r.on;
      c.input.setAttribute("data-pp-wtm-key", r.key);
      sw[r.key] = c.input;
      c.input.addEventListener("change", paint);
    });
    all.input.addEventListener("change", function () {
      Object.keys(sw).forEach(function (k) { sw[k].checked = all.input.checked; });
      Object.keys(ph).forEach(function (k) { ph[k].checked = all.input.checked; });
      paint();
    });
    wrap.appendChild(box);
    var why = el("div", "rs-wtm-why");
    why.setAttribute("aria-live", "polite");
    wrap.appendChild(why);
    function on(k) { return k === "tools" ? Object.keys(ph).some(function (p) { return ph[p].checked; }) : !!(sw[k] && sw[k].checked); }
    function has(k) { return k === "tools" ? Object.keys(ph).length > 0 : !!sw[k]; }
    function allTools() { return Object.keys(ph).length > 0 && Object.keys(ph).every(function (p) { return ph[p].checked; }); }
    function paint() {
      // Tools follows its phases; Select all follows everything
      if (toolsSw) {
        var nOn = Object.keys(ph).filter(function (p) { return ph[p].checked; }).length;
        toolsSw.checked = allTools();
        toolsSw.indeterminate = nOn > 0 && !toolsSw.checked;
        var chosen = Object.keys(ph).reduce(function (n, p) { return n + (ph[p].checked ? phN[p] : 0); }, 0);
        if (toolsSub) toolsSub.textContent = chosen + " of " + toolN;
      }
      var every = Object.keys(sw).every(function (k) { return sw[k].checked; }) && (!Object.keys(ph).length || allTools());
      all.input.checked = every;
      all.input.indeterminate = !every && anyOn();
      why.textContent = "";
      var msgs = [];
      if (has("tools") && on("tools") && has("variables") && !on("variables"))
        msgs.push("Tools use variables: with Variables off, a tool that needs one fails unless this bot already has it.");
      if (has("prompt") && on("prompt") && has("tools") && !allTools())
        msgs.push("Some tools are off: the prompt's references to them show as not defined until they're added.");
      if (has("prompt") && on("prompt") && has("variables") && !on("variables"))
        msgs.push("Variables off: the prompt's references to variables show as not defined until they're added.");
      if (has("prompt") && !on("prompt"))
        msgs.push("Prompt off: if this bot's main prompt is empty, the dashboard won't save the other parts — migrate the prompt too.");
      if (!anyOn()) msgs.push("Nothing is selected — switch on at least one part to migrate.");
      msgs.forEach(function (m) { why.appendChild(lineRow("!", null, m)); });
    }
    function anyOn() { return Object.keys(sw).some(on) || on("tools"); }
    paint();
    return {
      el: wrap,
      skip: function () {
        var o = {};
        Object.keys(sw).forEach(function (k) { if (!sw[k].checked) o[k] = true; });
        if (has("tools") && !on("tools")) o.tools = true;
        return o;
      },
      skipPhases: function () { var o = {}; Object.keys(ph).forEach(function (k) { if (!ph[k].checked) o[k] = true; }); return o; },
      anyOn: anyOn
    };
  }

  // Secrets the exporter left out: config.secretsRemoved and/or placeholder values.
  function mpRemovedSecrets(config) {
    var MP = window.MagicPort || {}, ph = typeof MP.SECRET_PLACEHOLDER === "string" && MP.SECRET_PLACEHOLDER ? MP.SECRET_PLACEHOLDER : "[[PP-SECRET-REMOVED]]";
    var listed = Array.isArray(config.secretsRemoved) ? config.secretsRemoved.map(function (s) { return mpShow(typeof s === "string" ? s : JSON.stringify(s)); }).filter(Boolean) : [];
    var found = [], seen = 0;
    function walk(v, key, depth) {
      if (depth > 10 || ++seen > 20000) return;
      if (typeof v === "string") { if (v.indexOf(ph) !== -1) found.push(mpShow(key || "value")); return; }
      if (!v || typeof v !== "object") return;
      var rowKey = typeof v.key === "string" ? v.key : (typeof v.name === "string" ? v.name : "");
      Object.keys(v).forEach(function (k) { walk(v[k], Array.isArray(v) ? key : (k === "value" && rowKey ? rowKey : k), depth + 1); });
    }
    try { walk(config.data || {}, "", 0); } catch (e) {}
    var items = listed.length ? listed : found;
    return { n: listed.length || found.length, items: items };
  }
  // Engine notes that need attention BEFORE consent (newer format, items
  // skipped / dropped). Routine notes ("Added system variable…", "https://
  // added…") are left to the results screen.
  var MP_ATTN_NOTE_RE = /newer PromptPort|unsupported|not supported|skipped|dropped|ignored|won't be migrated|not ported|not migrated/i;
  function mpPreviewNotes(config, dest) {
    var r = null;
    try { r = window.MagicPort.mapForDestination(config, dest); } catch (e) { return null; }
    var notes = (r && Array.isArray(r.notes) ? r.notes : []).filter(function (n) { return typeof n === "string" && MP_ATTN_NOTE_RE.test(n); }).map(mpShow);
    if (!notes.length) return null;
    var box = el("div");
    notes.forEach(function (n) { box.appendChild(el("div", "rs-co-line", "• " + n)); });
    return callout("info", "Before you migrate — " + mpCount(notes.length, "note"), box);
  }
  // Summary + one-click "Migrate" confirmation before writing anything.
  function renderMagicPortConfirm(config, arrayBuffer) {
    ++opGen;
    _pendingMpConfirm = { config: config, buf: arrayBuffer }; _pendingReview = null;   // kept if the panel is closed (never the consent tick)
    freshPanel("Magic Port — import");
    var d = config.data || {};
    var src = config.source || {};
    var dest = window.MagicPort.hostPlatform();
    // Magic Port only writes onto a 2-field dashboard bot: say so up front
    // instead of asking for consent and failing after.
    if (dest !== window.MagicPort.DASH2) {
      panel.appendChild(callout("info", "This page can't receive a Magic Port import",
        "Magic Port imports onto a 2-field dashboard bot. Open the destination bot there and drop this file."));
      _pendingMpConfirm = null;   // nothing to confirm: "Try another file" goes back to the drop zone
      addCloseRow();
      return;
    }
    var preNotes = mpPreviewNotes(config, dest);
    var toolCount = 0; ["pre_call", "on_call", "post_call"].forEach(function (p) { toolCount += ((d.tools || {})[p] || []).length; });
    var ca0 = d.customAnalysis || {}, lv0 = d.languageVoice || {};
    var hasAny = (d.variables || []).length || (ca0.keys || []).length || ca0.prompt || (d.events || []).length || toolCount ||
      (d.promptFiles || []).length || Object.keys(lv0).some(function (k) { return lv0[k] != null && lv0[k] !== ""; }) ||
      (d.llmStt && (d.llmStt.llm || d.llmStt.stt)) || (d.callConfig && Object.keys(d.callConfig).length);
    if (!hasAny) {
      panel.appendChild(callout("info", "Nothing to migrate",
        "This Magic Port file has no prompt, variables, analysis, tools or event subscriptions in it. Export the source bot again with Magic Port."));
      if (preNotes) panel.appendChild(preNotes);
      _pendingMpConfirm = null;   // nothing to confirm: "Try another file" goes back to the drop zone
      addCloseRow();
      return;
    }
    var srcDash2 = window.MagicPort.normPlatform ? window.MagicPort.normPlatform(src.platform) === window.MagicPort.DASH2 : false;
    var srcHost = mpSourceHost(src);
    var srcLayout = window.MagicPort.layoutLabel ? window.MagicPort.layoutLabel(src.platform) : "";
    // Environments are named, never their web addresses (no site names on the UI).
    var envOf = function (h) { if (!h) return ""; return mpIsProductionHost(h) ? "production" : (/(^|\.)(qa|dev[a-z0-9-]*|staging|test)\./i.test(h + ".") ? "test environment" : ""); };
    panel.appendChild(callout("info", "Migrate a full bot onto this bot",
      "Source: " + [src.botName ? mpShow(src.botName) : "(unnamed)", srcLayout, envOf(srcHost)].filter(Boolean).join(" · ") + "." +
      " Destination: this bot" + (envOf(location.hostname) ? " · " + envOf(location.hostname) : "") + "."));
    // Safety: importing a bot onto itself would only duplicate its own items.
    var confirmBot = pageBotId();   // the bot this screen was drawn for
    var sameBot = !!(src.botId && confirmBot && String(src.botId).toLowerCase() === confirmBot);
    if (sameBot) {
      var sb = callout("bad", "This is the same bot the file came from",
        "Importing it here would add its own variables, tools and events a second time. Open a different (blank) bot to migrate onto.");
      sb.classList.add("rs-mp-samebot");
      panel.appendChild(sb);
    }
    // Environment: a test-environment address carried into production.
    if (mpIsProductionHost(location.hostname)) {
      var testUrls = mpTestEnvUrls(d);
      if (testUrls.length) {
        var tw = callout("warn", testUrls.length + " test-environment address" + (testUrls.length > 1 ? "es" : "") + " going to production",
          "These will be written as-is on this production bot — " + testUrls.map(mpShow).join("; ") + ". Change them after migrating if they should point to production.");
        tw.classList.add("rs-mp-envwarn");
        panel.appendChild(tw);
      }
    }
    // Environment: production addresses written onto a TEST bot — a test call
    // from this bot would reach production.
    if (!mpIsProductionHost(location.hostname)) {
      var prodUrls = mpProdEnvUrls(d);
      if (prodUrls.length) {
        var pw = callout("warn", prodUrls.length + " production address" + (prodUrls.length > 1 ? "es" : "") + " on this test bot",
          "Calls from this test bot will reach production: " + prodUrls.map(mpShow).join("; ") + ". Point them at the test environment after migrating if that's not intended.");
        pw.classList.add("rs-mp-envwarn");
        panel.appendChild(pw);
      }
    }
    // Environment, the other way: a production bot copied into a test environment.
    // A warning only — the user decides.
    var srcHostName = String(srcHost || "").replace(/:\d+$/, "");
    if (srcHostName && mpIsProductionHost(srcHostName) && !mpIsProductionHost(location.hostname)) {
      var pw = callout("warn", "Production bot going to a test environment",
        "This file came from a production bot. Its prompt, variables, tools, webhooks and any keys or tokens in them will be copied into this test environment. Continue only if production data belongs here.");
      pw.classList.add("rs-mp-envwarn");
      panel.appendChild(pw);
    }
    if (preNotes) panel.appendChild(preNotes);
    if (window.MagicPort.normPlatform && window.MagicPort.normPlatform(src.platform) === window.MagicPort.DASH5) {
      panel.appendChild(callout("info", null, "Moving between platforms: this configuration comes from the third-party 5-field dashboard into this 2-field dashboard."));
    }
    // Every tool / webhook address, in full, before consent (a tampered file can
    // add a tool or webhook that sends call data elsewhere).
    var toolRows = mpToolRows(d), hookRows = mpHookRows(d, src.platform);
    var risky = toolRows.concat(hookRows).filter(function (r) { return r.risks.length; });
    if (risky.length) {
      var rw = callout("warn", risky.length + " address" + (risky.length > 1 ? "es" : "") + " to check before migrating",
        risky.map(function (r) { return r.label + " → " + (r.url || "(no address)") + " (" + r.risks.join("; ") + ")"; }).join(" · ") +
        ". These tools / webhooks will send call data there. Only continue if you trust them.");
      rw.classList.add("rs-mp-addrwarn");
      panel.appendChild(rw);
    }
    var removed = mpRemovedSecrets(config);
    if (removed.n) {
      var rmList = el("div");
      rmList.appendChild(document.createTextNode("Re-enter them on the destination after migrating."));
      removed.items.forEach(function (it) { rmList.appendChild(el("div", "rs-co-line", "• " + it)); });
      panel.appendChild(callout("warn", "Secrets were left out of this file — " + mpCount(removed.n, "item"), rmList));
    }
    function line(txt) { panel.appendChild(lineRow("•", null, txt)); }
    var toolN = 0; ["pre_call", "on_call", "post_call"].forEach(function (p) { toolN += ((d.tools || {})[p] || []).length; });
    // ---- What to migrate (v5.2.0, Raj 2026-12-07) ---------------------------
    // Right after the warnings, so the choices come first; one switch per part
    // the file has (its counts replace the old summary lines); all on except
    // Tools. A part switched off is not run at all (nothing written, nothing cleared).
    var wtm = mpWhatToMigrate(d, toolN, srcDash2);
    panel.appendChild(wtm.el);
    // The details behind the switches: every address, and the key types.
    if (hookRows.length) panel.appendChild(mpAddressList("Webhooks", hookRows));
    var anKeys = (d.customAnalysis && d.customAnalysis.keys) || [];
    if (anKeys.length && dest === window.MagicPort.DASH2) panel.appendChild(mpKeyTypeTable(anKeys, srcDash2));
    if (toolRows.length) panel.appendChild(mpAddressList("Tools", toolRows));
    // Sections only a 2-field source carries.
    var pm = function (o, f) { return o ? [o.provider, o[f || "model"]].map(function (x) { return String(x || "").trim(); }).filter(Boolean).join(" · ") : ""; };
    if (d.llmStt && (d.llmStt.llm || d.llmStt.stt)) {
      line("LLM and STT — LLM: " + (pm(d.llmStt.llm) || "(not named)") + "; STT: " + (pm(d.llmStt.stt) || "(not named)"));
    }
    var lv = d.languageVoice || {};
    if (lv.voice || lv.speed != null) {
      line("Voice: " + (lv.voice ? ([lv.voice.name, lv.voice.provider, lv.voice.model].filter(Boolean).join(" · ") || "(not named)") : "(unchanged)") +
        (lv.speed != null ? " — speed " + lv.speed : ""));
    }
    if (d.callConfig && typeof d.callConfig === "object") {
      var ccN = Object.keys(d.callConfig).length;
      line("Call Config: " + mpCount(ccN, "setting"));
    }
    if (d.customAnalysis && "model" in d.customAnalysis) {
      line("Analysis model: " + (d.customAnalysis.model ? (pm(d.customAnalysis.model, "name") || pm(d.customAnalysis.model) || "(not named)") : "dashboard default"));
    }
    // Tell the user up-front what the source bot HAS that won't be migrated
    // (non-API tools: widgets/callback/whatsapp; 3rd+ languages). These are out
    // of the Magic Port scope (API cURL tools + primary/secondary language).
    var np = config.notPortable || {};
    var npTools = (np.nonApiTools || []);
    if (npTools.length) {
      panel.appendChild(callout("info", "Won't be migrated (out of scope)",
        "The source bot also has non-API/widget tools that Magic Port doesn't carry over: " +
        npTools.map(function (t) { return mpShow(t.name || "tool") + " (" + mpShow(t.toolType || "non-API") + ")"; }).join(", ") +
        ". Everything else above migrates normally."));
    }

    // ---- one screen: just "What to migrate" (Raj, 2026-12-07) --------------
    // Everything else drawn above (source, warnings, notes, address lists, key
    // types, out-of-scope note) goes into one collapsed "Details" line under the
    // switches; its label counts the warnings in it, so none is hidden silently.
    // The same-bot box stays in view (it is why Migrate is locked).
    (function () {
      var keep = function (n) { return n === wtm.el || (n.classList && n.classList.contains("rs-mp-samebot")); };
      var moved = [].slice.call(panel.children).filter(function (n) { return !keep(n); });
      if (!moved.length) return;
      var det = document.createElement("details");
      det.className = "rs-mp-keys-d rs-mp-details";
      det.style.marginTop = "12px";
      var nWarn = moved.reduce(function (n, x) {
        return n + (x.getAttribute && x.getAttribute("data-pp-kind") ? 1 : 0) + (x.querySelectorAll ? x.querySelectorAll("[data-pp-kind]").length : 0);
      }, 0);
      var sum = document.createElement("summary");
      sum.textContent = "Details" + (nWarn ? " · " + mpCount(nWarn, "warning") : "");
      sum.title = "Source, warnings, notes, every address and the key types";
      det.appendChild(sum);
      var inner = el("div");
      inner.style.padding = "4px 12px 12px";
      moved.forEach(function (n) { inner.appendChild(n); });
      det.appendChild(inner);
      panel.insertBefore(wtm.el, panel.firstChild);
      var sb = panel.querySelector(".rs-mp-samebot");
      if (sb) panel.insertBefore(sb, wtm.el);
      wtm.el.insertAdjacentElement("afterend", det);
    })();

    // ---- required consent (import OVERWRITES everything on this bot) --------
    // Kept short and pinned in the footer, right above Migrate / Cancel.
    var c = mpConsentBlock("<b>This will change this bot.</b>");
    c.wrap.classList.add("rs-mp-consent-foot");

    var foot = footer();
    foot.appendChild(c.wrap);
    var row = el("div", "rs-row");
    var go = el("button", "rs-btn rs-btn-primary", "Migrate");
    var cancel = el("button", "rs-btn rs-btn-ghost", "Cancel");
    if (sameBot) {
      // Locked outright — the consent tick does not unlock it.
      go.disabled = true;
      go.setAttribute("aria-disabled", "true");   // styled by .rs-btn[aria-disabled] (hatch + dashed steel)
      go.title = "This is the same bot the file came from — open a different bot to migrate onto.";
      c.checkbox.disabled = true;
      c.wrap.classList.add("rs-mp-consent-off");
      var lbl = c.wrap.querySelector(".rs-mp-consent-text"); if (lbl) lbl.style.cursor = "not-allowed";
    } else mpWireConsentGate(c.wrap, c.checkbox, go, function () {
      // Checked again at the click, not only when this screen was drawn: the page
      // may have moved to another bot (or onto the source bot) since.
      var botNow = pageBotId();
      if (botNow !== confirmBot || (src.botId && botNow && String(src.botId).toLowerCase() === botNow)) {
        toast(botNow !== confirmBot ? "You moved to another bot — check the details again before migrating." :
          "This is the same bot the file came from — open a different bot to migrate onto.", null, "info");
        renderMagicPortConfirm(config, arrayBuffer);
        return false;
      }
      if (_mpRun || ppBusy()) { toast(ppBusyText(), null, "info"); return false; }
      if (mpXtabHeld(pageBotId())) { toast(MP_XTAB_TEXT, null, "info"); return false; }
      go.setAttribute("aria-disabled", "true");   // styled by .rs-btn[aria-disabled] (hatch + dashed steel)
      // A failure outside the run's own guards still ends on a report, never a spinner.
      var skipNow = wtm.skip();
      if (!wtm.anyOn()) { toast("Nothing is selected under What to migrate — switch on at least one part.", null, "info"); return false; }
      runMagicPortImport(config, arrayBuffer, { skip: skipNow, skipPhases: wtm.skipPhases() }).catch(function (e) {
        try { console.debug("[PromptPort] Magic Port run failed:", e); } catch (e2) {}
        var stopped = { ok: false, results: [{ section: "run", ok: false, reason: MP_STOPPED }], notes: [], warnings: [] };
        try {
          if (UI.card && currentTab === "import") renderMagicPortResults(stopped);
          else { _pendingMp = { out: stopped }; toast("Migration stopped — open Import to review.", null, "info"); }
        } catch (e3) {}
      });
    });
    cancel.addEventListener("click", function () { _pendingMpConfirm = null; renderImportHome(); });
    row.appendChild(go); row.appendChild(cancel);
    foot.appendChild(row);
  }

  // Run the full import via the orchestrator; wire the prompt step to the
  // existing prompt pipeline (resolveImportPlan -> runImport).
  // A prompt file that is empty or only our "nothing found" placeholder comment.
  function mpEmptyPromptFile(text) {
    var t = String(text == null ? "" : text).replace(/<!--[\s\S]*?-->/g, "");
    // A collated Main Prompt made only of bucket headings is empty too.
    t = t.split(/\r?\n/).filter(function (ln) { return !/^\s{0,3}#{1,6}\s*(objective|response guidelines?|conversation (flow|script)|faqs?|main prompt|first message)\s*#*\s*$/i.test(ln); }).join("\n");
    return !t.replace(/\s+/g, "");
  }
  var MP_MOVED = "you moved to another bot";
  // The sections run() goes through for this file, in order (for "not run" rows).
  function mpPlannedSections(config, skip) {
    skip = skip || {};
    var md = {};
    try { md = (window.MagicPort.mapForDestination(config, window.MagicPort.hostPlatform()) || {}).data || {}; } catch (e) { md = (config && config.data) || {}; }
    var ls = md.llmStt;
    var hasLlmStt = !!(ls && ((ls.llm && (ls.llm.provider || ls.llm.model)) || (ls.stt && (ls.stt.provider || ls.stt.model))));
    var hasCallConfig = !!(md.callConfig && typeof md.callConfig === "object" && Object.keys(md.callConfig).length);
    var out = ["variables", "tools", "prompt", "languageVoice"];
    if (hasLlmStt) out.push("llmStt");
    if (hasCallConfig) out.push("callConfig");
    // sections left unticked under "What to migrate" never run: not "planned"
    return out.concat(["analysis", "events"]).filter(function (k) { return skip[k] !== true; }).concat(["final-save"]);
  }
  // ---- a migration's progress survives a reload / a session-expiry redirect ----
  // While a run goes, what it has done so far is kept in this tab's
  // sessionStorage (same tab, same site; nothing secret: section names, counts,
  // item names). A run that ends normally removes it. If the page is reloaded or
  // sent to the login page mid-run, the next page finds it and the Import tab
  // shows "Last migration was interrupted" with what was done.
  var MP_RUN_KEY = "promptport-v41-mp-run";
  var MP_PART = "stopped part-way — check it on the page";
  var MP_RUN_MAX_AGE = 12 * 3600 * 1000;
  // A note / warning can quote a tool or webhook URL (with a ?key= token): the
  // stored copy keeps only its host.
  function mpNoUrls(s) {
    return s.replace(/\bhttps?:\/\/[^\s"'<>]*/gi, function (u) {
      var h = u.replace(/^https?:\/\//i, "").split(/[\/?#\\]/)[0];
      return h.slice(h.lastIndexOf("@") + 1);
    });
  }
  function mpRunSave(rec) {
    try { if (rec) window.sessionStorage.setItem(MP_RUN_KEY, JSON.stringify(rec, function (k, v) { return typeof v === "string" ? mpNoUrls(v) : v; })); } catch (e) {}
  }
  function mpRunClear() {
    try { window.sessionStorage.removeItem(MP_RUN_KEY); } catch (e) {}
  }
  // The stored record, checked field by field (the page can write this storage too).
  function mpRunLoad() {
    var rec = null;
    try { rec = JSON.parse(window.sessionStorage.getItem(MP_RUN_KEY) || "null"); } catch (e) { rec = null; }
    var str = function (v, n) { return typeof v === "string" ? v.slice(0, n || 300) : ""; };
    if (!rec || typeof rec !== "object" || rec.v !== 1 || typeof rec.bot !== "string" || !Array.isArray(rec.planned) || !Array.isArray(rec.results)) return null;
    if (!(+rec.at > 0) || Date.now() - +rec.at > MP_RUN_MAX_AGE) { mpRunClear(); return null; }
    return {
      v: 1, bot: str(rec.bot, 64).toLowerCase(), at: +rec.at, src: str(rec.src, 200), reached: str(rec.reached, 40),
      planned: rec.planned.filter(function (k) { return typeof k === "string"; }).slice(0, 20).map(function (k) { return k.slice(0, 40); }),
      results: rec.results.filter(function (r) { return r && typeof r === "object" && typeof r.section === "string"; }).slice(0, 20).map(mpRunSlim)
    };
  }
  // What the report needs of a section result — short texts and counts only.
  function mpRunSlim(r) {
    var strs = function (a, n) { return Array.isArray(a) ? a.filter(function (x) { return typeof x === "string" || typeof x === "number"; }).slice(0, n).map(function (x) { return String(x).slice(0, 300); }) : []; };
    var o = { section: String(r.section).slice(0, 40), ok: r.ok === true, failedItems: strs(r.failedItems, 60) };
    if (typeof r.reason === "string" && r.reason) o.reason = r.reason.slice(0, 300);
    ["created", "alreadyPresent", "count", "actual"].forEach(function (k) { if (typeof r[k] === "number" && isFinite(r[k])) o[k] = r[k]; });
    ["warnings", "notes", "missing", "leftovers"].forEach(function (k) { var a = strs(r[k], 40); if (a.length) o[k] = a; });
    return o;
  }
  // Record one section's result (a later result for the same section replaces it).
  function mpRunStep(rec, r) {
    if (!rec || !r || typeof r !== "object" || typeof r.section !== "string") return;
    try {
      var slim = mpRunSlim(r), i;
      for (i = 0; i < rec.results.length; i++) if (rec.results[i].section === slim.section) break;
      rec.results[i] = slim;
      mpRunSave(rec);
    } catch (e) {}
  }
  // The section the page shows now, as a run step name ("" if none / not one).
  var MP_TAB_STEP = { "custom variables": "variables", "custom-variables": "variables", "tools": "tools", "prompt": "prompt",
    "language and voice": "languageVoice", "language-voice": "languageVoice", "llm and stt": "llmStt", "llm-stt": "llmStt",
    "call config": "callConfig", "call-config": "callConfig", "custom analysis": "analysis", "custom-analysis": "analysis",
    "event subscription": "events", "event-subscription": "events" };
  function mpStepOnScreen() {
    try { return MP_TAB_STEP[String(d2CurrentTopTab() || "").toLowerCase()] || ""; } catch (e) { return ""; }
  }
  // A run that was cut off, for the page now showing: the same bot, or a page
  // with no bot (the login page after a session expiry). Turned into the
  // report's shape; the stored record is removed once it is shown.
  var _mpCut = null;
  try { _mpCut = mpRunLoad(); } catch (e) { _mpCut = null; }
  function mpInterruptedHere() {
    if (_mpRun || !_mpCut) return null;
    var bot = pageBotId();
    if (bot && bot !== _mpCut.bot) return null;
    return _mpCut;
  }
  function mpInterruptedOut(rec) {
    var auth = false;
    try { auth = !!(window.MagicPortDom && window.MagicPortDom.isAuthRedirect && window.MagicPortDom.isAuthRedirect()); } catch (e) {}
    var results = rec.results.slice(), seen = {};
    results.forEach(function (r) { seen[r.section] = 1; });
    var upTo = rec.planned.indexOf(rec.reached);
    rec.planned.forEach(function (k, i) {
      if (!seen[k] && i <= upTo) results.push({ section: k, ok: false, reason: MP_PART, failedItems: [] });
    });
    return { ok: false, interrupted: true, interruptWhy: auth ? "session expired (logged out)" : "the page was reloaded or left",
      srcName: rec.src, results: results, planned: rec.planned, notes: [], warnings: [],
      backupNote: "Undo isn't available for this migration: its backup was lost when the page was left." };
  }
  function mpInterruptNotice() {
    setTimeout(function () {
      try {
        if (mpInterruptedHere() && !UI.card) toast("The last Magic Port migration was interrupted — open Import to see what was done.", null, "info");
      } catch (e) {}
    }, 1200);
  }
  // ---- one migration per bot across TABS -------------------------------------
  // _mpRun / ppLock only guard this tab. A short lease in the site's localStorage
  // (bot id + run id + time, nothing else) stops a second tab from migrating onto
  // the same bot at the same time. Renewed while the run lives; a lease left by a
  // crashed tab expires after 3 minutes. No storage → never blocks.
  var MP_XTAB_KEY = "promptport-mp-lock:", MP_XTAB_STALE = 180000;
  var _mpXtab = null;   // this tab's live lease (released on reload / close too)
  // null = no lease; undefined = storage can't be read (then the lock never blocks)
  function mpXtabRead(k) {
    var raw;
    try { raw = localStorage.getItem(k); } catch (e) { return undefined; }   // storage blocked
    try { var v = JSON.parse(raw || "null"); return v && typeof v === "object" ? v : null; } catch (e) { return null; }   // garbage → overwritten
  }
  function mpXtabLive(cur) {
    var age = cur ? Date.now() - (+cur.at || 0) : NaN;
    return !!cur && typeof cur.id === "string" && !!cur.id && isFinite(age) && age >= -5000 && age < MP_XTAB_STALE;
  }
  // Another tab holds this bot right now? (read only; checked at the Migrate
  // click so a refusal leaves the button ready for a retry)
  function mpXtabHeld(bot) {
    try { return mpXtabLive(mpXtabRead(MP_XTAB_KEY + (bot || "-"))); } catch (e) { return false; }
  }
  var MP_XTAB_TEXT = "A Magic Port migration onto this bot is already running in another tab — wait for it to finish there, then try again.";
  function mpXtabAcquire(bot) {
    var k = MP_XTAB_KEY + (bot || "-"), id = Date.now().toString(36) + Math.random().toString(36).slice(2), cur;
    try {
      cur = mpXtabRead(k);
      if (cur === undefined) return { k: "", id: "", timer: null };
      // Live = a real id and a time within the last 3 minutes. A time in the
      // future (clock change, or a value planted by a page script) or an
      // unreadable value never blocks: it is simply overwritten.
      if (mpXtabLive(cur)) return null;
      localStorage.setItem(k, JSON.stringify({ id: id, at: Date.now() }));
      cur = mpXtabRead(k);
      if (cur === undefined) return { k: "", id: "", timer: null };
      if (!cur || cur.id !== id) return null;
    } catch (e) { return { k: "", id: "", timer: null }; }
    var timer = setInterval(function () {
      try { var c = mpXtabRead(k); if (c && c.id === id) localStorage.setItem(k, JSON.stringify({ id: id, at: Date.now() })); } catch (e) {}
    }, 20000);
    return { k: k, id: id, timer: timer };
  }
  function mpXtabRelease(h) {
    if (!h) return;
    try { clearInterval(h.timer); } catch (e) {}
    try { var c = h.k ? mpXtabRead(h.k) : null; if (c && c.id === h.id) localStorage.removeItem(h.k); } catch (e) {}
  }

  async function runMagicPortImport(config, arrayBuffer, opts) {
    var skipSecs = (opts && opts.skip && typeof opts.skip === "object") ? opts.skip : {};
    var skipPhases = (opts && opts.skipPhases && typeof opts.skipPhases === "object") ? opts.skipPhases : {};
    // One migration at a time: a second one would write over the first.
    if (_mpRun) { toast("A Magic Port migration is already running — wait for it to finish.", null, "info"); return; }
    // …and never while another job (an export tour, an import, Replace) drives the page.
    if (!ppLock("migrate")) { toast(ppBusyText(), null, "info"); return; }
    var xtab = _mpXtab = mpXtabAcquire(pageBotId());
    if (!xtab) {
      ppUnlock("migrate");
      toast(MP_XTAB_TEXT, null, "info");
      return;
    }
    _pendingMpConfirm = null; _pendingReview = null;
    // The run is tied to the bot it started on: if the page moves to another bot
    // (SPA navigation) every later step and hook stops instead of writing there.
    var run = _mpRun = { paused: false, bot: pageBotId(), moved: false };
    _mpCut = null;   // a new run replaces any older interrupted report
    var rec = run.rec = { v: 1, bot: run.bot, at: Date.now(), src: String((config && config.source && config.source.botName) || "").slice(0, 200),
      planned: [], results: [], reached: "" };
    try { rec.planned = mpPlannedSections(config, skipSecs); } catch (e) {}
    mpRunSave(rec);
    // Moved = the page now shows a different bot (or no bot) — but a bounce to
    // the login page is a session expiry, reported as such, not a move.
    function botMoved() {
      if (!run.moved && pageBotId() !== run.bot) {
        var auth = false;
        try { auth = !!(origAuth ? origAuth.call(MPD) : (MPD && MPD.isAuthRedirect && MPD.isAuthRedirect())); } catch (e) {}
        if (!auth) run.moved = true;
      }
      return run.moved;
    }
    var keepFocus = focusKeeper();   // the run drives the page; focus goes back to the panel after
    var status, runningHtml, out;
    var MPI = window.MagicPortImport, MPD = window.MagicPortDom, origAuth = null;
    // Painted again whenever the Import tab is opened while the run is going.
    run.paint = function () {
    freshPanel("Magic Port — migrating…");
    status = el("div", "rs-note rs-working");
    status.innerHTML = IC.spin + "<span>Writing sections… do not navigate away.</span>";
    status.setAttribute("aria-live", "polite");
    if (runningHtml == null) runningHtml = status.innerHTML;
    if (run.paused) run.onPause(true);
    try {
      var scene = el("div"); scene.innerHTML = FX.portScene("Source bot", "This bot");
      panel.appendChild(scene);
    } catch (e) {}
    panel.appendChild(status);
    };
    try {
    run.paint();

    // Backup of the prompt fields for Undo — read on the Prompt tab (its editors
    // exist only there), never "whatever editors another tab shows". An empty or
    // unreadable backup is not kept: Undo would only empty the fields.
    _lastBackup = null;
    run.backupNote = "";
    try {
      var g00 = isTwoField() ? twoFieldEditors() : null;
      if (g00 && !(g00.fm && g00.mp) && MPI && typeof MPI.gotoTab === "function") {
        await MPI.gotoTab("Prompt", { budgetMs: 6000 });
        for (var w0 = 0; w0 < 20; w0++) { var g0 = twoFieldEditors(); if (g0.fm && g0.mp) break; await sleep(150); }
      }
    } catch (e) {}
    var bk = null;
    try {
      var g1 = isTwoField() ? twoFieldEditors() : null;
      if (!g1 || (g1.fm && g1.mp)) bk = await runExclusive(function () { return snapshotBuckets("migrate"); });
    } catch (e) { bk = null; }
    if (bk && bk.partial) bk = null;   // a field read cut short is no backup to Undo with
    var bkHasText = !!(bk && (bk.sections || []).some(function (x) { return x && x.text && String(x.text).trim(); }));
    if (bkHasText) {
      bk.botId = run.bot; bk.magicPort = true; _lastBackup = bk;
      if (bk.short && bk.short.length) run.backupNote = "The Undo backup of " + bk.short.join(", ") + " came back a bit shorter than the field showed — check it before relying on Undo.";
    }
    else run.backupNote = bk
      ? "Undo isn't offered for this migration: the prompt fields were empty before it, so there is nothing to put back."
      : "Undo isn't offered for this migration: the prompt fields couldn't be read before it started.";

    // Every page check the run makes for a login bounce also stops it once the
    // page has moved to another bot.
    try {
      if (MPD && typeof MPD.isAuthRedirect === "function") {
        origAuth = MPD.isAuthRedirect;
        // The section showing before the run starts (the backup opened Prompt)
        // says nothing about progress: sampled only once the run has moved on.
        var sampledAt = 0, startStep = mpStepOnScreen(), leftStart = false;
        MPD.isAuthRedirect = function () {
          // Where the run has got to (steps go in order): kept for a cut-off report.
          if (Date.now() - sampledAt > 300 && !run.moved) {
            sampledAt = Date.now();
            var st = mpStepOnScreen();
            if (st && st !== startStep) leftStart = true;
            if (st && leftStart && rec.planned.indexOf(st) > rec.planned.indexOf(rec.reached)) { rec.reached = st; mpRunSave(rec); }
          }
          return botMoved() || origAuth.apply(this, arguments);
        };
      }
    } catch (e) { origAuth = null; }

    // The destination's own config comes from the page's answers the
    // interceptor kept: fetch the current set before the run reads it.
    if (isTwoField()) { try { await d2AskGateway(2500); } catch (e) {} }

    var ctx = {
      // "What to migrate": sections the user switched off (never run).
      skip: skipSecs,
      skipPhases: skipPhases,
      // Record a finished step for a cut-off report (may be called again for
      // the same section; the last result wins).
      onStep: function (r) { mpRunStep(rec, r); },
      // Re-read what the page last got from the server, then destAgentConfig().
      refreshDest: async function (ms) {
        try { await d2AskGateway(ms || 2500); } catch (e) {}
        return ctx.destAgentConfig();
      },
      // The destination's own agent_config (from the page's last answer for this
      // bot), so settings with no control on screen are compared against it.
      destAgentConfig: function () {
        try {
          var bot = pageBotId(), best = null;
          gwStore.forEach(function (c) {
            var m = String(c.url || "").match(/\/v1\/voiceagents\/([^\/?#]+)\/?(?:[?#]|$)/i);
            var a = c.data && c.data.data;
            if (m && m[1].toLowerCase() === bot && a && a.agent_config && typeof a.agent_config === "object") best = a.agent_config;
          });
          return best;
        } catch (e) { return null; }
      },
      // For the orchestrator: a non-empty string = stop before the next step.
      guard: function () { return botMoved() ? MP_MOVED : ""; },
      importPrompt: async function () {
        if (botMoved()) return { section: "prompt", ok: false, reason: MP_MOVED, stop: true };
        try {
          // Only ever the Prompt tab's own two editors.
          if (isTwoField()) {
            var pe = twoFieldEditors();
            if (!(pe.fm && pe.mp)) return { section: "prompt", ok: false, reason: "the First Message / Main Prompt editors weren't found on the Prompt tab" };
          }
          var src = await readZipSource(arrayBuffer);
          var cur = await runExclusive(function () { return collectSections("migrate"); });
          if (botMoved()) return { section: "prompt", ok: false, reason: MP_MOVED, stop: true };
          var curMap = {}; (cur || []).forEach(function (c) { curMap[c.key] = c.text || ""; });
          var plan = resolveImportPlan(src, curMap);
          // An empty source file (or our "nothing found" placeholder) never
          // clears the destination: it is skipped and reported.
          var skipped = [];
          var matched = (plan.matched || []).filter(function (m) {
            if (m && m.file && !mpEmptyPromptFile(m.file.text)) return true;
            skipped.push(((m && m.sec && m.sec.title) || "Prompt") + " — the source file was empty; left as is");
            return false;
          });
          // First pass writes all buckets; then each bucket that didn't take is
          // retried individually (up to 3 attempts total), and the rest proceed.
          var results = matched.length ? await runImport(matched) : [];
          var byTitle = {}; results.forEach(function (r) { byTitle[r.title] = r; });
          var failed = [];
          for (var i = 0; i < matched.length; i++) {
            var m = matched[i];
            var r0 = byTitle[m.sec.title];
            var ok = !!(r0 && r0.ok);
            for (var a = 1; a <= 2 && !ok; a++) { // 2 more tries → 3 total
              if (botMoved()) break;
              try { var res = await runImport([m]); ok = !!(res[0] && res[0].ok); } catch (e) { ok = false; }
              if (!ok) await sleep(250);
            }
            if (!ok) failed.push(m.sec.title);
          }
          if (botMoved()) return { section: "prompt", ok: false, reason: MP_MOVED, stop: true, failedItems: failed };
          var promptNotes = [];
          if (isTwoField()) {
            var plainRefs = 0;
            matched.forEach(function (pm) { plainRefs += countNonVariableRefs(pm && pm.file && pm.file.text); });
            if (plainRefs) promptNotes.push(plainRefsNote(plainRefs));
            if (plan.apiFieldNote) promptNotes.push(plan.apiFieldNote);
            // New layout: a table can make the final Save fail — say why up front.
            var pe2 = twoFieldEditors();
            [[pe2.fm, "First Message"], [pe2.mp, "Main Prompt"]].forEach(function (x) {
              var tw = v2TableSaveWarning(x[0]);
              if (tw) promptNotes.push(x[1] + ": " + tw + ".");
            });
          }
          var pRes = { section: "prompt", ok: failed.length === 0 && skipped.length === 0, failedItems: failed.concat(skipped), notes: promptNotes };
          mpRunStep(rec, pRes);
          return pRes;
        } catch (e) { return { section: "prompt", ok: false, reason: String(e) }; }
      },
      // Write markdown/plain text into a TipTap editor (e.g. the Custom Analysis
      // System Prompt), reusing the proven paste path. Returns true on success.
      pasteTipTap: async function (editorEl, text) {
        if (botMoved()) return false;
        try {
          var t = String(text || "");
          // A 2-field export carries the analysis prompt as the editor's own HTML;
          // converting it as Markdown escaped every "&amp;" a second time (live
          // 2026-11-03). Paste HTML as HTML — through the same sanitizer as
          // every other import (the file is untrusted input).
          var isHtml = /^\s*</.test(t) && /<\/(p|h[1-6]|ul|ol|li|span|div|strong|em)>/i.test(t);
          var html = isHtml ? sanitizeHtml(t) : mdToHydratedHtml(isTwoField() ? (d2NewUi() ? rezolvApiRefsMd(endCallRefsMd(t)) : endCallRefsMd(t)) : t);   // the imported analysis prompt
          return await pasteHtmlIntoEditor(editorEl, html);
        } catch (e) { return false; }
      }
    };

    // The dashboard's tool form sends an empty body for GET/DELETE tools, which
    // its server refuses; the page-side helper drops it while this run adds tools.
    var tfActive = true;
    var toolFix = function (on) { try { if (_bridge && typeof _bridge.send === "function") _bridge.send({ __ns: NS, type: "tool-fix", on: !!on }); } catch (e) {} };
    // A hidden tab can't drive the dashboard: the run pauses and says so.
    try {
      window.MagicPortImport.onPause = run.onPause = function (paused) {
        run.paused = !!paused;
        // back from a pause: the 60s renewal may have been throttled while hidden
        if (!paused && tfActive) toolFix(true);
        try {
          status.innerHTML = paused
            ? IC.pause + "<span>Paused — bring this tab to the front to continue. The dashboard only responds while its tab is visible.</span>"
            : runningHtml;
        } catch (e) {}
      };
    } catch (e) {}
    toolFix(true);
    // The page-side fix lapses on its own after 2 minutes (so a crashed run
    // can't leave it on): renew it while the run goes. Chrome throttles the
    // timer in a hidden tab, so renew it too as soon as the tab is visible.
    var tfTimer = setInterval(function () { toolFix(true); }, 60000);
    var tfVisible = function () { try { if (tfActive && document.visibilityState === "visible") toolFix(true); } catch (e) {} };
    try { document.addEventListener("visibilitychange", tfVisible); } catch (e) {}
    try {
      try { out = await window.MagicPortImport.run(config, window.MagicPort.hostPlatform(), ctx); }
      catch (e) {
        // The raw error goes to the console only; the user sees a plain sentence.
        try { console.debug("[PromptPort] Magic Port run failed:", e); } catch (e2) {}
        out = { ok: false, results: [{ section: "run", ok: false, reason: MP_STOPPED }], notes: [] };
      }
    } finally {
      tfActive = false;
      clearInterval(tfTimer);
      try { document.removeEventListener("visibilitychange", tfVisible); } catch (e) {}
      toolFix(false);
    }
    out = out || { ok: false, results: [], notes: [] };

    // A slip in the report-building below must still end on a report (never a
    // spinner that sticks): fall back to the plain "stopped" one.
    try {
      // Surface the export-time "not ported" notes (non-API tools, extra languages)
      // on the results report too, so the final summary is complete.
      out.notes = (out.notes || []).concat(config.notes || []);
      // Every section's own notes / warnings (de-duplicated).
      out.warnings = (out.warnings || []).slice();
      (out.results || []).forEach(function (r) {
        if (!r) return;
        (r.notes || []).forEach(function (n) { if (out.notes.indexOf(n) === -1) out.notes.push(n); });
        (r.warnings || []).forEach(function (n) { if (out.warnings.indexOf(n) === -1) out.warnings.push(n); });
      });
      out.notes = out.notes.filter(function (n, i) { return out.notes.indexOf(n) === i; });
      if (run.moved || botMoved()) { out.moved = true; out.ok = false; }
      out.planned = mpPlannedSections(config, skipSecs);
      out.backupNote = run.backupNote;
    } catch (e) {
      try { console.debug("[PromptPort] Magic Port report failed:", e); } catch (e2) {}
      out = { ok: false, results: [{ section: "run", ok: false, reason: MP_STOPPED }], notes: [], warnings: [], backupNote: run.backupNote };
    }
    } finally {
      try { if (origAuth && MPD) MPD.isAuthRedirect = origAuth; } catch (e) {}
      mpRunClear();   // the run ended here (not cut off): no "interrupted" report
      _mpRun = null;
      mpXtabRelease(xtab); _mpXtab = null;
      ppUnlock("migrate");
    }

    // Finished while the user is elsewhere (another tab, or the panel closed):
    // leave what they are doing alone; the Import tab shows the results.
    if (UI.card && currentTab === "import") { renderMagicPortResults(out); keepFocus(); return; }
    _pendingMp = { out: out };
    toast("Migration finished — open Import to review.", null, "info");
  }

  var MP_STOPPED = "stopped unexpectedly — reload the page and check the bot";
  // A section key the results screen has no label for, as a readable title:
  // "webhooksV2" → "Webhooks V2", "final-save" → "Final Save".
  function mpTitleCase(key) {
    return String(key || "Section").replace(/[-_]+/g, " ").replace(/([a-z])([A-Z0-9])/g, "$1 $2").trim()
      .split(/\s+/).map(function (w) { return w.charAt(0).toUpperCase() + w.slice(1); }).join(" ");
  }
  // A reason that is really a script error / stack line is never shown raw.
  // Only real script-error shapes count (an Error name with a colon, the engine's
  // own phrases, stack lines, "[object …]"); an ordinary sentence that happens to
  // contain "undefined" or "error" is shown as written.
  function mpReasonText(reason) {
    var r = String(reason == null ? "" : reason);
    if (/\b(?:Type|Reference|Syntax|Range|URI|Eval|Internal|Aggregate|DOMException|[A-Z][A-Za-z]*)?Error\s*:|\bDOMException\b|^\s*(?:Uncaught\s+)?[A-Z][A-Za-z]*Error\b|Cannot read propert|Cannot set propert|is not a function|is not defined|is not iterable|\bat \S+ \(|\bat \S+:\d+:\d+|\.js:\d+|\[object [A-Z]|^\s*undefined\s*$|^\s*null\s*$/.test(r)) {
      try { console.debug("[PromptPort] Magic Port section error:", r); } catch (e) {}
      return MP_STOPPED;
    }
    return r;
  }
  function renderMagicPortResults(out) {
    freshPanel("Magic Port — results");
    out = out || { ok: false, results: [], notes: [] };
    var results = (out && out.results) || [];
    var okN = results.filter(function (r) { return r && r.ok; }).length;
    var LABEL0 = { run: "Migration", variables: "Variables", tools: "Tools", prompt: "Prompt", languageVoice: "Language", llmStt: "LLM and STT", callConfig: "Call settings", analysis: "Post-call analysis", events: "Webhooks", "final-save": "Final save", commit: "Save" };
    var LABEL = {}; results.forEach(function (r) { if (r && r.section != null && !LABEL0.hasOwnProperty(r.section)) LABEL[r.section] = mpTitleCase(r.section); });
    Object.keys(LABEL0).forEach(function (k) { LABEL[k] = LABEL0[k]; });
    // Undo / backup only when the run got far enough to change something.
    var changedSomething = results.some(function (r) { return r && r.section !== "run"; });
    var moved = !!out.moved || results.some(function (r) { return r && r.reason === MP_MOVED; });
    var authStopped = !moved && results.some(function (r) { return r && r.reason === "auth-redirect"; });
    // A run cut off by a reload / a login redirect (rebuilt from what it stored).
    var cut = !moved && !!out.interrupted;
    var stopWhy = moved ? "you moved to another bot — stopped here" : "session expired (logged out) — stopped here";
    // The last section that finished before a stop.
    var lastDone = "";
    for (var li = 0; li < results.length; li++) {
      var rr = results[li];
      if (!rr || rr.reason === "auth-redirect" || rr.reason === MP_MOVED) break;
      if (rr.ok) lastDone = LABEL[rr.section] || rr.section;
    }

    // Collect everything that failed (whole sections AND individual items that
    // didn't make it after all retries) — one entry per failed item.
    var failures = []; // { title, item, why }
    results.forEach(function (r) {
      if (!r) return;
      var title = LABEL[r.section] || r.section;
      var items = (r.failedItems || []).concat(r.missing || []).map(function (v) { return String(v); });
      if (!r.ok || items.length) {
        var why = (r.reason === "auth-redirect" || r.reason === MP_MOVED) ? stopWhy
                : r.reason === MP_PART ? MP_PART
                : (r.wrong && r.wrong.length) ? ("type check failed: " + r.wrong.map(function (w) { return w.reason === "missing" ? (w.name + " (not found)") : (w.name + " (wanted " + w.want + ", got " + w.got + ")"); }).join(", "))
                : (items.length ? "" : (r.reason ? mpReasonText(r.reason) : "failed"));
        var uniq = items.filter(function (v, idx) { return items.indexOf(v) === idx; });
        if (uniq.length) uniq.forEach(function (it) { failures.push({ title: title, item: it, why: (r.reason === "auth-redirect" || r.reason === MP_MOVED) ? stopWhy : "" }); });
        if (!uniq.length || (why && !(r.reason === "auth-redirect" || r.reason === MP_MOVED) && r.wrong && r.wrong.length)) failures.push({ title: title, item: "", why: why });
      }
    });
    // A stop (session expired / moved to another bot): the sections after it never ran.
    var notRun = [];
    if (moved || authStopped || cut) {
      var ran = {}; results.forEach(function (r) { if (r) ran[r.section] = 1; });
      (out.planned || []).forEach(function (k) { if (!ran[k]) notRun.push(LABEL[k] || mpTitleCase(k)); });
      notRun.forEach(function (t) { failures.push({ title: t, item: "", why: "not run — " + (moved ? "you moved to another bot" : cut ? String(out.interruptWhy || "the page was left") : "session expired") }); });
    }
    if (cut && !failures.length) failures.push({ title: "Migration", item: "", why: "interrupted before it finished — check the bot" });
    // A run that stopped before importing anything (e.g. this dashboard isn't a
    // supported destination) reports no per-section results — that is a failure,
    // never "Porting Successful".
    if (out && out.ok === false && !results.length && !failures.length) failures.push({ title: "Migration", item: "", why: out.reason ? mpReasonText(out.reason) : "the migration did not run" });
    var anyFail = failures.length > 0;

    // Things to look at even when everything went in.
    var uniqStr = function (a) { return (a || []).map(String).filter(function (v, i, all) { return v && all.indexOf(v) === i; }); };
    var warnings = uniqStr((out.warnings || []).concat.apply(out.warnings || [], results.map(function (r) { return (r && r.warnings) || []; })));
    var notes = uniqStr(out.notes);
    // Information, not items to check: "Time taken: …" and "… already set on this
    // bot, left as is." — shown as plain lines at the end, never counted.
    var infoNotes = [];
    notes = notes.filter(function (n) {
      if (/^Time taken: /.test(n) || /already set on this bot, left as is\.$/.test(n) ||
          /was confirmed by the dashboard \("API added"\) but the tools list was slow to show it/.test(n) ||
          /the Ringg greenbot callback was set to /.test(n)) { infoNotes.push(n); return false; }
      return true;
    });
    infoNotes.sort(function (a, b) { return (/^Time taken: /.test(a) ? 1 : 0) - (/^Time taken: /.test(b) ? 1 : 0); });
    // "What to migrate": the parts switched off — information, never an item to check.
    // (named as on the "What to migrate" checklist)
    var WTM_LABEL = { prompt: "Prompt", variables: "Variables", languageVoice: "Language", analysis: "Post-call analysis",
      tools: "Tools", events: "Webhooks", llmStt: "LLM and STT", callConfig: "Call settings" };
    var PH_LABEL = { pre_call: "Pre-call", on_call: "On-call", post_call: "Post-call" };
    var skippedSecs = (Array.isArray(out.skipped) ? out.skipped : []).map(function (k) {
      var m = /^tools:(.+)$/.exec(String(k));
      if (m) return "Tools – " + (PH_LABEL[m[1]] || m[1]);
      return WTM_LABEL[k] || LABEL[k] || mpTitleCase(k);
    });
    if (skippedSecs.length) infoNotes.unshift("Not migrated (not selected): " + skippedSecs.join(", ") + ".");
    var leftovers = [];   // { title, items }
    results.forEach(function (r) {
      var l = r && uniqStr(r.leftovers);
      if (l && l.length) leftovers.push({ title: LABEL[r.section] || r.section, items: l });
    });
    var leftN = leftovers.reduce(function (n, g) { return n + g.items.length; }, 0);
    var checkN = warnings.length + notes.length + leftN;

    function appendChecks() {
      warnings.forEach(function (w) { panel.appendChild(lineRow("!", null, w)); });
      notes.forEach(function (n) { panel.appendChild(lineRow("!", null, n)); });
      if (leftovers.length) {
        var lb = callout("info", "Already on this bot (left in place)", null);
        var ll = el("div", "rs-co-list");
        leftovers.forEach(function (g) {
          g.items.forEach(function (it) {
            var d = el("div", "rs-co-line");
            d.textContent = "• " + g.title + ": " + it;
            ll.appendChild(d);
          });
        });
        lb.querySelector("div:last-child").appendChild(ll);
        panel.appendChild(lb);
      }
    }
    function backupFooter() {
      if (_lastBackup && !_lastBackup.undone) appendBackupActions(footer(), "Backup kept — this bot's prompt fields as they were just before the migration.");
      else if (out.backupNote) panel.appendChild(lineRow("!", null, out.backupNote));
    }

    // Happy path: everything imported, nothing to check → smiley + "Porting Successful".
    if (!anyFail && !checkN) {
      var smiley = '<svg class="rs-smile" width="72" height="72" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<circle pathLength="1" cx="12" cy="12" r="9"></circle>' +
        '<path pathLength="1" d="M8 14.5a5 5 0 0 0 8 0"></path>' +
        '<line x1="9" y1="9.5" x2="9" y2="10"></line>' +
        '<line x1="15" y1="9.5" x2="15" y2="10"></line></svg>';
      var wrap = el("div", "rs-mp-success");
      var face = el("div"); face.innerHTML = smiley; wrap.appendChild(face);
      FX.celebrate(face, true);
      wrap.appendChild(el("div", "rs-donehead-t", "Porting Successful"));
      wrap.appendChild(el("div", "rs-donehead-s", skippedSecs.length ? "Everything you selected was imported and saved." : "The whole bot was imported and saved."));
      panel.appendChild(wrap);
      // Items that were already on this bot were left as they were: say so.
      var already = results.filter(function (r) { return r && +r.alreadyPresent > 0; });
      if (already.length) {
        var ab = callout("info", "Already on this bot (left in place)", null);
        already.forEach(function (r) {
          var d = el("div", "rs-co-line");
          d.textContent = "• " + (LABEL[r.section] || r.section) + ": " + r.alreadyPresent + " already there";
          ab.querySelector("div:last-child").appendChild(d);
        });
        panel.appendChild(ab);
      }
      infoNotes.forEach(function (n) { panel.appendChild(el("div", "rs-note", n)); });
      backupFooter();
      setLinks(true);
      return;
    }

    var head = el("div", "rs-donehead");
    head.innerHTML = anyFail ? IC.err.replace(/width="24" height="24"/, 'width="42" height="42" class="rs-shake"') : IC.done;
    var ht = el("div");
    var headT = moved ? "You moved to another bot — migration stopped" + (lastDone ? " after " + lastDone : " before it changed anything") + "."
      : cut ? "Last migration was interrupted" + (lastDone ? " after " + lastDone : "") + "."
      : anyFail ? (okN ? "Migrated with failures" : "Migration did not complete")
      : "Migrated — please check " + mpCount(checkN, "item");
    var headS = moved ? "Nothing more was written. Go back to the bot you started on to check it; the rest of the list below was not migrated."
      : cut ? "It stopped because " + String(out.interruptWhy || "the page was left") + ". Here is what was done" + (out.srcName ? " (from " + out.srcName + ")" : "") + "; sections marked not run were not migrated — check the bot and run the migration again if needed."
      : anyFail ? "Some items were NOT imported — review the list below."
      : "Everything was imported. Look over the points below.";
    ht.appendChild(el("div", "rs-donehead-t", headT));
    ht.appendChild(el("div", "rs-donehead-s", headS));
    head.appendChild(ht); panel.appendChild(head);

    // Per-section summary (✓ / ✕) with "N created · M already there".
    var countsOf = function (r) {
      var parts = [];
      if (r.section === "analysis" && r.count != null) parts.push(mpCount(r.count, "key"));
      else if (r.created != null) parts.push(r.created + " created");
      else if (r.section === "variables" && r.actual != null) parts.push(r.actual + " on the bot");   // older result shape: a total, not new ones
      if (r.alreadyPresent != null && +r.alreadyPresent > 0) parts.push(r.alreadyPresent + " already there");
      return parts.join(" · ");
    };
    results.forEach(function (r) {
      if (!r) return;
      var title = LABEL[r.section] || r.section;
      var nFail = (r.failedItems || []).length + (r.missing || []).length;
      if (r.ok && !nFail) {
        panel.appendChild(lineRow((r.warnings || []).length ? "!" : "✓", null, title, countsOf(r) || "done"));
      } else {
        var cm = countsOf(r);
        panel.appendChild(lineRow("✕", null, title, null, (nFail ? (mpCount(nFail, "item") + " failed") : "failed") + (cm ? " · " + cm : "")));
      }
    });
    notRun.forEach(function (t) { panel.appendChild(lineRow("○", null, t, "not run")); });

    // Explicit failed-items block (what did NOT get imported): one line per item.
    if (anyFail) {
      var fb = callout("bad", "Not imported", null);
      var list = el("div", "rs-co-list");
      failures.forEach(function (f) {
        var line = el("div", "rs-co-line");
        // A reason that already names Magic Port stands alone (no "Migration — Magic Port …").
        var label = f.item ? (f.title + ": " + f.item + (f.why ? " (" + f.why + ")" : ""))
          : (f.why && /^Magic Port\b/.test(f.why) ? f.why : (f.title + (f.why ? " — " + f.why : "")));
        line.textContent = "• " + label;
        list.appendChild(line);
      });
      fb.querySelector("div:last-child").appendChild(list);
      panel.appendChild(fb);
    }

    appendChecks();
    infoNotes.forEach(function (n) { panel.appendChild(el("div", "rs-note", n)); });
    if (changedSomething) backupFooter();

    // Close behaviour: if anything failed, DON'T let the user close until they
    // acknowledge the failed list (consent-gated Close, same wiggle pattern).
    if (anyFail) {
      var c = mpConsentBlock("I have reviewed the items above that were <b>not imported</b> and understand they were left out. I'll handle them manually if needed.");
      panel.appendChild(c.wrap);
      // Until it is acknowledged, the report survives closing / switching tabs:
      // the Import tab shows it again.
      var pend = _pendingMp = { out: out, ack: false };
      var ackTick = ppUserTick(c.wrap);
      c.checkbox.addEventListener("change", function (e) {
        if (c.checkbox.checked && ackTick(e)) { if (_pendingMp === pend) _pendingMp = null; }
        else _pendingMp = pend;
      });
      var foot = footer();
      var closeRow = el("div", "rs-row");
      var closeBtn = el("button", "rs-btn rs-btn-primary", "Close");
      mpWireConsentGate(c.wrap, c.checkbox, closeBtn, function () { closePanel(); });
      pend.nagEl = closeBtn;   // a locked Close wiggles the acknowledgement and focuses its checkbox
      closeRow.appendChild(closeBtn);
      foot.appendChild(closeRow);
    } else {
      addCloseRow();
    }
    if (okN) setLinks(true);
  }

    // Opening the plugin lands on the Export tab in an IDLE state — it does NOT
    // read/refresh the page. This keeps opening instant and lets you jump to
    // Import or Find without waiting. The 3-pass collect runs only when you click
    // Download ZIP (or the manual ↻).
    function openPanel() {
    untuckLauncher();   // opening the panel always brings the launcher fully out
    clearTimeout(_tuckTimer);   // don't tuck while the panel is open
    ++opGen;            // cancel any in-flight collect from a previous view
    renderPanel(null, { idle: true });
  }

  // The heavy part: collect the 5 buckets from the page in 3 passes (the first
  // pass may land before every bucket has rendered), then either just preview the
  // counts (thenDownloadFormat falsy / manual ↻), or download — "five" = the 5
  // .md files, "two" = First Message + collated Main Prompt.
  var NOTHING_TO_EXPORT = "Nothing to export — the bot page hasn't loaded its sections. Reload the page and try again.";
  // Magic Port has nothing to work with: no section text was read AND no bot
  // data was captured (page still loading, or the bot wasn't found).
  function magicNothingToExport(sections, captureCount) {
    if (captureCount == null) captureCount = captured.length + (latestAssistant && latestAssistant.data ? 1 : 0);
    var anyText = (sections || []).some(function (s) { return s && s.text && String(s.text).trim(); });
    return !anyText && !captureCount;
  }
  var _exportBusy = false;
  var _lastDl = null;        // "5-bucket ZIP downloaded." after a download, until the next activity   // a download is being prepared — ignore repeat clicks
  // (BUSY_MSG: declared once, with handleImportFile)
  function sameSections(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if ((a[i] && a[i].text) !== (b[i] && b[i].text)) return false;
    return true;
  }
  // A repeat press (double Enter / double click) right after a download is
  // ignored for a moment, so one gesture never saves two identical ZIPs.
  var _exportDoneAt = 0, _exportDoneFmt = null, EXPORT_COOLDOWN_MS = 800;
  // While a download is prepared, the tiles show "Preparing…" in place (no
  // repaint), so focus stays on the pressed tile instead of jumping to a tab.
  function markExportPreparing() {
    if (!(UI.card && currentTab === "export" && UI.foot)) return false;
    var tiles = [].slice.call(UI.foot.querySelectorAll(".rs-cta"));
    if (!tiles.length) return false;
    tiles.forEach(function (b) {
      b.setAttribute("aria-label", focusName(b));   // keeps its name, so the repaint after puts focus back on it
      b.setAttribute("aria-disabled", "true"); b.setAttribute("data-sub", "");
      b.classList.add("rs-preparing");
      var l = b.querySelector(".rs-cta-l"); if (l) l.textContent = "Preparing…";
    });
    [].forEach.call(UI.foot.querySelectorAll(".rs-foot-meta .rs-textbtn"), function (b) { b.setAttribute("aria-disabled", "true"); });
    return true;
  }
  function refreshExport(thenDownloadFormat) {
    if (thenDownloadFormat && thenDownloadFormat === _exportDoneFmt && Date.now() - _exportDoneAt < EXPORT_COOLDOWN_MS) return;
    if (thenDownloadFormat && _exportBusy) { toast("Already preparing a download…"); return; }
    // Shared busy lock (an import / Magic Port / replace is running → wait).
    // A download takes the lock (and says so when busy). A plain preview read
    // never blocks other controls: it is skipped quietly while a job runs, and
    // otherwise runs without holding the lock (so opening the panel and going
    // straight to Import never finds the drop zone disabled).
    var holdsLock = false;
    if (typeof ppLock === "function") {
      if (thenDownloadFormat) { if (!ppLock("export")) { toast(BUSY_MSG, null, "info"); return; } holdsLock = true; }
      else if (typeof ppBusy === "function" && ppBusy()) return;
    }
    untuckLauncher();
    clearTimeout(_tuckTimer);
    _mpErrMsg = null; dismissErrorToasts();   // a new action clears the last export error
    // Drop stale captures BEFORE asking for fresh ones. The page can change its
    // own address after load (?tab=…, ?orchestration=…); the first reset then ran
    // later, inside the read, and wiped the answers just asked for — so the first
    // Magic Port click found "no source bot data" and only the second one worked.
    resetIfNavigated();
    askInterceptorForLatest();
    var myGen = ++opGen;
    // Dash5 needs 3 passes (buckets render late / start collapsed); the Dash2
    // panel's two fields are always on screen, so one pass is enough.
    var PASSES = isTwoField() ? 1 : 3;
    if (thenDownloadFormat) _exportBusy = true;
    _lastDl = null; setLinks(false);   // a new activity started
    // Repaint only while the panel is open: closing it mid-way lets the read
    // (and a requested download) finish quietly instead of reopening the panel.
    function paint(secs, o) { if (UI.card && currentTab === "export") renderPanel(secs, o); }
    var inPlace = (thenDownloadFormat === "five" || thenDownloadFormat === "two") && markExportPreparing();
    if (!inPlace) paint(null, { downloadEnabled: false, status: "Reading the page… (1 of " + PASSES + ")" });
    // If the user switches tabs mid-way, a preview is abandoned, but a requested
    // DOWNLOAD still completes (just without repainting a view they left).
    function live() { return myGen === opGen; }
    (async function () {
      var sections = null;
      try {
        for (var k = 1; k <= PASSES; k++) {
          if (!live() && !thenDownloadFormat) return;
          var prevPass = sections;
          sections = await runExclusive(collectSections);
          // Two passes that read the same thing → the page has settled; a third
          // pass would only copy (and convert) every bucket again.
          if (k > 1 && k < PASSES && sameSections(prevPass, sections)) k = PASSES;
          if (!live()) { if (!thenDownloadFormat) return; continue; }
          if (k < PASSES) {
            if (!inPlace) paint(sections, { downloadEnabled: false, status: "Reading the page… (" + (k + 1) + " of " + PASSES + ")" });
          } else {
            paint(sections, { downloadEnabled: true });
          }
        }
      } catch (readErr) {
        // A failed read pass must not swallow a requested Magic Port download:
        // carry on with what the page / captured data gives.
        if (thenDownloadFormat !== "magic") throw readErr;
        sections = sections || fallbackSections();
        if (live()) paint(sections, { downloadEnabled: true });
      }
      if (thenDownloadFormat === "magic" && !isTwoField()) {
        // Make sure the bot data is in hand before building: ask again and give
        // the answer a moment to arrive (a navigation reset may have cleared it).
        resetIfNavigated();
        askInterceptorForLatest();
        await sleep(250);
        if (magicNothingToExport(sections)) {
          // Repaint first: a toast shown inside the panel footer (narrow window)
          // would be wiped by a repaint that came after it.
          if (live()) paint(sections, { downloadEnabled: true, noAnim: true, status: NOTHING_TO_EXPORT });
          toast(NOTHING_TO_EXPORT, null, "info");
          return false;
        }
      }
      if (thenDownloadFormat === "magic" && isTwoField()) {
        // 2-field bot: a short read-only tab tour first (see d2Tour). It takes
        // a few seconds to ~30 s depending on the page, so the status offers Cancel (see _mpCancel).
        var mpSecs = sections, lastStep = "";
        var mpStatus = function () {
          if (mpCancelled()) return "Cancelling — going back to the tab you were on…";
          var st = lastStep === "LLM and STT" ? "Models" : lastStep;
          return "Collecting settings from each tab… " +
            (st === "collecting" ? "almost done" : /^back to /.test(st) ? "going " + st : st ? "now: " + st : "");
        };
        var mpPaint = function () {
          if (live()) paint(mpSecs, { downloadEnabled: false, busy: true, noAnim: true, status: mpStatus(),
            onCancel: mpCancelled() ? null : function () { if (_mpCancel) _mpCancel.req = true; mpPaint(); } });
        };
        var okMp = await downloadMagicPortDash2(sections, function (step) { lastStep = step; mpPaint(); });
        if (live()) paint(sections, { downloadEnabled: true, noAnim: true, status: _mpErrMsg || undefined });
        return okMp;
      }
      if (thenDownloadFormat && doDownload(thenDownloadFormat, sections) && live()) {
        paint(sections, { downloadEnabled: true, noAnim: true });
      } else if (thenDownloadFormat === "magic" && _mpErrMsg && live()) {
        paint(sections, { downloadEnabled: true, noAnim: true, status: _mpErrMsg });
      }
    })().catch(function (err) {
      if (live()) paint(fallbackSections(), { downloadEnabled: true });
      if (err && err.busy) toast(err.message, null, "info");   // the Prompt section couldn't be opened: another job holds the page
      else if (thenDownloadFormat === "magic") mpError(MP_RELOAD_TEXT);
      // any other failed read: say why (a download that silently never comes is worse)
      else if (thenDownloadFormat) toast(readFailText(err) + " — nothing was downloaded.", null, "info");
      else if (err && err.plain) toast(err.message, null, "info");
    }).then(release, release);
    function release() {
      if (thenDownloadFormat) { _exportBusy = false; _exportDoneAt = Date.now(); _exportDoneFmt = thenDownloadFormat; }
      if (holdsLock && typeof ppUnlock === "function") ppUnlock("export");
    }
  }


  // A failed page read as a sentence for the user: our own errors carry one;
  // anything else (a script error) gets a plain fallback, never the raw text.
  function readFailText(err) {
    if (err && err.plain && err.message) return String(err.message).replace(/[.\s]+$/, "");
    return "Couldn't read the prompt on the page (reload the page and try again)";
  }

  // Why "Download 5 Buckets" is unavailable on a 2-field page, in plain words.
  var FIVE_WHY_NONE = "Unavailable: your Main Prompt has no section titles (lines starting with #). Use Download 2 Buckets instead.";
  function fiveWhyText(reason) {
    reason = String(reason || "");
    if (!reason || /No # headings/i.test(reason)) return FIVE_WHY_NONE;
    return "Unavailable: " + reason.replace(/[.\s]+$/, "") + ". Main Prompt needs the titles # Objective, # Response Guidelines, # Conversation Flow, # FAQs in that order. Use Download 2 Buckets instead.";
  }
  // The unavailable state of the 5 Buckets tile: aria-disabled (focusable, so
  // the reason is reachable by keyboard / screen reader), never the disabled attribute.
  function setFiveUnavailable(b, off, why) {
    b._unavailable = !!off;
    if (off) { b.setAttribute("aria-disabled", "true"); b.title = why || FIVE_WHY_NONE; }
    else { if (b.getAttribute("aria-disabled") === "true" && !b.hasAttribute("data-pp-busy")) b.removeAttribute("aria-disabled"); b.title = ""; }
    if (b._whyEl) b._whyEl.textContent = off ? b.title : "";
  }

  function renderPanel(sections, opts) {
    opts = opts || {};
    var idle = !!opts.idle;
    var loading = !sections && !idle;
    var gz = isTwoField();
    var baseSecs = gz
      ? [{ title: tFM() }, { title: tMP() }]
      : window.PPExtract.SECTIONS;
    var secList = sections || baseSecs.map(function (s) {
      return { title: s.title, text: "", source: "none" };
    });
    var reuse = UI.card && currentTab === "export";
    var body = reuse ? clearBody() : shell("export");
    currentTab = "export";

    var anyFound = false, ready = 0;
    // Idle (just opened): show NO bucket rows. They appear only after the page
    // is read (a download or Refresh preview).
    if (!idle) secList.forEach(function (s) {
      var ok = !!(s.text && s.text.trim());
      if (ok) { anyFound = true; ready++; }
      var card = el("div", "rs-card");
      if (loading) {
        card.className = "rs-card rs-loading";
        card.innerHTML = '<div class="rs-ic rs-sk rs-sk-dot"></div>' +
          '<div class="rs-grow"><div class="rs-sk rs-sk-line" style="width:56%"></div></div>' +
          '<div class="rs-sk rs-sk-line rs-sk-meta"></div>';
      } else if (ok) {
        card.innerHTML = '<div class="rs-ic">' + IC.tick + '</div>' +
          '<div class="rs-grow rs-cname">' + esc(s.title) + '</div>' +
          '<div class="rs-cmeta"><span class="rs-count" data-n="' + s.text.trim().length + '">' +
          (opts.noAnim ? s.text.trim().length.toLocaleString() : "0") + '</span> chars</div>';
      } else {
        card.className = "rs-card rs-empty";
        card.innerHTML = '<div class="rs-ic">' + IC.bang + '</div>' +
          '<div class="rs-grow rs-cname">' + esc(s.title) + '</div>' +
          '<div class="rs-cmeta">' +
          (gz ? "empty on the page" : "empty — open this section on the page, then Refresh preview") + '</div>';
      }
      body.appendChild(card);
    });

    if (!loading && !idle) {
      if (!opts.noAnim) {
        var counts = body.querySelectorAll(".rs-count");
        for (var i = 0; i < counts.length; i++) countUp(counts[i]);
      }
      updateBadge(ready, secList.length);
    }

    var idleNote = !ppOn("prompt")
      ? "Downloads the whole bot (prompt + configurations) as one Magic Port ZIP. Nothing on the page is changed."
      : gz
      ? "Reads " + tFM() + " + " + tMP() + " from this page, then downloads them. Nothing on the page is changed."
      : "Reads the 5 sections from this page, then downloads them. Nothing on the page is changed.";
    var doneNote = "Read from the page just now — pick a format below.";
    if (idle && !_lastDl) {
      var intro = el("div", "rs-introw");
      intro.innerHTML = IC.note;
      intro.appendChild(el("p", null, idleNote));
      body.appendChild(intro);
    } else {
      var note = el("div", "rs-note rs-done-line");
      if (opts.status && opts.busy) {
        note.className += " rs-working";
        note.innerHTML = IC.spin;
        note.appendChild(el("span", null, opts.status));
        if (opts.onCancel) {
          var cx = el("button", "rs-textbtn", "Cancel");
          cx.type = "button";
          cx.title = "Stop reading the tabs and go back to the tab you were on. Nothing is downloaded.";
          // Acts on PRESS: the status repaints on every step, so a click whose
          // release lands on the redrawn button would otherwise be lost.
          var cxFire = function (e) { if (e && e.isTrusted === false) return; if (cx.disabled) return; cx.disabled = true; opts.onCancel(); };
          cx.addEventListener("pointerdown", cxFire);
          cx.addEventListener("click", cxFire);   // keyboard (Enter / Space)
          note.appendChild(cx);
        }
      } else if (opts.status) note.textContent = opts.status;
      else if (loading) note.textContent = gz ? "Copying " + tFM() + " and " + tMP() + " from the page…" : "Opening collapsed sections and copying from the page…";
      else if (idle) note.textContent = idleNote;
      else if (!anyFound) note.textContent = "Nothing found yet. Make sure the assistant page is loaded, then Refresh preview.";
      else if (_lastDl) { note.appendChild(el("b", null, _lastDl)); note.appendChild(document.createTextNode(" Read from the page just now — download again in either format.")); }
      else note.textContent = doneNote;
      if (loading || opts.status) note.setAttribute("aria-live", "polite");
      body.appendChild(note);
    }

    var enabled = idle || !!opts.downloadEnabled;

    // "Download 5 Buckets" on a 2-field page is only possible when Main Prompt
    // is organised under the # headings. Check the live editor (no copy).
    var five = { ok: true, reason: "" };
    if (gz && enabled) five = liveMainSplit();

    // One of the two download CTAs: equal tiles side by side in the sticky
    // footer. The caption under each label (CSS ::after from data-sub) says what
    // the file holds, so the label (= textContent) stays short and stable.
    function mkDownloadBtn(label, sub, format, canUse, why, art) {
      var b = el("button", "rs-btn rs-cta");
      b.innerHTML = art;
      b.appendChild(el("span", "rs-cta-l", enabled ? label : "Preparing…"));
      if (!enabled) b.classList.add("rs-preparing");
      b.setAttribute("data-sub", enabled ? sub : "");
      b.disabled = !enabled || !canUse;
      if (enabled && !canUse && why) { b.title = why; }
      // The tooltip alone can't be reached by keyboard or touch: the same reason
      // is the tile's accessible description (aria-describedby).
      if (format === "five") {
        var whyId = "rs-five-why";
        var sr = el("span", null, enabled && !canUse && why ? why : "");
        sr.id = whyId; sr.hidden = true;   // hidden, but still read as the description
        b._whyEl = sr;
        b.setAttribute("aria-describedby", whyId);
      }
      b.addEventListener("click", function () {
        if (b.disabled) return;
        if (b._unavailable) { toast(b.title || FIVE_WHY_NONE, null, "info"); return; }
        // Always re-read the page right before downloading, so an edit made
        // after an earlier preview/download is never exported stale.
        refreshExport(format);
      });
      return b;
    }

    var foot = footer();
    // No "5 Buckets is off / headings" callout on the 2-field page (owner's
    // call, 2026-11-03): the 5 Buckets tile itself says "needs # headings" and
    // its tooltip gives the reason.
    var ctas = el("div", "rs-ctas"), fiveBtn = null;
    if (ppOn("prompt")) {
    fiveBtn = mkDownloadBtn("Download 5 Buckets", gz ? (five.ok ? "split by # headings" : "needs # headings") : "5 .md files", "five", five.ok,
      five.ok ? "" : fiveWhyText(five.reason), IC.five);
    var twoBtn = mkDownloadBtn("Download 2 Buckets", gz ? "as on the page" : "First Message + Main Prompt", "two", true, "", IC.two);
    ctas.appendChild(fiveBtn); ctas.appendChild(twoBtn);
    foot.appendChild(ctas);
    if (fiveBtn._whyEl) foot.appendChild(fiveBtn._whyEl);
    }

    // Magic Port: the third export CTA (full-width), downloads the whole bot
    // (prompt + all configurations) as one ZIP for migration to another bot.
    if (window.MagicPort && ppOn("magic")) {
      var mpBtn = el("button", "rs-btn rs-cta rs-cta-magic rs-cta-wide");
      mpBtn.innerHTML = IC.magic;
      mpBtn.appendChild(el("span", "rs-cta-l", enabled ? "Magic Port" : "Preparing…"));
      if (!enabled) mpBtn.classList.add("rs-preparing");
      mpBtn.setAttribute("data-sub", enabled ? "· full bot: prompt + configs" : "");
      mpBtn.disabled = !enabled;
      mpBtn.title = "Download the entire bot (prompt, variables, language/voice, analysis, tools, event subscriptions) as one ZIP to import onto another bot.";
      mpBtn.addEventListener("click", function () { if (!mpBtn.disabled) refreshExport("magic"); });
      foot.appendChild(mpBtn);
    }
    // Remember the idle 5-bucket button so typing in Main Prompt can re-enable it.
    UI.fiveBtn = (gz && enabled && fiveBtn) ? fiveBtn : null;

    var meta = el("div", "rs-foot-meta");
    var refresh = el("button", "rs-textbtn", "↻ Refresh preview");
    refresh.title = "Read the page again and show what was found, without downloading";
    refresh.disabled = !enabled;
    refresh.addEventListener("click", function () { refreshExport(null); });
    meta.appendChild(refresh);
    foot.appendChild(meta);
  }

  // While the idle Export view is open on the Dash2 panel, re-check Main Prompt
  // as the user edits it, so "Download 5 Buckets" turns on/off live.
  var _fiveRecheckT = null;
  var _fiveMpEd = null;   // the Main Prompt editor last found (refreshed in the debounce)
  // The check converts the whole Main Prompt, so it runs only for edits made
  // in that editor, after the typing pauses (longer still for a huge prompt).
  // Per keystroke only a cheap test against the cached editor; the full
  // editor lookup runs inside the debounce.
  document.addEventListener("input", function (e) {
    if (!isTwoField() || !UI.card || currentTab !== "export" || !UI.fiveBtn) return;
    var t = e && e.target, ed = t && t.closest ? t.closest(".ProseMirror") : null;
    if (!ed && isPoc() && t && t.tagName === "TEXTAREA") ed = t;   // POC: a plain text box
    if (!ed) return;
    if (_fiveMpEd && _fiveMpEd.isConnected && ed !== _fiveMpEd) return;
    var huge = (ed.tagName === "TEXTAREA" ? ed.value : ed.textContent || "").length > 200000;
    clearTimeout(_fiveRecheckT);
    _fiveRecheckT = setTimeout(function () {
      if (!UI.fiveBtn) return;
      _fiveMpEd = twoFieldEditors().mp;
      if (!_fiveMpEd || ed !== _fiveMpEd) return;
      var r = liveMainSplit();
      UI.fiveBtn.disabled = !r.ok;
      UI.fiveBtn.setAttribute("data-sub", r.ok ? "split by # headings" : "needs # headings");
      UI.fiveBtn.title = r.ok ? "" : fiveWhyText(r.reason);
      if (UI.fiveBtn._whyEl) UI.fiveBtn._whyEl.textContent = UI.fiveBtn.title;
    }, huge ? 3000 : 800);
  }, true);

  // ---- import panels ------------------------------------------------------
  function freshPanel(titleText) {
    var a = /find/i.test(titleText) ? "find" : (/import|magic port/i.test(titleText) ? "import" : "export");
    return shell(a);
  }

  // A list row. The status is carried by the icon's shape, not colour:
  // ✓ filled · ✕ outlined · ! outlined · — = ? dashed · • bullet.
  function lineRow(dotChar, dotColor, text, meta, sub) {
    var kind = { "✓": "ok", "✕": "bad", "!": "warn", "•": "bullet", "○": "bullet alt" }[dotChar] || "skip";
    var row = el("div", "rs-line" + (kind === "skip" ? " skip" : ""));
    var d = el("span", "rs-line-dot " + kind, kind.indexOf("bullet") === 0 ? "" : dotChar);
    d.setAttribute("aria-hidden", "true");
    row.appendChild(d);
    var body = el("div", "rs-line-body");
    body.appendChild(el("div", "rs-line-label", text));
    if (sub) body.appendChild(el("div", "rs-line-sub", sub));
    row.appendChild(body);
    if (meta) row.appendChild(el("span", "rs-line-meta", meta));
    return row;
  }

  // One field in the import review: counts + an expandable list of changed lines.
  function diffBlock(title, diff, same) {
    var wrap = el("div", "rs-diff" + (same ? " rs-same" : ""));
    var head = el("div", "rs-diff-h");
    head.appendChild(el("span", "rs-diff-dot", same ? "=" : "→"));
    head.appendChild(el("span", "rs-diff-name", title));
    var counts = el("span", "rs-diff-n");
    if (same) counts.textContent = "same as now — skipped";
    else if (!diff) counts.textContent = "will overwrite";
    else if (diff.skipped) counts.textContent = "very large — will overwrite";
    else {
      counts.appendChild(el("span", "rs-plus", "+" + diff.add));
      counts.appendChild(el("span", "rs-minus", "−" + diff.del));
    }
    head.appendChild(counts); wrap.appendChild(head);
    var changed = diff ? (diff.add + diff.del) : 0;
    if (!same && diff && !diff.coarse && changed > 0) {
      var toggle = el("button", "rs-view-changes", "See changes");
      toggle.type = "button"; toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-label", "See changes in " + title);
      var pre = el("div", "rs-diff-pre"); pre.hidden = true;
      var shown = 0, cap = 60;
      for (var i = 0; i < diff.ops.length && shown < cap; i++) {
        var op = diff.ops[i]; if (op.t === " ") continue;
        pre.appendChild(el("div", op.t === "+" ? "rs-dl-add" : "rs-dl-del", (op.t === "+" ? "+ " : "− ") + op.v));
        shown++;
      }
      if (changed > cap) pre.appendChild(el("div", "rs-dl-more", "…and " + (changed - cap) + " more changed lines"));
      toggle.addEventListener("click", function () {
        pre.hidden = !pre.hidden;
        toggle.textContent = pre.hidden ? "See changes" : "Hide changes";
        toggle.setAttribute("aria-label", (pre.hidden ? "See changes in " : "Hide changes in ") + title);
        toggle.setAttribute("aria-expanded", pre.hidden ? "false" : "true");
      });
      wrap.appendChild(toggle); wrap.appendChild(pre);
    } else if (!same && diff && diff.coarse) {
      wrap.appendChild(el("div", "rs-diff-note", "large section — showing counts only"));
    }
    return wrap;
  }

  function renderImportPlan(plan, curMap, src, ropts, at) {
    // The bot (or page) this review was read on: Confirm only writes there (as backupIsHere).
    at = at || { botId: pageBotId(), pageKey: pageKeyNow() };
    // Kept if the panel is closed, so reopening Import shows the same review.
    _pendingReview = plan && !plan.error && plan.matched && plan.matched.length ? { plan: plan, curMap: curMap, src: src, ropts: ropts, botId: at.botId, pageKey: at.pageKey } : null;
    _pendingMpConfirm = null;
    freshPanel("Import — review");
    if (ropts && ropts.changed) {
      panel.appendChild(callout("warn", null, "The page changed after you opened this review, so the review was refreshed. Check it, then confirm again."));
    }
    if (plan && plan.error) {
      panel.appendChild(callout("bad", "We couldn't use that file", plan.error));
      addCloseRow();
      return;
    }
    if (plan.detected) {
      var det = el("div", "rs-detected");
      det.appendChild(el("b", null, "Detected:"));
      det.appendChild(document.createTextNode(" "));
      det.appendChild(el("span", "rs-pill", plan.detected));
      det.appendChild(document.createTextNode(" → "));
      det.appendChild(el("span", "rs-pill", isTwoField() ? tFM() + " + " + tMP() : "5 buckets"));
      panel.appendChild(det);
    }
    // A field is "same" when the file's text equals what's on the page now —
    // the same test Confirm uses to skip it.
    function isSame(m) { return !!curMap && normForDiff(curMap[m.sec.key] || "").trim() === normForDiff(m.file.text || "").trim(); }
    var changedN = 0;
    plan.matched.forEach(function (m) {
      var same = isSame(m);
      if (!same) changedN++;
      var diff = curMap ? lineDiff(curMap[m.sec.key] || "", m.file.text || "") : null;
      panel.appendChild(diffBlock(m.sec.title, diff, same));
    });
    plan.missing.forEach(function (t) { panel.appendChild(lineRow("—", null, t, "no file — kept as is")); });
    plan.unmatched.forEach(function (n) { panel.appendChild(lineRow("?", null, String(n).replace(/\p{Cf}/gu, ""), "unmatched — skipped")); });
    if ((plan.notes || []).length) {
      var notes = el("div", "rs-notes");
      plan.notes.forEach(function (n) {
        var bad = /emptied|NOT imported|isn't organised|couldn't|could not/i.test(n);
        notes.appendChild(callout(bad ? "warn" : "info", null, n));
      });
      panel.appendChild(notes);
    }

    var foot = footer();
    var row = el("div", "rs-row");
    if (!plan.matched.length) {
      foot.appendChild(callout("bad", null, "Nothing in this file matched " +
        (isTwoField() ? tFM() + " / " + tMP() : "the five buckets") + ". Check the file names."));
    } else if (!changedN) {
      foot.appendChild(callout("info", null, "Nothing to change — every field already matches the file."));
    } else {
      var c = callout("warn", null, null);
      var t = c.lastChild;
      t.appendChild(document.createTextNode("Confirm replaces "));
      t.appendChild(el("b", null, changedN === 1 ? "1 field" : changedN + " fields"));
      t.appendChild(document.createTextNode(". Nothing is saved until you press " + tSave() + " on the page."));
      foot.appendChild(c);
    }
    var cancel;
    if (plan.matched.length) {
      var go = el("button", "rs-btn rs-btn-primary", "Confirm import");
      go.disabled = !changedN;
      go.addEventListener("click", async function () {
        if (go.disabled) return;
        if (!backupIsHere(at)) { toast("This review was made on another bot — open that bot to import, or choose the file again here.", null, "info"); return; }
        // One page-driving task at a time (export tour, Magic Port, replace-all).
        if (typeof ppLock === "function" && !ppLock("import")) { toast(BUSY_MSG, null, "info"); return; }
        var locked = true, unlock = function () { if (locked && typeof ppUnlock === "function") ppUnlock("import"); locked = false; };
        var keepF = focusKeeper();   // backup + write drive the page; focus comes back to the results
        go.disabled = true; cancel.disabled = true;
        var review0 = _pendingReview;   // put back if this stops before writing
        _pendingReview = null;
        // Only write fields that actually change — identical ones are left
        // untouched (faster, and nothing to go wrong on a 20k-char bucket).
        var same = [];
        var toWrite = plan.matched.filter(function (m) {
          if (isSame(m)) { same.push({ title: m.sec.title, ok: true, skipped: true }); return false; }
          return true;
        });
        // Auto-backup the current buckets BEFORE overwriting anything.
        go.textContent = "Backing up…";
        var gen0 = opGen;
        // Backup, stale-review check, write and the after-read, all in one go.
        // The snapshot is only committed as THE backup once the write starts: a
        // review that turns out stale, or a backup that couldn't be read, writes
        // nothing and must not replace the backup of the previous import.
        var job = async function () {
          var backup;
          try {
            backup = await runExclusive(function () { return snapshotBuckets("import"); });
          } catch (e) {
            return { stop: (e && e.busy) ? ppBusyText() : "Couldn't read the fields on the page for the backup — nothing was written." };
          }
          // An empty read while the review saw text means the editors weren't
          // read (not mounted, another section) — never write without a real backup.
          var hadText = !!curMap && Object.keys(curMap).some(function (k) { return meaningful(curMap[k]); });
          var bkText = (backup.sections || []).some(function (c) { return c && meaningful(c.text); });
          if (hadText && !bkText) return { stop: "Couldn't read the current fields for the backup (they came back empty) — nothing was written. Open the prompt on the page and try again." };
          if (backup.partial) return { stop: "Couldn't read a whole field for the backup (the copy came back cut short) — nothing was written. Try again." };
          // Someone edited a field after this review opened → don't write a stale
          // plan; refresh the review against what's on the page now.
          if (curMap && src) {
            var now = {};
            (backup.sections || []).forEach(function (c) { now[c.key] = c.text || ""; });
            var drift = plan.matched.some(function (m) {
              return normForDiff(now[m.sec.key] || "").trim() !== normForDiff(curMap[m.sec.key] || "").trim();
            });
            if (drift) return { drift: now };
          }
          _lastBackup = backup;
          if (backup.short && backup.short.length) {
            var shortNames = backup.short.slice();
            setTimeout(function () { toast("The backup of " + shortNames.join(", ") + " came back a bit shorter than the field showed — check it before relying on Undo.", null, "info"); }, 1800);
          }
          go.textContent = "Importing…";
          var res = await runImport(toWrite);
          // Undo puts back only the fields this import actually wrote.
          backup.importedKeys = toWrite.filter(function (m, i) { return res[i] && res[i].ok; }).map(function (m) { return m.sec.key; });
          // Remember what the import left on the page, so Undo can tell whether
          // the user edited those fields afterwards.
          try {
            var aft = await runExclusive(function () { return collectSections("import"); });
            backup.after = {};
            aft.forEach(function (c) { backup.after[c.key] = c.text || ""; });
          } catch (e) {}
          return { res: res };
        };
        var out;
        try {
          // New layout, another section open: the prompt editors exist only on
          // the Prompt section — do it all there, then come back.
          if (isTwoField()) {
            var rp = await d2OnPromptSection(job, "import");
            out = rp.ok ? rp.value : { stop: rp.why === "busy" ? ppBusyText() : "Couldn't open the Prompt section — nothing was written." };
          } else out = await job();
        } catch (err) {
          unlock();
          showImportResults([{ title: "Error", ok: false, reason: (err && err.message) || "failed" }], {}, gen0); keepF();
          return;
        }
        if (out.stop) {
          unlock();
          _pendingReview = review0;
          if (gen0 === opGen && UI.card) { go.disabled = false; go.textContent = "Confirm import"; cancel.disabled = false; }
          toast(out.stop, null, "info"); keepF();
          return;
        }
        if (out.drift) {
          unlock();
          var fresh = resolveImportPlan(src, out.drift);
          if (gen0 === opGen && UI.card) renderImportPlan(fresh, out.drift, src, { changed: true }, at);
          // Panel closed / tab changed meanwhile: keep the refreshed review for next time.
          else if (fresh && !fresh.error && fresh.matched && fresh.matched.length) _pendingReview = { plan: fresh, curMap: out.drift, src: src, ropts: { changed: true }, botId: at.botId, pageKey: at.pageKey };
          return;
        }
        var order = plan.matched.map(function (m) { return m.sec.title; });
        var all = out.res.concat(same).sort(function (x, y) { return order.indexOf(x.title) - order.indexOf(y.title); });
        unlock();
        showImportResults(all, {}, gen0); keepF();
      });
      row.appendChild(go);
    }
    cancel = el("button", "rs-btn rs-btn-ghost", plan.matched.length ? "Cancel" : "Try another file");
    cancel.addEventListener("click", function () { _pendingReview = null; renderImportHome(); });
    row.appendChild(cancel);
    foot.appendChild(row);
  }

  // ---- Save to Dash5 (clicks Dash5's own top-right Save button) -----------
  function findDash5SaveButton() {
    var btns = [].slice.call(document.querySelectorAll("button, [role='button']"));
    var cands = btns.filter(function (b) {
      var tx = (b.textContent || "").replace(/\s+/g, " ").trim();
      if (!/^save$/i.test(tx)) return false;
      var r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!cands.length) return null;
    // Prefer the top-most, then right-most (Dash5's Save sits top-right).
    cands.sort(function (a, b) {
      var ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (ra.top - rb.top) || (rb.left - ra.left);
    });
    return cands[0];
  }
  function isBtnDisabled(b) { return !b || b.disabled || b.getAttribute("aria-disabled") === "true"; }
  function saveToDash5() {
    // POC: PromptPort never saves a template — Save changes stays the user's.
    if (isPoc()) { toast("Check the text, then press Save changes at the bottom of the page to keep it (Cancel drops it).", null, "info"); return; }
    // New 2-field layout: the one page-wide Save in the "Unsaved changes" bar.
    if (isTwoField() && d2NewUi()) {
      var MPD = window.MagicPortDom;
      if (!MPD.v2SaveBar()) { toast("Nothing to save — the page shows no unsaved changes."); return; }
      toast("Saving…");
      var seq0 = _toastSeq;
      MPD.v2SaveAll(15000).then(function (r) {
        if (seq0 !== _toastSeq && r.state === "saved") return;
        var g = twoFieldEditors(), tbl = !!((g.fm && g.fm.querySelector("table")) || (g.mp && g.mp.querySelector("table")));
        if (r.state === "saved" || r.state === "none") toast("Saved.");
        else if (r.state === "failed" || r.state === "blocked")
          toast("Save rejected: " + (r.text || "the page refused the save") +
            (tbl ? " — the prompt holds a table, and this dashboard can fail to save tables; turn it into a list and save again." : ""), null, "info");
        else toast("The dashboard didn't confirm the save — check the Prompt by hand.", null, "info");
      }, function () { toast("Clicked Save — please confirm on the page.", null, "info"); });
      return;
    }
    var btn = findDash5SaveButton();
    if (!btn) { toast("Couldn't find the page's Save button — please Save on the page."); return; }
    if (isBtnDisabled(btn)) { toast("Nothing to save — the page shows no unsaved changes."); return; }
    try { btn.scrollIntoView({ block: "center" }); } catch (e) {}
    // Only toasts that appear after this snapshot count (a stale "saved" toast never does).
    var MPD5 = window.MagicPortDom, two = isTwoField();
    var before = MPD5 && MPD5.toastSnapshot ? MPD5.toastSnapshot() : null;
    btn.click();
    toast("Saving…");
    var seq = _toastSeq;
    if (!before || !MPD5.waitToastResult) { toast("Clicked Save — please confirm on the page.", null, "info"); return; }
    (async function () {
      // A Save that is disabled may still be saving: wait for the page's own
      // answer. The 2-field page answers every save with a toast; the 5-field
      // page may not, so there a quiet, finished save that leaves Save
      // disabled (nothing left to save) counts as saved.
      var r = await MPD5.waitToastResult(/saved|updated|success/i, two ? 15000 : 6000, before);
      if (MPD5.waitSaveIdle) await MPD5.waitSaveIdle(15000);
      if (r.state !== "fail") {
        var late = MPD5.freshToastTexts(before).filter(function (t) { return MPD5.TOAST_FAIL.test(t); })[0];
        if (late) r = { state: "fail", text: late };
      }
      if (r.state === "fail") { toast("Save rejected: " + r.text, null, "info"); return; }
      if (seq !== _toastSeq) return;   // a newer message is showing — don't cover it
      if (r.state === "ok" || (!two && isBtnDisabled(findDash5SaveButton()))) toast("Saved.");
      else toast("The dashboard didn't confirm the save — check the page by hand.", null, "info");
    })().catch(function () { toast("Clicked Save — please confirm on the page.", null, "info"); });
  }

  function renderImportResults(results, opts) {
    opts = opts || {};
    freshPanel(opts.undone ? "Import — undo complete" : "Import results");
    var okN = results.filter(function (r) { return r.ok && !r.skipped; }).length;
    var badN = results.filter(function (r) { return !r.ok; }).length;
    var head = el("div", "rs-donehead");
    head.innerHTML = badN && !okN ? IC.err.replace(/width="24" height="24"/, 'width="42" height="42" class="rs-shake"') : IC.done;
    if (!badN && okN && !opts.undone) FX.celebrate(head);
    var ht = el("div");
    ht.appendChild(el("div", "rs-donehead-t", opts.undone ? (okN ? "Restored on the page" : "Nothing was restored")
      : (okN ? "Written into the page" : (badN ? "Nothing was written" : "Nothing changed"))));
    ht.appendChild(el("div", "rs-donehead-s", okN ? "Not saved yet — press " + tSave() + " on the page." : "The page was left as it was."));
    head.appendChild(ht);
    panel.appendChild(head);
    results.forEach(function (r) {
      if (r.skipped) panel.appendChild(lineRow("=", null, r.title, "unchanged — left as is"));
      else if (r.ok && r.warn) panel.appendChild(lineRow("!", null, r.title, null, (opts.undone ? "restored" : "written") + " · " + r.warn));
      else if (r.ok) panel.appendChild(lineRow("✓", null, r.title, opts.undone ? "restored" : "written"));
      else panel.appendChild(lineRow("✕", null, r.title, null, r.reason || "failed"));
    });
    panel.appendChild(el("div", "rs-note", opts.undone
      ? "Restored to the content from just before the import. Review it, then press " + tSave() + " on the page to keep it."
      : "Content written. Review it, then press " + tSave() + " on the page to keep it. If a field shows ✕, check it on the page and import again."));
    if (okN) setLinks(true);   // an action finished — show the author links

    // Safety net: a backup of the pre-import fields is held in memory. Only two
    // actions here — Undo and Download backup.
    // (nothing written → nothing to undo)
    if (_lastBackup && !opts.undone && okN) {
      appendBackupActions(footer(), "Backup kept — " + backupWhat() +
        " as they were " + friendlyTime(_lastBackup.when) + ", just before this import.");
    }
  }
  function appendBackupActions(foot, text) {
    if (!backupIsHere(_lastBackup)) return;   // another bot's backup: no Undo here
    {
      foot.appendChild(callout("ok", null, text));
      var srow = el("div", "rs-row");
      var undo = el("button", "rs-btn rs-btn-danger");
      undo.innerHTML = IC.undo; undo.appendChild(document.createTextNode("Undo import"));
      undo._gen = opGen;
      undo.addEventListener("click", async function () {
        if (undo.disabled) return;
        if (!backupIsHere(_lastBackup)) { toast("This backup belongs to another bot — open that bot to undo, or download the backup.", null, "info"); return; }
        if (_lastBackup && _lastBackup.after && !undo._confirmed) {
          undo.disabled = true; var lbl = undo.lastChild; lbl.textContent = "Checking…";
          var edited = [];
          try {
            var curS = await runExclusive(collectSections), curNow = {};
            curS.forEach(function (c) { curNow[c.key] = c.text || ""; });
            edited = (_lastBackup.importedKeys || []).filter(function (k) {
              return normForDiff(curNow[k] || "").trim() !== normForDiff(_lastBackup.after[k] || "").trim();
            }).map(function (k) { var t = targetByKey(k); return t ? t.title : k; });
          } catch (e) {
            // couldn't check for later edits: say so and ask for a second press
            undo.disabled = false; undo._confirmed = true; lbl.textContent = "Undo anyway";
            toast((e && e.busy ? String(e.message || ppBusyText()) : readFailText(e)) + " — couldn't check for edits made after the import.", null, "info");
            return;
          }
          undo.disabled = false;
          if (edited.length) {
            undo._confirmed = true; lbl.textContent = "Undo anyway";
            footer().insertBefore(callout("warn", null, "You changed " + edited.join(", ") + " after the import. Undo will replace those edits with the text from before the import."), footer().firstChild);
            return;
          }
          lbl.textContent = "Undo import";
        }
        setLinks(false); undo._gen = opGen; undoLastImport(undo);
      });
      var dl = el("button", "rs-btn rs-btn-ghost");
      dl.textContent = "Download backup";
      dl.addEventListener("click", downloadBackup);
      srow.appendChild(undo); srow.appendChild(dl);
      foot.appendChild(srow);
    }
  }
  // Show results — or, if the user moved to another tab (or closed the panel)
  // while it ran, leave them be: a toast says it finished and the Import tab
  // shows the results next time it opens.
  var _pendingResults = null;
  // Work kept in memory when the panel is closed (Escape / ✕ / launcher):
  var _pendingReview = null;      // import review screen
  var _pendingMpConfirm = null;   // Magic Port confirm (config + file; consent is never kept)
  var _pendingMp = null;          // Magic Port results not yet seen / "Not imported" not yet acknowledged
  var _mpRun = null;              // a Magic Port migration is running
  // Leaving or reloading the page mid-migration would cut it off half-way: ask first.
  try {
    // The page sending itself to a login page (session expired) is not the
    // user leaving: no prompt over it. Seen through the Navigation API where the
    // browser has it; elsewhere the prompt stays. Progress is stored either way.
    var _mpToAuthAt = 0;
    if (window.navigation && typeof window.navigation.addEventListener === "function") {
      window.navigation.addEventListener("navigate", function (e) {
        try {
          var u = new URL(e.destination.url);
          var path = u.pathname.replace(/\/+$/, "") || "/";
          if (_mpRun && u.origin === location.origin && /^(\/(accounts|account|auth|users?|identity))?\/(login|log-in|signin|sign-in|sso\/login)$/i.test(path)) _mpToAuthAt = Date.now();
        } catch (x) {}
      });
    }
    window.addEventListener("beforeunload", function (e) {
      if (!_mpRun) return;
      try { if (_mpRun.rec) mpRunSave(_mpRun.rec); } catch (x) {}
      if (_mpToAuthAt && Date.now() - _mpToAuthAt < 5000) return;
      e.preventDefault(); e.returnValue = "A Magic Port migration is running.";
      return e.returnValue;
    });
    window.addEventListener("pagehide", function () {
      try { if (_mpRun && _mpRun.rec) mpRunSave(_mpRun.rec); } catch (x) {}
      try { if (_mpXtab) { mpXtabRelease(_mpXtab); _mpXtab = null; } } catch (x) {}   // a reload frees the bot at once
    });
  } catch (e) {}
  var _findState = null;          // Find / Replace text and options
  var _lastReplace = null;        // { rs, repAt, tot }: the last replace that can still be undone
  function showImportResults(results, opts, gen0) {
    var okN = results.filter(function (r) { return r.ok && !r.skipped; }).length;
    if (UI.card && currentTab === "import" && (gen0 == null || gen0 === opGen)) { renderImportResults(results, opts); return; }
    _pendingResults = { results: results, opts: opts };
    if (okN) setLinks(true);
    toast((opts && opts.undone ? "Undo finished — " : "Import finished — ") + okN + (okN === 1 ? " field " : " fields ") +
      (opts && opts.undone ? "restored" : "written") + ". Open Import to review.");
  }
  function friendlyTime(d) {
    d = d || new Date();
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return "at " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  function addCloseRow() {
    var row = el("div", "rs-row");
    var again = el("button", "rs-btn rs-btn-ghost", "Try another file");
    again.addEventListener("click", renderImportHome);
    var close = el("button", "rs-btn rs-btn-ghost", "Close");
    close.addEventListener("click", closePanel);
    again.className = "rs-btn rs-btn-primary";
    row.appendChild(again); row.appendChild(close); footer().appendChild(row);
  }

  // ---- find & replace panel ----------------------------------------------
  function mkInput(ph) {
    var e = el("input", "rs-input"); e.type = "text"; e.placeholder = ph; return e;
  }
  function fieldRow(labelText, inputEl) {
    var wrap = el("div", "rs-field");
    wrap.appendChild(el("div", "rs-flabel", labelText));
    wrap.appendChild(inputEl);
    return wrap;
  }
  function whatsThis(label, text) {
    var d = document.createElement("details"); d.className = "rs-wt";
    var sm = document.createElement("summary"); sm.textContent = label;
    var p = document.createElement("p"); p.textContent = text;
    d.appendChild(sm); d.appendChild(p);
    return d;
  }
  function mkCheck(labelText) {
    var wrap = el("label", "rs-check");
    var input = document.createElement("input"); input.type = "checkbox"; input.setAttribute("role", "switch");
    var trk = el("span", "rs-trk"); trk.setAttribute("aria-hidden", "true");
    wrap.appendChild(input); wrap.appendChild(trk); wrap.appendChild(el("span", null, labelText));
    return { wrap: wrap, input: input };
  }
  function mkBtn(text, styleObj, onClick) {
    var b = document.createElement("button");
    b.textContent = text; style(b, styleObj);
    b.addEventListener("click", onClick);
    return b;
  }

  function renderFindReplace() {
    ++opGen; // supersede any in-flight panel refresh
    freshPanel("Find & replace — 5 buckets");
    function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }
    var findIn = mkInput("Find…");
    var repIn = mkInput("Replace with… (leave blank to just find)");
    findIn.setAttribute("aria-label", "Find"); repIn.setAttribute("aria-label", "Replace with");

    // Cmd+F-style: the match counter and ▲ ▼ sit on the Find field's own row.
    var findRow = el("div", "rs-findrow");
    var counter = el("span", "rs-counter", "");
    counter.setAttribute("aria-live", "polite");
    var prevBtn = el("button", "rs-iconbtn", "▲"); prevBtn.title = "Previous match (Shift+Enter)"; prevBtn.setAttribute("aria-label", "Previous match");
    var nextBtn = el("button", "rs-iconbtn", "▼"); nextBtn.title = "Next match (Enter)"; nextBtn.setAttribute("aria-label", "Next match");
    var nav = el("div", "rs-findnav");
    prevBtn.innerHTML = IC.up; nextBtn.innerHTML = IC.down;
    nav.appendChild(counter); nav.appendChild(prevBtn); nav.appendChild(nextBtn);
    findRow.appendChild(findIn); findRow.appendChild(nav);
    panel.appendChild(fieldRow("Find", findRow));
    panel.appendChild(fieldRow("Replace", repIn));

    var optRow = el("div", "rs-opts");
    var mc = mkCheck("Match case");
    var ww = mkCheck("Whole word");
    optRow.appendChild(mc.wrap); optRow.appendChild(ww.wrap);
    panel.appendChild(optRow);

    var result = el("div", "rs-result");
    panel.appendChild(result);

    var hint = whatsThis("How does Find work?", "Searches live as you type — matches highlight yellow, the current one orange. Enter / Shift+Enter jump between them. Variable chips are skipped — Find and Replace never touch them. Replace all shows how many matches it will change and asks first; right after, Undo replace puts the fields back. For big changes, export a backup first.");
    panel.appendChild(hint);

    function opts() { return { matchCase: mc.input.checked, wholeWord: ww.input.checked }; }
    // Typed text survives closing the panel / switching tabs.
    var restored = !!(_findState && _findState.q);   // restored text isn't searched until asked (no stale count)
    if (_findState) { findIn.value = _findState.q || ""; repIn.value = _findState.r || ""; mc.input.checked = !!_findState.mc; ww.input.checked = !!_findState.ww; }
    function keep() { _findState = { q: findIn.value, r: repIn.value, mc: mc.input.checked, ww: ww.input.checked }; }
    [findIn, repIn].forEach(function (i) { i.addEventListener("input", keep); });
    [mc.input, ww.input].forEach(function (i) { i.addEventListener("change", keep); });
    function updateCounter() {
      var n = _findRanges.length;
      counter.textContent = findIn.value.trim() && !restored ? (n ? (_findIdx >= 0 ? (_findIdx + 1) + "/" + n : String(n)) : "0/0") : "";
      prevBtn.disabled = nextBtn.disabled = n < 1;
    }
    prevBtn.addEventListener("click", function () { if (_findRanges.length) { stepFind(-1); updateCounter(); } });
    nextBtn.addEventListener("click", function () { if (_findRanges.length) { stepFind(1); updateCounter(); } });
    updateCounter();

    function setResult(headText, empty) {
      result.innerHTML = "";
      if (headText) result.appendChild(el("div", empty ? "rs-result-empty" : "rs-result-h", headText));
    }

    function renderCounts(res) {
      if (res && res.offPrompt && !res.searched) {
        setResult(res.notOpened === "busy" ? ppBusyText()
          : res.notOpened ? "Couldn't open the Prompt section — open it, then search again."
          : isTwoField() ? "The Prompt section isn't open — press Find to search it (PromptPort opens it, then comes back here)."
          : "The Prompt section isn't open — press Find to open it and search there.", true);
        return;
      }
      if (!res || !res.total) { setResult("No matches.", true); return; }
      setResult(plural(res.total, "match", "matches") + " in " + (isTwoField() ? plural(res.per.length, "field", "fields") : plural(res.per.length, "bucket", "buckets")) + ":");
      res.per.forEach(function (p, i) { result.appendChild(lineRow(i % 2 ? "○" : "•", null, p.title, p.count + "×")); });
      if (!res.supported) {
        result.appendChild(callout("warn", null, "Counts are accurate, but this browser can't highlight matches on the page."));
      } else if (res.boxNav) {
        result.appendChild(el("div", "rs-muted", "These are plain text boxes, so matches aren't highlighted — the arrow buttons select each one in its box."));
      } else if (res.unpainted) {
        result.appendChild(el("div", "rs-muted", plural(res.unpainted, "match is", "matches are") + " inside a plain text box, which can't be highlighted."));
      }
      if (res.searched) result.appendChild(el("div", "rs-muted", "Found on the Prompt section — open it to see the matches highlighted."));
    }

    // explicit = the Find button / Enter (may open the Prompt section on the new layout).
    function doFind(explicit) {
      if (!findIn.isConnected) return;   // this Find screen was left — paint nothing on the page
      restored = false;
      var q = findIn.value;
      if (!q.trim()) {
        if (explicit === true && !q.length) { setResult("Type something to find first.", true); clearHighlights(); updateCounter(); try { findIn.focus(); } catch (e) {} return; }
        if (q.length) { setResult("Type a word or phrase — spaces alone aren't searched.", true); clearHighlights(); updateCounter(); return; } setResult(""); clearHighlights(); updateCounter(); return; }
      var fo = opts(); if (explicit === true) fo.navigate = true;
      runExclusive(function () { return findAll(q, fo); }).then(function (res) {
        if (!findIn.isConnected) { if (currentTab !== "find") clearHighlights(); return; }
        if (findIn.value !== q) return;   // superseded by newer typing; its own search paints

        renderCounts(res); updateCounter();
      }).catch(function () { setResult("Search failed.", true); });
    }

    // Live, incremental search as you type (like Cmd+F).
    var findTimer = null;
    findIn.addEventListener("input", function () {
      if (findTimer) clearTimeout(findTimer);
      findTimer = setTimeout(doFind, 180);
    });
    // Enter = next match, Shift+Enter = previous (falls back to a fresh find).
    findIn.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        // POC: Enter only searches — stepping puts the cursor in the prompt box,
        // where the next Enter would type a new line into the prompt
        if (_findRanges.length && !isPoc()) { stepFind(e.shiftKey ? -1 : 1); updateCounter(); }
        else doFind(true);
      }
    });
    // Keep highlights in sync when the options change.
    mc.input.addEventListener("change", doFind);
    ww.input.addEventListener("change", doFind);

    var row = el("div", "rs-row");
    var findBtn = mkBtn("Find", primaryBtn(), function () { doFind(true); });
    // After a replace / undo: search again so the counter and highlights match
    // the page — without wiping the replace report in the result area.
    function quietRefresh(q, o) {
      if (!findIn.isConnected || !q || !q.trim()) { clearHighlights(); updateCounter(); return; }
      runExclusive(function () { return findAll(q, o); }).then(function (res) {
        if (!findIn.isConnected) { if (currentTab !== "find") clearHighlights(); return; }
        if (findIn.value !== q) return;   // newer typing searches on its own
        restored = false;
        if (res && res.offPrompt) { counter.textContent = ""; prevBtn.disabled = nextBtn.disabled = true; return; }
        updateCounter();
      }).catch(function () { updateCounter(); });
    }
    function sameOpts(a, b) { return !!a.matchCase === !!b.matchCase && !!a.wholeWord === !!b.wholeWord; }
    function listNames(a) { return a.length < 2 ? (a[0] || "") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1]; }

    // Step 1 — count, then ask: "Replace N matches in <fields>?"
    var confirmBox = null;
    repIn.addEventListener("input", function () { if (confirmBox && confirmBox.isConnected) { setResult(""); confirmBox = null; } });
    var repBtn = mkBtn("Replace all", secondaryBtn(), function () {
      var q = findIn.value;
      if (!q.trim()) { setResult("Type something to find first.", true); try { findIn.focus(); } catch (e) {} return; }
      if (findTimer) { clearTimeout(findTimer); findTimer = null; }   // a pending live search must not overwrite the replace result
      if (typeof ppBusy === "function" && ppBusy()) { toast(BUSY_MSG, null, "info"); return; }
      var o = opts(), r = repIn.value;
      if (r === q && o.matchCase) { setResult("The replacement is the same as the text — nothing would change.", true); return; }
      var at = { botId: pageBotId(), pageKey: pageKeyNow() };
      repBtn.disabled = true; repBtn.textContent = "Counting…";
      setResult("Counting matches…", true);
      runExclusive(function () { return findAll(q, { matchCase: o.matchCase, wholeWord: o.wholeWord, navigate: true }); }).then(function (res) {
        repBtn.disabled = false; repBtn.textContent = "Replace all";
        if (!findIn.isConnected) return;
        restored = false; updateCounter();
        if (res && res.offPrompt && !res.searched) { renderCounts(res); return; }
        if (!res || !res.total) { setResult("No matches — nothing to replace.", true); return; }
        showConfirm(q, r, o, res, at);
      }).catch(function () { repBtn.disabled = false; repBtn.textContent = "Replace all"; setResult("Couldn't count the matches — try again.", true); });
    });
    function showConfirm(q, r, o, res, at) {
      setResult("");
      var names = res.per.map(function (p) { return p.title; });
      var body = el("div");
      body.appendChild(el("div", null, r ? "“" + q + "” → “" + r + "”" : "“" + q + "” → removed (the Replace box is empty)"));
      body.appendChild(el("div", "rs-muted", "Right after, an Undo replace button can put the fields back (as long as you haven't edited them since)."));
      if (res.total >= 2000) body.appendChild(el("div", "rs-muted", "That's a lot of matches — the page may pause for a few seconds while it writes."));
      var brow = el("div", "rs-row");
      var go = el("button", "rs-btn rs-btn-primary", "Replace");
      var no = el("button", "rs-btn rs-btn-ghost", "Cancel");
      brow.appendChild(go); brow.appendChild(no); body.appendChild(brow);
      confirmBox = callout("warn", "Replace " + plural(res.total, "match", "matches") + " in " + listNames(names) + "?", body);
      result.appendChild(confirmBox);
      no.addEventListener("click", function () { confirmBox = null; setResult("Cancelled — nothing was changed.", true); try { repBtn.focus(); } catch (e) {} });
      go.addEventListener("click", function () {
        if (go.disabled) return;
        if (findIn.value !== q || repIn.value !== r || !sameOpts(opts(), o)) { confirmBox = null; setResult("The boxes changed — press Replace all again.", true); return; }
        if (!backupIsHere(at)) { confirmBox = null; setResult("This is a different bot now — press Replace all again.", true); return; }
        confirmBox = null;
        doReplace(q, r, o, at);
      });
      try { go.focus(); } catch (e) {}
    }

    // Step 2 — write, then report per field (nothing "done" until the page took it).
    function runUndoReplace(rs, repAt, ubtn) {
      if (ubtn.disabled) return;
      if (!backupIsHere(repAt)) { toast("This replace was made on another bot — open that bot to undo it.", null, "info"); return; }
      ubtn.disabled = true; ubtn.textContent = "Undoing…";
      if (typeof ppLock === "function" && !ppLock("replace")) { ubtn.disabled = false; ubtn.textContent = "Undo replace"; toast(BUSY_MSG, null, "info"); return; }
      runExclusive(function () { return undoReplaceAll(rs); }).then(function (us) {
        function names(a) { return a.map(function (u) { return u.title; }).join(", "); }
        var changed = us.filter(function (u) { return u.changed; });
        var ubad = us.filter(function (u) { return !u.ok && !u.changed; });
        var done = us.filter(function (u) { return u.ok; });
        var msg = [];
        if (changed.length) msg.push("The field was edited after the replace — undo skipped for: " + names(changed) + " (your edits are kept).");
        if (ubad.length) msg.push("Couldn't undo in: " + names(ubad) + " — click into the field once, then press Undo replace again.");
        if (!msg.length) msg.push("Replace undone — the fields are back as they were.");
        else if (done.length) msg.unshift("Undone in: " + names(done) + ".");
        if (!ubad.length && _lastReplace && _lastReplace.rs === rs) _lastReplace = null;   // nothing left to undo
        setResult(msg.join(" "), !!(changed.length || ubad.length));
        quietRefresh(findIn.value, opts());
      }).catch(function () { setResult("Undo failed.", true); }).then(function () { if (typeof ppUnlock === "function") ppUnlock("replace"); });
    }
    function doReplace(q, r, o, repAt) {
      // Shared busy lock (an import / export / Magic Port is running → wait).
      if (typeof ppLock === "function" && !ppLock("replace")) { toast(BUSY_MSG, null, "info"); return; }
      repBtn.disabled = true; repBtn.textContent = "Replacing…";
      setResult("Replacing…", true);
      setLinks(false);   // a new activity started
      function onStep(title, i, n) {
        if (!result.isConnected) return;
        setResult("Replacing in " + title + (n > 1 ? " (field " + (i + 1) + " of " + n + ")" : "") + "… a long prompt can take a few seconds.", true);
      }
      runExclusive(function () { return replaceAllBuckets(q, r, o, onStep); }).then(function (rs) {
        if (typeof ppUnlock === "function") ppUnlock("replace");
        var tot = 0; rs.forEach(function (x) { if (x.ok) tot += x.n; });   // only what the page took
        var bad = rs.filter(function (x) { return !x.ok; });
        setResult(rs.notOpened ? (rs.notOpened === "busy" ? ppBusyText() : "Couldn't open the Prompt section — open it, then replace again.")
          : !rs.length ? "Nothing to replace — the matches are gone (the page changed). Search again."
          : tot && !bad.length ? "Replaced " + plural(tot, "occurrence", "occurrences") + ":"
          : tot ? "Replaced " + plural(tot, "occurrence", "occurrences") + " — but not in every field:"
          : "Nothing was replaced:", !tot || !!bad.length);
        rs.forEach(function (x) {
          result.appendChild(lineRow(!x.ok ? "✕" : (x.warn ? "!" : "✓"), null, x.title, x.n + "×", x.ok ? (x.warn || "") : replaceWhyText(x)));
        });
        if (bad.length) result.appendChild(el("div", "rs-muted", "The match counter is up to date. Fix what's noted above, then press Replace all again."));
        var canUndo = rs.some(function (x) { return x.undo; });
        if (tot || canUndo) {
          if (tot) setLinks(true);
          result.appendChild(el("div", "rs-muted", tot ? (isPoc() ? "Review the boxes, then press Save changes on the page — or Undo replace to put them back."
              : "Review the fields, then Save — or Undo replace to put them back. (Replace edits the stored text; a variable chip keeps its own name.)")
            : "A field changed anyway — Undo replace puts it back as it was."));
          var srow = el("div", "rs-row");
          if (tot && !isPoc()) {   // POC: PromptPort never saves — no button that only reminds
            var sbtn = el("button", "rs-btn rs-btn-primary", "Save on page");
            sbtn.addEventListener("click", saveToDash5);
            srow.appendChild(sbtn);
          }
          var ubtn = el("button", "rs-btn rs-btn-ghost", "Undo replace");
          _lastReplace = { rs: rs, repAt: repAt, tot: tot };   // still offered after a tab switch / reopen
          ubtn.addEventListener("click", function () { runUndoReplace(rs, repAt, ubtn); });
          srow.appendChild(ubtn); result.appendChild(srow);
        }
        repBtn.disabled = false; repBtn.textContent = "Replace all";
        quietRefresh(q, o);   // counter + highlights match the page again (partial or failed writes leave matches)
      }).catch(function () {
        if (typeof ppUnlock === "function") ppUnlock("replace");
        repBtn.disabled = false; repBtn.textContent = "Replace all";
        setResult("Replace failed — your text may be unchanged; check the fields.", true);
        quietRefresh(q, o);
      });
    }
    // A replace made earlier on this bot can still be undone after the panel was
    // closed or another tab was opened.
    if (_lastReplace && backupIsHere(_lastReplace.repAt)) {
      var lr = _lastReplace;
      setResult("Last replace: " + plural(lr.tot, "occurrence", "occurrences") + " replaced.");
      var lrow = el("div", "rs-row");
      var lbtn = el("button", "rs-btn rs-btn-ghost", "Undo replace");
      lbtn.addEventListener("click", function () { runUndoReplace(lr.rs, lr.repAt, lbtn); });
      lrow.appendChild(lbtn); result.appendChild(lrow);
    }
    var clearBtn = mkBtn("Clear", secondaryBtn(), function () {
      clearHighlights(); findIn.value = ""; repIn.value = ""; _findState = null; confirmBox = null; setResult(""); updateCounter();
      try { findIn.focus(); } catch (e) {}
    });
    clearBtn.title = "Empty the Find and Replace boxes (the page isn't changed)";

    row.className = "rs-row rs-three";
    row.appendChild(findBtn); row.appendChild(repBtn); row.appendChild(clearBtn);
    footer().appendChild(row);

    setTimeout(function () { if (!UI._kbTab) { try { findIn.focus(); } catch (e) {} } }, 50);
  }

  function primaryBtn() { return { __cls: "rs-btn rs-btn-primary" }; }
  function secondaryBtn() { return { __cls: "rs-btn rs-btn-ghost" }; }
  function style(el, o) {
    if (!o) return;
    if (o.__cls) el.className = o.__cls;
    Object.keys(o).forEach(function (k) { if (k !== "__cls") el.style[k] = o[k]; });
  }

  // ---- popup / toolbar messaging -----------------------------------------
  chrome.runtime.onMessage.addListener(function (req, sender, sendResponse) {
    if (!req || !req.type) return;
    if (req.type === "get-status") {
      askInterceptorForLatest();
      // Outside the dashboard app (e.g. another page of the panel host): no UI here.
      if (!ppInApp()) { sendResponse({ ok: false, offApp: true, sections: [] }); return true; }
      // Lightweight, side-effect-free check: which buckets have an editor on the
      // page right now. Does NOT expand or copy (copying needs a real click).
      var found;
      try {
        if (isTwoField()) {
          var gm = twoFieldEditors();
          found = [{ title: tFM(), found: !!gm.fm }, { title: tMP(), found: !!gm.mp }];
        } else {
          found = window.PPExtract.sectionEditors().map(function (m) {
            return { title: m.title, found: !!m.el };
          });
        }
      } catch (e) { found = []; }
      sendResponse({ ok: true, sections: found });
      return true;
    }
    // The real copy needs the page's user activation, which a popup message does
    // NOT carry. So the popup never copies directly — it opens the on-page panel
    // and the user clicks Download there, guaranteeing a genuine copy.
    if (req.type === "open-panel") {
      if ((!ppInApp() || !ppPanelOn()) && !_mpRun) { sendResponse({ ok: false, offApp: true }); return true; }
      ensureUI(); ppShowHost(true);
      openPanel();
      sendResponse({ ok: true });
      return true;
    }
  });

  // ==========================================================================
  //  POST-CALL ANALYSIS KEYS — Export / Import (v5.1.0)
  // ==========================================================================
  // Two buttons on each dashboard's analysis-keys card (Ringg: Advanced Analysis
  // → "Define required keys for the prompt"; Rezolv voicebot: Post-call analysis
  // → the add-key row), styled with the page's own "Test Analysis" button.
  // Export: a ZIP holding one generic file, post-call-analysis-keys.json —
  // usable on either dashboard. Import (the button, or the panel's Import tab,
  // which recognises the file and opens the analysis section first): adds only
  // the keys the bot does not have, maps types across dashboards, presses the
  // section's own Save and reads the keys back. Keys already on the bot are
  // never changed. Checked live (read-only) 2026-12-02 on both dashboards.
  var AK_FILE = "post-call-analysis-keys.json";
  var AK_MARK = "promptport/post-call-analysis-keys";
  // source.dashboard in a keys file → the name shown in "From: …" (an unknown one shows none)
  var AK_SOURCES = { __proto__: null, ringg: "Ringg", "rezolv-voicebot": "Rezolv voicebot", "rezolv-template": "POC template", promptsmith: "PromptSmith" };
  var AK_MAX = 300;
  // The sample file for the Import tab's "Download sample": an Excel workbook —
  // Keys sheet (name, type, default; one example row; type = a dropdown of the 7
  // types on rows 2–301) + a 4-line "How to use" sheet. Built once and inlined;
  // downloaded as a data: URL (a content script's blob: URL loses the file name).
  var AK_SAMPLE_XLSX_B64 = "UEsDBBQAAAAIAL16gl1Gx01IlQAAAM0AAAAQAAAAZG9jUHJvcHMvYXBwLnhtbE3PTQvCMAwG4L9SdreZih6kDkQ9ip68zy51hbYpbYT67+0EP255ecgboi6JIia2mEXxLuRtMzLHDUDWI/o+y8qhiqHke64x3YGMsRoPpB8eA8OibdeAhTEMOMzit7Dp1C5GZ3XPlkJ3sjpRJsPiWDQ6sScfq9wcChDneiU+ixNLOZcrBf+LU8sVU57mym/8ZAW/B7oXUEsDBBQAAAAIAL16gl0hk0Y16wAAAMsBAAARAAAAZG9jUHJvcHMvY29yZS54bWylkcFOwzAMhl9lyr11mmkTRF0uIE4gITEJxC1KvK1ak0aJUbu3Jy1bB4Ibx/j//NlWahOk6SI+xy5gpAbTYnCtT9KEDTsQBQmQzAGdTmUmfA53XXSa8jPuIWhz1HsEwfkaHJK2mjSMwiLMRnZWWjMrw0dsJ4E1gC069JSgKiu4soTRpT8bpmQmh9TMVN/3Zb+cuLxRBW9Pjy/T8kXjE2lvkKnaGmkiauqiGi8Kp6Gt4VuxPs/+KqBd5AmSTgE37JK8Lu/utw9MCS7WRSUKLrb8Vq4qubp5H10/+q9C19lm1/zDeBGoGn79m/oEUEsDBBQAAAAIAL16gl2ZXJwjEAYAAJwnAAATAAAAeGwvdGhlbWUvdGhlbWUxLnhtbO1aW3PaOBR+76/QeGf2bQvGNoG2tBNzaXbbtJmE7U4fhRFYjWx5ZJGEf79HNhDLlg3tkk26mzwELOn7zkVH5+g4efPuLmLohoiU8nhg2S/b1ru3L97gVzIkEUEwGaev8MAKpUxetVppAMM4fckTEsPcgosIS3gUy9Zc4FsaLyPW6rTb3VaEaWyhGEdkYH1eLGhA0FRRWm9fILTlHzP4FctUjWWjARNXQSa5iLTy+WzF/NrePmXP6TodMoFuMBtYIH/Ob6fkTlqI4VTCxMBqZz9Wa8fR0kiAgsl9lAW6Sfaj0xUIMg07Op1YznZ89sTtn4zK2nQ0bRrg4/F4OLbL0otwHATgUbuewp30bL+kQQm0o2nQZNj22q6RpqqNU0/T933f65tonAqNW0/Ta3fd046Jxq3QeA2+8U+Hw66JxqvQdOtpJif9rmuk6RZoQkbj63oSFbXlQNMgAFhwdtbM0gOWXin6dZQa2R273UFc8FjuOYkR/sbFBNZp0hmWNEZynZAFDgA3xNFMUHyvQbaK4MKS0lyQ1s8ptVAaCJrIgfVHgiHF3K/99Ze7yaQzep19Os5rlH9pqwGn7bubz5P8c+jkn6eT101CznC8LAnx+yNbYYcnbjsTcjocZ0J8z/b2kaUlMs/v+QrrTjxnH1aWsF3Pz+SejHIju932WH32T0duI9epwLMi15RGJEWfyC265BE4tUkNMhM/CJ2GmGpQHAKkCTGWoYb4tMasEeATfbe+CMjfjYj3q2+aPVehWEnahPgQRhrinHPmc9Fs+welRtH2Vbzco5dYFQGXGN80qjUsxdZ4lcDxrZw8HRMSzZQLBkGGlyQmEqk5fk1IE/4rpdr+nNNA8JQvJPpKkY9psyOndCbN6DMawUavG3WHaNI8ev4F+Zw1ChyRGx0CZxuzRiGEabvwHq8kjpqtwhErQj5iGTYacrUWgbZxqYRgWhLG0XhO0rQR/FmsNZM+YMjszZF1ztaRDhGSXjdCPmLOi5ARvx6GOEqa7aJxWAT9nl7DScHogstm/bh+htUzbCyO90fUF0rkDyanP+kyNAejmlkJvYRWap+qhzQ+qB4yCgXxuR4+5Xp4CjeWxrxQroJ7Af/R2jfCq/iCwDl/Ln3Ppe+59D2h0rc3I31nwdOLW95GblvE+64x2tc0LihjV3LNyMdUr5Mp2DmfwOz9aD6e8e362SSEr5pZLSMWkEuBs0EkuPyLyvAqxAnoZFslCctU02U3ihKeQhtu6VP1SpXX5a+5KLg8W+Tpr6F0PizP+Txf57TNCzNDt3JL6raUvrUmOEr0scxwTh7LDDtnPJIdtnegHTX79l125COlMFOXQ7gaQr4Dbbqd3Do4npiRuQrTUpBvw/npxXga4jnZBLl9mFdt59jR0fvnwVGwo+88lh3HiPKiIe6hhpjPw0OHeXtfmGeVxlA0FG1srCQsRrdguNfxLBTgZGAtoAeDr1EC8lJVYDFbxgMrkKJ8TIxF6HDnl1xf49GS49umZbVuryl3GW0iUjnCaZgTZ6vK3mWxwVUdz1Vb8rC+aj20FU7P/lmtyJ8MEU4WCxJIY5QXpkqi8xlTvucrScRVOL9FM7YSlxi84+bHcU5TuBJ2tg8CMrm7Oal6ZTFnpvLfLQwJLFuIWRLiTV3t1eebnK56Inb6l3fBYPL9cMlHD+U751/0XUOufvbd4/pukztITJx5xREBdEUCI5UcBhYXMuRQ7pKQBhMBzZTJRPACgmSmHICY+gu98gy5KRXOrT45f0Usg4ZOXtIlEhSKsAwFIRdy4+/vk2p3jNf6LIFthFQyZNUXykOJwT0zckPYVCXzrtomC4Xb4lTNuxq+JmBLw3punS0n/9te1D20Fz1G86OZ4B6zh3OberjCRaz/WNYe+TLfOXDbOt4DXuYTLEOkfsF9ioqAEativrqvT/klnDu0e/GBIJv81tuk9t3gDHzUq1qlZCsRP0sHfB+SBmOMW/Q0X48UYq2msa3G2jEMeYBY8wyhZjjfh0WaGjPVi6w5jQpvQdVA5T/b1A1o9g00HJEFXjGZtjaj5E4KPNz+7w2wwsSO4e2LvwFQSwMEFAAAAAgAvXqCXZtGA/r5DQAA5XQAABgAAAB4bC93b3Jrc2hlZXRzL3NoZWV0MS54bWyFnV1zGlcWRf8KpWdXBI0+U7Kr4p2ZmjwklYozmWdstSXKQGugNYr//TRI5p57tJf7xZJ6qc8GnBVLsDl989Rtv+zu27af/L1ebXZvT+77/uHH09Pdp/t2vdj90D20m4F87rbrRT98ub073T1s28Xt4aT16rSZTi9O14vl5uTdzeHY79t3N91jv1pu2t+3k93jer3Yfn3frrqntyezk28H/lje3feHA6fvbh4Wd+2Htv/3w3DC8OXpcc7tct1udstuM9m2n9+e/DT7UfPp8zmH7/lr2T7twueT/d352HVf9l/8cvv2ZLq/Ve2q/dTvhyyGD/9r1a5W+1nDbfnvy9iTErs/M37+bfw/D4/AcAM/LnatutV/lrf9/duTq5PJbft58bjq/+ie/tW+3Kvzw8BP3Wp3+HPy9PzN8+nJ5NPjru/WL2cPwevl5vnj4u9vD0c4Y3YGZzQvZzT5DMyYv5wxf76zzzfucNd+XvSLdzfb7mmy3X/7MG7/yeEBOpw+3KPlZv/3+aHfDnQ5nNe/2yzW7c1pP0zaf3366eWs998/q//64M7S9896eYTrE0+HG3y81c3xVjeHSQ1NWu4eut1y/1+Du/HfP3n4fLm5czf/++f9pu/c8vnxls/DkM3zX+vhRsFxvT5eDT47Dj6DwXBcr49Xg8+Pg89hMBzX6+PV4Ivj4AsYDMf1+ng1+PI4+BIGw3G9Pl4NvjoOvoLBcFyvj1eDr4+Dr2EwHNfr49Xg2bT4PYXRBGRAPTz8z2NGwwHIgHp4cXzW0HAAMqAeXjSckYcEZEA9vKg4IxcJyIB6eNFxRj4SkAH18KLkjJwkIAPq4UXLGXlJQAbUw4uaM3KTgAyohxc9Z+QnARlQ/1NWDG3IUAIyoB5eDG3IUAIyoB4e/hUmQwnIgHp4MbQhQwnIgHp4MbQhQwnIgHp4MbQhQwnIgHp4MbQhQwnIgHp4MbQhQwnIgHp4MbQhQwnIgHp4MbQhQwnIgPpHtmLonAwlIAPq4cXQORlKQAbUw4uhczKUgAyoh4cfZfFnWfxhdsTQeTF0ToYSkAH18GLonAwlIAPq4cXQORlKQAbUw4uhczKUgAyohxdD52QoARlQDy+GzslQAjKg/t2nGHpGhhKQAfXwYugZGUpABtTDi6FnZCgBGVAPL4aekaEEZEA9PPzCib9x4q+cI4aeFUPPyFACMqAeXgw9I0MJyIB6eDH0jAwlIAPq4cXQMzKUgAyohxdDz8hQAjKgfhKhGHpOhhKQAfXwYug5GUpABtTDi6HnZCgBGVAPL4aek6EEZEA9vBh6ToYSkAH18PC0ED4vhE8MjRh6Xgw9J0MJyIB6eDH0nAwlIAPq4cXQczKUgAyohxdDz8lQAjKgfjauGHpBhhKQAfXwYugFGUpABtTDi6EXZCgBGVAPL4ZekKEEZEA9vBh6QYYSkAH18GLoBRlKQAbUw8OTt/jsLT59O2LoRTH0ggwlIAPq4cXQCzKUgAyohxdDL8hQAjKgflq7GHpJhhKQAfXwYuglGUpABtTDi6GXZCgBGVAPL4ZekqEEZEA9vBh6SYYSkAH18GLoJRlKQAbUw4uhl2QoARlQDw8vseBrLPgiy4ihl8XQSzKUgAyohxdDL8lQAjKgfn2oGHpFhhKQAfXwYugVGUpABtTDi6FXZCgBGVAPL4ZekaEEZEA9vBh6RYYSkAH18GLoFRlKQAbUw4uhV2QoARlQDy+GXpGhBGRAPTy8EIqvhOJLoSOGXhVDr8hQAjKgfqG1GHpNhhKQAfXwYug1GUpABtTDi6HXZCgBGVAPL4Zek6EEZEA9vBh6TYYSkAH18GLoNRlKQAbUw4uh12QoARlQDy+GXpOhBGRAPbwYek2GEpAB9fBQV8C+AhYWRhsLsbLAnQUuLYy1FqahtjDF3gIROZICQnVhSq4ikSMpINQXpthfICJHUkCoMEyxw0BEjqSAUGOYYo+BiBxJAaHKMMUuAxE5kgJCnWGKfQYiciQFhErDFDsNRORICgi1hin2GojIkVQPCiZz+4jrR+P9o1hA4gYSV5DGTI4lJG4hcQ1ptIcUi0jcROIq0mgXKZaRuI3EdaTRPlIsJHEjiStJo52kWEriVhLXkkZ7SbGYxM0kriaNdpNiOYnbSVxPGu0nxYISN5S4ojTWUZqFktIMW0pI5EgKCCZjUwmJHEkBsU6IJmNdyZEUEEzGxhISOZICgsnYWkIiR1JAMBmbS0jkSAoIJmN7CYkcSQHBZGwwIZEjKSCYjC0mJHIkBQSTscmERI6k4mswGdtMSORICggmY6MJiRxJAcFkbDUhkSMpIJaDuR3M9eAxk0O5aYbtJiRyJAUEk7HhhESOpIBgMrackMiRFBBMxqYTEjmSAoLJ2HZCIkdSQDAZG09I5EhqmQeTsfWERI6kgGAyNp+QyJEUEEzG9hMSOZICgsnYgEIiR1JArPpz15/L/mMmhyLUDJtQSORICggmYxsKiRxJAcFkbEQhkSMpIJiMrSgkciQFBJOxGYVEjtQBoRw1w3YUEjmSAoLJ2JBCIkdSQDAZW1JI5EgKCCZjUwqJHEkBwWRsSyGRIykgvnGH37nDb90ZMzmUpmbYmkIiR1JAMBmbU0jkSAoIJmN7CokcSQHBZGxQIZEjdUAoUc2wRYVEjqSAYDI2qZDIkRQQTMY2FRI5kgKCydioQiJHUkAwGVtVSORICggmY7MKiRxJAfFtePw+PH4j3pjJoWA1w4YVEjmSAoLJ2LJCIkdSQDAZm1ZI5EgdEMpWM2xbIZEjKSCYjI0rJHIkBQSTsXWFRI6kgGAyNq+QyJEUEEzG9hUSOZICgsnYwEIiR1JAMBlbWEjkSAqIb6rld9Xy22rHTA5lrBm2sZDIkRQQTMZGFhI5UgeEUtYMW1lI5EgKCCZjMwuJHEkBwWRsZyGRIykgmIwNLSRyJAUEk7GlhUSOpIBgMja1kMiRFBBMxrYWEjmSAoLJ2NhCIkdSQHyLPL9Hnt8kP2ZyKG7NsLmFRI7UAaG8NcP2FhI5kgKCydjgQiJHUkAwGVtcSORICggmY5MLiRxJAcFkbHMhkSMpIJiMjS4kciQFBJOx1YVEjqSAYDI2u5DIkRQQTMZ2FxI5kgLiwgveeMErL0Z3XsSlF7z1gtdejO29CB2vBjteSORICgjLL7DjhUSOpICwAAM7XkjkSAoISzCw44VEjqSAsAgDO15I5EgKCMswsOOFRI6kgLAQAzteSORICghLMbDjhUSOpICwGAM7XkjkSB0QOl4NdryQyJEUEFfY8A4bXmIzZnLoeDXY8UIiR1JAMBk7XkjkSAoIJmPHC4kcSQHBZOx4IZEjKSCYjB0vJHIkBQSTseOFRI6kgGAydryQyJEUEEzGjhcSOVIHxEVUvImKV1GN7qKKy6h4GxWvoxrfRxUXUqHJ31lJNWZyXErFW6l4LdXoXqq4mIo3U/FqqtHdVHE5FW+n4vVUo/up4oIq3lDFK6pGd1TFJVW8pYrXVI3uqYqLqnhTFa+qGt1VFZdV8bYqXlc11vFqQserwY4XEjmSAoLJ2PFCIkdSQDAZO15I5EgKiOvleL8cL5gbMzl0vBrseCGRIykgmIwdLyRyJAUEk7HjhUSOpIBgMna8kMiRFBBMxo4XEjmSAoLJ2PFCIkfqgNDxarDjhUSOpIBgMna8kMiRFBBMxo4XEjmSAoLJ2PFCIkdSQFwWydsieV3kmMmh49VgxwuJHEkBwWTseCGRIykgmIwdLyRyJAUEk7HjhUSOpIBgMna8kMiROiB0vBrseCGRIykgmIwdLyRyJAUEk7HjhUSOpIBgMna8kMiRFBBMxo4XEjmSAuLqV979ystfx0wOHa8GO15I5EgKCCZjxwuJHEkBwWTseCGRIykgmIwdLyRypA4IHa8GO15I5EgKCCZjxwuJHEkBwWTseCGRIykgmIwdLyRyJAUEk7HjhUSOpIBgMna8kMiRFBAXOfMmZ17lPGZy6Hg12PFCIkdSQDAZO15I5EgKCCZjxwuJHKkDQserwY4XEjmSAoLJ2PFCIkdSQDAZO15I5EgKCCZjxwuJHEkBwWTseCGRIykgmIwdLyRyJAUEk7HjhUSOpIC4lp33svNi9jGTQ8erwY4XEjmSAoLJ2PFCIkfqgNDxarDjhUSOpIBgMna8kMiRFBBMxo4XEjmSAoLJ2PFCIkdSQDAZO15I5EgKCCZjxwuJHEkBwWTseCGRIykgmIwdLyRyJAXEiyzwVRb4MgtjJoeOV4MdLyRypA4IHa8GO15I5EgKCCZjxwuJHEkBwWTseCGRIykgmIwdLyRyJAUEk7HjhUSOpIBgMna8kMiRFBBMxo4XEjmSAoLJ2PFCIkdSQDAZO15I5EgKiJdM4Wum8EVTRq+aEi+bwtdN4QunjF05JXS85tjxQiJHngNOw2USb4c//1qslsPHZbfZTT51j5v++bKJNfp2dcn3zY8voffd08/b7uHn7mmzvzLl4cAvm4fH/td2t1vctceD/9huu+3x4HDqYrXqnt6vFpsvhy/bPf9z2a8G+lvXTxaTL+3Xyf7aii9suDf3XbdrB7I/Ovm87daT/r6d3A75t0P+DycH8PZktdz1Lyd96L/uB+767mG4M/srfj6uFrN3J8+XPXzz2+P6Y7t988umb++Gj++7btUuNm9+2m4XX98Mj017+OPP5bo9uTk9nn1zWj8qrw7sni//+etie7ccHs5V+3l4NKc/7H/K3j5fTfP5i+FWHe77x67vu/Xh0/t2cdtu998w8M9d1x+/2P/NHa9s+u7/UEsDBBQAAAAIAL16gl1tHrnoOQIAAF4EAAAYAAAAeGwvd29ya3NoZWV0cy9zaGVldDIueG1sfVRtb9owEP4rp3yYWoklvG2rKCBRJrRq2oRK2302yZFY2L7MNqT8+50dyKpp4kPsO5/veR6fz5k2ZPeuQvTwppVxs6Tyvp5kmcsr1MKlVKPhyI6sFp5dW2autiiKmKRVNuz3P2daSJPMp3FtbedTOnglDa4tuIPWwp4eUFEzSwbJZeFJlpWPC9l8WosSN+hfak5gN+twCqnROEkGLO5myWIwWYxjRtzxKrFx72wIh9kS7YPzWMySftCECnMfIARPR1yiUgGJlfw+gyZ/SUPme/sCv4rnZ3lb4XBJ6pcsfDVL7hIocCcOyj9R8w3PZ/oUAXNSLo7QtJsH/X4C+cF50ud0ZtbStLN4u1QjazMj71fhxXxqqQEbwowXjKh+lowSYDppQqk33nJUcp6fD1JYSaXAVwjf8eQgQk2ADMIeT1CjBYZMwQiNIEwB/lSzYREMYoHF/eVUIB1QHaonFNw8SVOWjKJOt+k086w08GU5fwzXyRx2ModXZQ5TWMt8H2VGATtLOnqFpbqgxkyA9zNpD34e9BZtDx6NxzIYD0QKhenBwlpx6gEXCtvxmXvmmrxRJ290Vd4ohY04clkcLDevk1BShA+lv2+XF651OAYvz6uPd3CzJG5tLp2SWnosbnt887765xogvKhr+sadvvFVfeMUHnVN1keCNHfHlm7NVaz9mgP/Zcne9VV4dz+ELaVxoHDHNP30C3evbRu5dTzVsTO35Llzo1nx+0cbNnB8R+Q7J7Rv90uZ/wFQSwMEFAAAAAgAvXqCXWhSwNZ6AgAAtAsAAA0AAAB4bC9zdHlsZXMueG1s3VbbitswEP0Vow+ok3hr4hIHWkOg0JaF3Ye+yrGcCHRxZXlJ+vXVSEqczWa8bem+1CZ4NGfOXDQjO6veHgV72DNmk4MUqi/J3truQ5r22z2TtH+nO6Yc0mojqXVLs0v7zjDa9ECSIl3MZnkqKVdkvVKD3EjbJ1s9KFuSGUnS9arValRlJCicLZUseaKiJBUVvDY8GFPJxTHoF16z1UKbxLpsWEnmXtX/DAbzuIRUoy/JlTZem4Yw18E+Gk6FN6ijk9+zjgb+0TtDLsS5qAUJivWqo9YyozZuEUhe+xKL8uOxc0XtDD3OF+/JBcM/XJham4aZc6A5OanWK8FaCwzDd3svWN35srS1WoLUcLrTioZMTrQoON9bJsQDtP97+yzAoU1CHz83voVQ8Ul0WUUxuIkLCHDpLji/8Hv3d347/qTtp8EVpPz6x6Atuzes5Qe/PrRjApj7+Ru4vytG/4u3Tf8fuU9jQy7a/qzpZ20Cw1+Sb3DexYWPeuDCchVXe940TL3svfNvae3eKM8COKuGtXQQ9vEMlmSUv7KGD7I4W91DYdFqlL/AoM/z8aXggnHVsANrqrg0u9qLiRNc2Hh5xjW08RcCoawAIhCAaCw0DZQVeGis/7GuJV5XANEMl7ehJc5a4qzAuwlV/kZjIazCXUjJRZFleY5ub1XdTqNC9zDP4Yc4RDMEDhoLov3pzk8MwMTYvDIbaJcnxwYteWJE0ZIndh4gZA+BUxTIAKCxgIM2BZ0oSAKJBaOGsLIM+oxmiB7zCagoUAiGFJnePMc2Kocb6Rd6iLKsKBAIQCSNLEMhOLATEJoGJIJCWRY+pFffs/T0nUvH/+nrX1BLAwQUAAAACAC9eoJdt0frisAAAAAWAgAACwAAAF9yZWxzLy5yZWxznZJLbgIxDECvEmVfTKnEAjGs2LBDiAu4ieejmcSRY8T09o3YwCBoEUv/np4trw80oHYcc9ulbMYwxFzZVjWtALJrKWCecaJYKjVLQC2hNJDQ9dgQLObzJcgtw27Wt0xz/En0CpHrunO0ZXcKFPUB+K7DmiNKQ1rZcYAzS//N3M8K1Jqdr6zs/Kc18KbM8/UgkKJHRXAs9JGkTIt2lK8+nt2+pPOlY2K0eN/o//PQqBQ9+b+dMKWJ0tdFCSZvsPkFUEsDBBQAAAAIAL16gl1VLNdgRAEAAGoCAAAPAAAAeGwvd29ya2Jvb2sueG1sjZFhS8MwEIb/SsgPsF3RgWP1i0M3FBUn+5611/VYkivJdXX79SYt1YIgfkruvcuT902WHbnjnugoPo22fuFyWTM3iyTxRQ1G+StqwIZeRc4oDqU7JFRVWMCKitaA5SRL03niQCtGsr7GxsuB9h+Wbxyo0tcAbPSAMgqtvFuOzt6cSKYVMRTxpqhGZYfQ+Z+BWIoTetyjRj7nst9rkMKgRYMXKHOZSuFr6tbk8EKWld4WjrTO5Wxo7MAxFr/kbbT5ofa+V1jt32PmXM7TAKzQee4ner4KJk8QhoeqZXpAzeBWiuHRUdugPfSYECOZ5OifYlyFVQZy+QRnHx0EZVMObjhgJtncAkPDbcoBOD28pk4widbDBJH9gcgGT6OREiq0UL4EmI+N8CxF+JO49Gay65vZbYjfan0ftFf7TKr8TjZ+y90XUEsDBBQAAAAIAL16gl2rXnIutAAAAI0CAAAaAAAAeGwvX3JlbHMvd29ya2Jvb2sueG1sLnJlbHPFkk0KgzAQRq8ScgBHbemiqKtu3BYvEHT8wcSEzJTq7Su6UKGLbqSr8E3I+x5MkidqxZ0dqO0cidHogVLZMrs7AJUtGkWBdTjMN7X1RvEcfQNOlb1qEOIwvIHfM2SW7JmimBz+QrR13ZX4sOXL4MBfwPC2vqcWkaUolG+QUwmj3sYEyxEFM1mKvEqlz6tICvi3UXwwis80Ip400qaz5kP/5cx+nt/iVr/EdXhcy3WRgMPvyz5QSwMEFAAAAAgAvXqCXaXhG1gfAQAAYAQAABMAAABbQ29udGVudF9UeXBlc10ueG1sxVTLTsMwEPyVyNcqdumBA2p6oVyhB37AJJvGil/ybkv692wSWglUWqogcYkV7+zMeMfy8vUQAbPOWY+FaIjig1JYNuA0yhDBc6UOyWni37RVUZet3oJazOf3qgyewFNOPYdYLddQ652l7KnjbTTBFyKBRZE9jsBeqxA6RmtKTVxXe199U8k/FSR3DhhsTMQZA0SmzkoMpR8Vjo0ve0jJVJBtdKJn7RimOquQDhZQXuY44zLUtSmhCuXOcYvEmEBX2ACQs3IknV2RJh4yjN+7yQYGmouKDN2kEJFTS3C73jGWvjuPTASJzJVDniSZe/IJoU+8guq34jzh95DaIRNUwzJ9zF9zPvHfamTxn0beQmj/+sL3q3Ta+JMBNTwsqw9QSwECFAMUAAAACAC9eoJdRsdNSJUAAADNAAAAEAAAAAAAAAAAAAAAgAEAAAAAZG9jUHJvcHMvYXBwLnhtbFBLAQIUAxQAAAAIAL16gl0hk0Y16wAAAMsBAAARAAAAAAAAAAAAAACAAcMAAABkb2NQcm9wcy9jb3JlLnhtbFBLAQIUAxQAAAAIAL16gl2ZXJwjEAYAAJwnAAATAAAAAAAAAAAAAACAAd0BAAB4bC90aGVtZS90aGVtZTEueG1sUEsBAhQDFAAAAAgAvXqCXZtGA/r5DQAA5XQAABgAAAAAAAAAAAAAAICBHggAAHhsL3dvcmtzaGVldHMvc2hlZXQxLnhtbFBLAQIUAxQAAAAIAL16gl1tHrnoOQIAAF4EAAAYAAAAAAAAAAAAAACAgU0WAAB4bC93b3Jrc2hlZXRzL3NoZWV0Mi54bWxQSwECFAMUAAAACAC9eoJdaFLA1noCAAC0CwAADQAAAAAAAAAAAAAAgAG8GAAAeGwvc3R5bGVzLnhtbFBLAQIUAxQAAAAIAL16gl23R+uKwAAAABYCAAALAAAAAAAAAAAAAACAAWEbAABfcmVscy8ucmVsc1BLAQIUAxQAAAAIAL16gl1VLNdgRAEAAGoCAAAPAAAAAAAAAAAAAACAAUocAAB4bC93b3JrYm9vay54bWxQSwECFAMUAAAACAC9eoJdq15yLrQAAACNAgAAGgAAAAAAAAAAAAAAgAG7HQAAeGwvX3JlbHMvd29ya2Jvb2sueG1sLnJlbHNQSwECFAMUAAAACAC9eoJdpeEbWB8BAABgBAAAEwAAAAAAAAAAAAAAgAGnHgAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLBQYAAAAACgAKAIQCAAD3HwAAAAA=";
  function akDownloadSample() {
    var a = document.createElement("a");
    a.href = "data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64," + AK_SAMPLE_XLSX_B64;
    a.download = "PromptPort - post-call analysis keys (sample).xlsx";
    a.click();
    a = null;
  }
  var _akBusy = false;
  function akD() { return window.MagicPortDom; }
  function akNorm(s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); }
  function akPlatform() { return isTwoField() ? "rezolv" : "ringg"; }
  // Ringg: the keys block = the parent of the "Define required keys for the prompt" label.
  function akRinggBox() {
    var lab = [].slice.call(document.querySelectorAll("label")).filter(function (l) {
      return /^Define required keys for the prompt\b/.test(akNorm(l.textContent));
    })[0];
    return lab ? { label: lab, box: lab.parentElement } : null;
  }
  function akRinggAddRow(box) {
    var inp = box && box.querySelector('input[placeholder="Write new variable"]');
    if (!inp) return null;
    var row = inp.closest("div.flex") || inp.parentElement.parentElement;
    var inputs = [].slice.call(row.querySelectorAll("input")).filter(function (i) { return i.type !== "hidden" && i.type !== "file"; });
    var add = [].slice.call(row.querySelectorAll("button")).filter(function (b) { return akNorm(b.textContent) === "Add"; })[0] || null;
    return { row: row, name: inp, select: row.querySelector("select"), trigger: row.querySelector('button[aria-label="Variable type"]'),
      def: inputs.filter(function (i) { return i !== inp; })[0] || null, add: add };
  }
  // Ringg key rows: each has a "Remove <name>" button, a "[Type]" tag and a default box.
  function akRinggRead() {
    var rb = akRinggBox(); if (!rb) return null;
    var out = [];
    [].slice.call(rb.box.querySelectorAll('button[aria-label^="Remove "]')).forEach(function (b) {
      var name = akNorm(b.getAttribute("aria-label").replace(/^Remove\s+/, ""));
      var row = b.parentElement;
      if (!name || !row) return;
      var tag = [].slice.call(row.querySelectorAll("span")).map(function (s) { return akNorm(s.textContent); })
        .filter(function (t) { return /^\[[^\]]+\]$/.test(t); })[0] || "";
      var def = row.querySelector("input");
      out.push({ name: name, type: tag ? tag.slice(1, -1) : "String", required: true, default: def ? String(def.value || "") : "" });
    });
    return out;
  }
  function akRinggSave(box) {
    var n = box;
    for (var i = 0; i < 6 && n; i++) {
      n = n.parentElement;
      var b = n && [].slice.call(n.querySelectorAll("button")).filter(function (x) { return akNorm(x.textContent) === "Save"; })[0];
      if (b) return b;
    }
    return null;
  }
  // Rezolv: the analysis section + its keys (Magic Port's reader).
  function akRezolvRoot() { return document.querySelector('section[aria-label="Post-call analysis editor"]'); }
  function akRezolvAddRow() {
    var root = akRezolvRoot(); if (!root) return null;
    var lab = [].slice.call(root.querySelectorAll("label[for]")).filter(function (l) { return akNorm(l.textContent).toLowerCase() === "key name"; })[0];
    var inp = (lab && document.getElementById(lab.getAttribute("for"))) || root.querySelector('input[placeholder="e.g. dispute_reason"]');
    return inp ? inp.closest("div.flex-wrap") : null;
  }
  function akRezolvRead() {
    var MPI = window.MagicPortImport;
    if (!akRezolvRoot() || !MPI || !MPI._read || !MPI._read.v2AnalysisKeys) return null;
    var m = MPI._read.v2AnalysisKeys(), out = [];
    Object.keys(m).forEach(function (k) {
      out.push({ name: k, type: m[k].type || "String", required: m[k].required !== false });
    });
    return out;
  }
  function akRead() { return akPlatform() === "rezolv" ? akRezolvRead() : akRinggRead(); }
  function akOnPage() { return akPlatform() === "rezolv" ? !!akRezolvAddRow() : !!akRinggBox(); }

  // ---- the generic file -----------------------------------------------------
  function akBuildFile(keys) {
    return JSON.stringify({
      format: AK_MARK, version: 1,
      exportedAt: new Date().toISOString(),
      source: { dashboard: akPlatform() === "rezolv" ? "rezolv-voicebot" : "ringg", bot: nameFromUI() || assistantName() || "" },
      keys: keys.map(function (k) {
        var o = { name: k.name, type: k.type || "String", required: k.required !== false };
        if (k.default != null && String(k.default) !== "") o.default = String(k.default);
        return o;
      })
    }, null, 2) + "\n";
  }
  // Parse + check an imported file: { keys, source } or { error }.
  function akParse(text) {
    var j;
    try { j = JSON.parse(String(text || "").replace(/^\uFEFF/, "")); } catch (e) { return { error: "This post-call analysis keys file is damaged — export it again.", badJson: true }; }
    if (!j || j.format !== AK_MARK) return { notOurs: true };
    if (!Array.isArray(j.keys)) return { error: "This post-call analysis keys file is damaged — export it again." };
    if (j.keys.length > AK_MAX) return { error: "The file lists " + j.keys.length + " keys — more than " + AK_MAX + "; it was not imported." };
    var keys = [], seen = Object.create(null), bad = 0, long = 0, dups = [];
    j.keys.forEach(function (k) {
      // control + invisible format characters out, but ZWJ / ZWNJ stay (Indic scripts need them); spaces collapsed
      var name = k && typeof k.name === "string" ? k.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/(?![\u200c\u200d])\p{Cf}/gu, "").replace(/\s+/g, " ").trim() : "";
      if (!name) { bad++; return; }
      if (name.length > 100) { long++; return; }
      var low = name.toLowerCase();
      if (seen[low]) { dups.push(name); return; }
      seen[low] = 1;
      var def = k.default;
      keys.push({ name: name, type: typeof k.type === "string" && k.type.trim() ? k.type.trim().slice(0, 40) : "String",
        required: k.required !== false,
        default: (typeof def === "string" || typeof def === "number" || typeof def === "boolean") ? String(def).slice(0, 500) : "" });
    });
    var src = j.source && typeof j.source.dashboard === "string" ? j.source.dashboard : "";
    return { keys: keys, source: src, bot: j.source && typeof j.source.bot === "string" ? j.source.bot.slice(0, 120) : "", bad: bad, long: long, dups: dups };
  }
  // A dropped/picked ZIP: is it a keys file? null = no; {error} = damaged; else parsed.
  async function akPeekZip(arrayBuffer) {
    var entries;
    try { entries = await window.PPUnzip.read(arrayBuffer); } catch (e) { return null; }
    var hits = [].slice.call(entries).filter(function (f) {
      var n = String(f.name);
      return new RegExp("(^|[\\/\\\\])" + AK_FILE.replace(/\./g, "\\.") + "$", "i").test(n) && !/(^|[\/\\])__MACOSX[\/\\]/i.test(n);
    });
    if (!hits.length) return null;
    if (hits.length > 1) return { error: "This ZIP holds more than one post-call analysis keys file — export it again." };
    var parsed = akParse(hits[0].text);
    if (parsed.notOurs) return null;   // same file name, not our file: an ordinary ZIP
    // unreadable JSON in a ZIP that also holds other files (a prompt / Magic Port
    // ZIP): not ours to judge — the ordinary import handles the ZIP
    if (parsed.badJson && [].slice.call(entries).some(function (f) { return f !== hits[0] && !/(^|[\/\\])__MACOSX[\/\\]/i.test(String(f.name)) && !/\/$/.test(String(f.name)); })) return null;
    return parsed;
  }

  // ---- CSV (import only) -------------------------------------------------------
  // The sample / template format: a header row with name and type (default and
  // required optional; "key" also accepted for name), one key per row. Excel /
  // Google Sheets files work: UTF-8 with or without BOM, CRLF, quoted values
  // ("a, b", "say ""hi"""), and ";" as the separator (some Excel locales).
  // Returns the same shape as akParse, { notKeys: true } when the header has no
  // name / type, or { error }.
  function akCsvRows(text, sep) {
    var rows = [], row = [], cell = "", q = false, i = 0, c;
    for (; i < text.length; i++) {
      c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += c;
      } else if (c === '"' && cell.trim() === "") { q = true; cell = ""; }   // spaces before the quote: Excel / hand-edited
      else if (c === sep) { row.push(cell); cell = ""; }
      else if (c === "\r") { /* CRLF: the \n ends the row */ }
      else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += c;
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    rows.unclosed = q;   // a quote that never closes: the rest of the file was swallowed into one cell
    return rows;
  }
  function akParseCsv(text) {
    text = String(text == null ? "" : text).replace(/^\uFEFF/, "");
    var first = (text.split(/\r?\n/)[0] || "");
    var sep = (first.split(";").length > first.split(",").length) ? ";" : ",";
    var raw = akCsvRows(text, sep);
    if (raw.unclosed) return { error: "The CSV has a quote (\") that never closes — fix it in the sheet and save it as CSV again." };
    var rows = raw.filter(function (r) { return r.some(function (x) { return String(x).trim() !== ""; }); });
    if (!rows.length) return { notKeys: true };
    var head = rows[0].map(function (h) { return akNorm(h).toLowerCase().replace(/^\uFEFF/, ""); });
    var col = function (names) { for (var i = 0; i < head.length; i++) if (names.indexOf(head[i]) !== -1) return i; return -1; };
    var iName = col(["name", "key", "key name"]), iType = col(["type", "key type"]), iDef = col(["default", "default value"]), iReq = col(["required"]);
    if (iName === -1 || iType === -1) return { notKeys: true };
    var keys = [];
    rows.slice(1).forEach(function (r) {
      var cell = function (i) { return i === -1 || i >= r.length ? "" : String(r[i]).trim(); };
      var req = cell(iReq).toLowerCase();
      keys.push({ name: cell(iName), type: cell(iType) || "String", required: !/^(false|no|n|0|optional)$/.test(req), default: cell(iDef) });
    });
    if (!keys.length) return { error: "The CSV has a header row but no keys under it." };
    // the same checks as an exported file (names, limit, duplicates); a CSV has no source dashboard
    var parsed = akParse(JSON.stringify({ format: AK_MARK, version: 1, source: { dashboard: "csv", bot: "" }, keys: keys }));
    if (!parsed.error) parsed.fromCsv = true;
    return parsed;
  }
  // The keys-file JSON inside a text, or "" (v6.1). It must be what the file is
  // about: outside it only short headings, code fences and one short line may
  // stand — a prompt that quotes a keys file is never taken for one. A JSON that
  // never closes (damaged file) is returned to its end, for the "damaged" message.
  function keysJsonIn(text) {
    var a = text.search(/\{\s*"format"\s*:\s*"promptport\/post-call-analysis-keys"/);
    if (a === -1 && text.indexOf('"' + AK_MARK + '"') !== -1) a = text.search(/^\s*\{/);
    if (a === -1) return "";
    a = text.indexOf("{", a);
    var depth = 0, str = false, end = text.length;
    for (var i = a; i < text.length; i++) {
      var c = text[i];
      if (str) { if (c === "\\") i++; else if (c === '"') str = false; }
      else if (c === '"') str = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) { end = i + 1; break; }
    }
    var rest = (text.slice(0, a) + "\n" + text.slice(end)).replace(/^[ \t]*(#{1,6}[ \t].{0,80}|```.*)$/gm, "").trim();
    return rest.length > 80 || (rest && /\n/.test(rest)) ? "" : text.slice(a, end);
  }
  // A keys file on its own (v6.1): the post-call-analysis-keys.json from inside the
  // Export keys ZIP, the same text saved as .md / .txt, or a Markdown table with
  // name and type columns. { notKeys: true } when it is none of these.
  function akParseText(text) {
    text = String(text == null ? "" : text).replace(/^\uFEFF/, "");
    var js = keysJsonIn(text);
    if (js) { var p = akParse(js); return p.notOurs ? { notKeys: true } : p; }
    if (/\{\s*"format"\s*:/.test(text)) return { notKeys: true };
    // a table counts only when it is all the file holds (headings aside): a prompt
    // that happens to list its variables in a table is never taken for keys
    var rows = [], lines = text.split(/\r?\n/).filter(function (l) { return l.trim() && !/^\s*#{1,6}\s/.test(l); });
    if (lines.some(function (l) { return !/^\s*\|/.test(l); })) return { notKeys: true };
    // exactly one table: a second one's header row would become a key
    if (lines.filter(function (l) { return /^[\s|:-]+$/.test(l) && /-/.test(l) && !/\|\s*[-\u2013\u2014]\s*\|/.test(l); }).length > 1) return { error: "That file holds more than one table — keep one table with name and type columns." };
    lines.forEach(function (l) {
      var cells = l.trim().replace(/^\|/, "").replace(/([^\\])\|$/, "$1").split(/(?<!\\)\|/).map(function (c) {
        return c.trim().replace(/^`(.*)`$/, "$1").replace(/\\([|_*\[\]])/g, "$1");
      });
      if (cells.every(function (c) { return /^:?-+:?$/.test(c); })) return;
      rows.push(cells.map(function (c) { return /^[-\u2013\u2014]$/.test(c) ? "" : c; }));   // a lone dash = nothing
    });
    if (rows.length < 2) return { notKeys: true };
    var t = akParseCsv(rows.map(function (r) { return r.map(function (c) { return '"' + c.replace(/"/g, '""') + '"'; }).join(","); }).join("\n"));
    if (!t.error && !t.notKeys) { t.fromCsv = false; t.source = ""; t.fromTable = true; }
    return t;
  }
  async function akReadTextFile(file) { var t = decodeImportBytes(new Uint8Array(await file.arrayBuffer())); return /^PK[\u0003\u0005]/.test(t) || looksBinary(t) ? { notKeys: true } : akParseText(t); }
  var AK_TEXT_NOT_KEYS = "That file has no post-call analysis keys — use the .json or .zip from Export keys, a .csv like Download Sample, or a .md that holds only a table with name and type columns.";
  async function akReadCsvFile(file) {
    var u8 = new Uint8Array(await file.arrayBuffer());
    return akParseCsv(decodeImportBytes(u8));
  }
  var AK_CSV_NOT_KEYS = "That CSV isn't a post-call analysis keys file — its first row must name the columns, with at least name and type (use Download Sample).";

  // ---- type mapping ----------------------------------------------------------
  // Rezolv keys: String, Number, Boolean, String[] (MagicPort's Dash5→Dash2 map).
  function akTypeForRezolv(t) {
    var n = akNorm(t).toLowerCase();
    if (n === "string[]") return { type: "String[]" };
    if (window.MagicPort && window.MagicPort.mapKeyTypeDash5ToDash2) {
      var m = window.MagicPort.mapKeyTypeDash5ToDash2(t);
      return { type: m.type, note: m.flagged ? "'" + t + "' → " + m.type + " (" + (m.why || "no matching type here") + ")" : "" };
    }
    return { type: "String", note: "'" + t + "' → String" };
  }
  // Ringg's type list (its <select> values).
  var AK_RINGG_TYPES = { string: "String", number: "Number", integer: "Integer", boolean: "Boolean", array: "Array", date: "Date", datetime: "DateTime" };
  // src: the file's source dashboard. A Rezolv voicebot "Number" key becomes
  // Ringg's "Integer" (rule set by Raj, 2026-12-02); a Ringg file keeps its own type.
  function akTypeForRingg(t, src) {
    var n = akNorm(t).toLowerCase().replace(/\s+/g, "");
    if (n === "number" && src === "rezolv-voicebot") return { value: "integer", label: "Integer", note: "'Number' → Integer (a Rezolv Number key is an Integer on Ringg)" };
    if (n === "string[]" || /\[\]$/.test(n)) return { value: "array", label: "Array" };
    if (AK_RINGG_TYPES[n]) return { value: n, label: AK_RINGG_TYPES[n] };
    return { value: "string", label: "String", note: "'" + t + "' → String (no matching type here)" };
  }

  // ---- Ringg writer -----------------------------------------------------------
  async function akRinggGoto() {
    var d = akD();
    if (akRinggBox()) return true;
    // The sidebar item is a button labelled "Navigate to Advanced Analysis" (seen live).
    var item = document.querySelector('button[aria-label="Navigate to Advanced Analysis"]') ||
      [].slice.call(document.querySelectorAll("a, button, [role='button'], [role='link']")).filter(function (e) {
        return akNorm(e.textContent) === "Advanced Analysis" && d.visible(e);
      })[0];
    if (!item) return false;
    d.clickEl(item);
    return !!(await d.waitFor(akRinggBox, 8000, 200));
  }
  // Wait for the page without a fixed delay (v6.1): Ringg redraws in a few ms, so
  // look after each of its turns first, then every 15 ms.
  function akTurn() {
    return new Promise(function (r) { var c = new MessageChannel(); c.port1.onmessage = function () { c.port1.close(); r(); }; c.port2.postMessage(0); });
  }
  async function akSoon(test, ms) {
    var end = Date.now() + ms, n = 0;
    for (;;) {
      try { if (test()) return true; } catch (e) {}
      if (Date.now() >= end) return false;
      if (n++ < 10) await akTurn(); else await akD().sleep(15);
    }
  }
  async function akRinggSetType(f, want) {
    var d = akD();
    if (f.select && f.select.value !== want.value) {
      try {
        var setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
        setter.call(f.select, want.value);
        f.select.dispatchEvent(new Event("input", { bubbles: true }));
        f.select.dispatchEvent(new Event("change", { bubbles: true }));
      } catch (e) {}
      await akTurn();
      await akSoon(function () {
        var t = akRinggAddRow(akRinggBox() && akRinggBox().box);
        return t && (t.trigger ? akNorm(t.trigger.textContent) === want.label : (t.select && t.select.value === want.value));
      }, 300);
    }
    var tr = akRinggAddRow(akRinggBox() && akRinggBox().box);
    if (tr && tr.trigger && akNorm(tr.trigger.textContent) === want.label) return true;
    if (tr && tr.select && tr.select.value === want.value && !tr.trigger) return true;
    // Fallback: the visible picker.
    if (tr && tr.trigger) {
      d.clickEl(tr.trigger);
      var opt = await d.waitFor(function () {
        return [].slice.call(document.querySelectorAll('[role="listbox"] [role="option"], [role="listbox"] li, [role="menu"] [role="menuitem"]')).filter(function (o) {
          return d.visible(o) && akNorm(o.textContent) === want.label;
        })[0] || null;
      }, 2000, 120);
      if (opt) { d.clickEl(opt); await d.sleep(200); }
      else { try { d.keyPress && d.keyPress(document.activeElement || document.body, "Escape"); } catch (e) {} }
      var tr2 = akRinggAddRow(akRinggBox() && akRinggBox().box);
      return !!(tr2 && tr2.trigger && akNorm(tr2.trigger.textContent) === want.label);
    }
    return false;
  }
  // Ringg's analysis Save stores the whole card (prompt + every key + defaults),
  // so an import has to know whether the page matches the server's copy (the
  // captured assistant). Anything else — or no copy to compare with — counts as
  // unsaved edits: Save is then pressed only if every key went in.
  // The card as it is on the page now (prompt + every key, type and default),
  // as one string — to compare with what Ringg last confirmed as saved.
  function akRinggSnap() {
    var rb = akRinggBox(); if (!rb) return null;
    var ta = null, n = rb.box;
    for (var i = 0; i < 6 && n && !ta; i++) { n = n.parentElement; ta = n && n.querySelector("textarea"); }
    var norm = function (t) { return String(t || "").replace(/\s+/g, " ").trim(); };
    return JSON.stringify({ p: ta ? norm(ta.value) : "", k: (akRinggRead() || []).map(function (k) { return [k.name.toLowerCase(), String(k.type).toLowerCase(), norm(k.default)]; }) });
  }
  // What Ringg last confirmed as saved on this bot ("Advanced Analysis updated
  // successfully" — after this plugin's Save or one the user pressed). The page's
  // captured copy isn't refreshed after a Save, so without this a second import
  // (or Remove all) right after a Save would be refused as "unsaved changes".
  var _akRinggSaved = null;   // { path, snap }
  var _akSeenToasts = typeof WeakSet === "function" ? new WeakSet() : null;
  function akRinggWatchSave() {
    if (!_akSeenToasts || akPlatform() !== "ringg" || !akRinggBox()) return;
    [].slice.call(document.querySelectorAll('[data-sonner-toast], [role="status"], [class*="toast" i]')).forEach(function (t) {
      if (_akSeenToasts.has(t)) return;
      if (!/Advanced Analysis updated successfully/i.test(t.textContent || "")) return;
      _akSeenToasts.add(t);
      var snap = akRinggSnap();
      if (snap) _akRinggSaved = { path: location.pathname, snap: snap };
    });
  }
  function akRinggUnsaved() {
    // matches what Ringg just confirmed as saved: clean, whatever the captured copy says
    if (_akRinggSaved && _akRinggSaved.path === location.pathname) {
      // the captured copy is older than this confirmed save — never fall back to it
      return akRinggSnap() === _akRinggSaved.snap ? "" : "the analysis card has changes since it was last saved (if you just pressed Save yourself, reload the page)";
    }
    var MP = window.MagicPort, data = latestAssistant && latestAssistant.data;
    if (!MP || !MP._extract || !MP._extract.analysis || !data) return "the page's saved copy isn't available — reload the page and try again";
    var srv;
    try { srv = MP._extract.analysis(data) || { prompt: "", keys: [] }; } catch (e) { return "the page's saved copy couldn't be read — reload the page and try again"; }
    var rb = akRinggBox(), card = rb && rb.box, ta = null, n = card;
    for (var i = 0; i < 6 && n && !ta; i++) { n = n.parentElement; ta = n && n.querySelector("textarea"); }
    var norm = function (t) { return String(t || "").replace(/\s+/g, " ").trim(); };
    if (ta && norm(ta.value) !== norm(srv.prompt)) return "the analysis prompt has unsaved changes";
    var page = akRinggRead() || [], sk = Object.create(null);
    (srv.keys || []).forEach(function (k) { sk[String(k.name).toLowerCase()] = k; });
    if (page.length !== (srv.keys || []).length) return "the keys list has unsaved changes";
    for (var j = 0; j < page.length; j++) {
      var s0 = sk[page[j].name.toLowerCase()];
      if (!s0) return "the keys list has unsaved changes";
      if (String(s0.type || "String").toLowerCase() !== String(page[j].type || "String").toLowerCase()) return "the keys list has unsaved changes";
      if (norm(s0.default) !== norm(page[j].default)) return "a key's default value has unsaved changes";
    }
    return "";
  }
  async function akRinggImport(keys, src) {
    var d = akD(), out = { added: [], present: [], failed: [], notes: [], saved: "none", saveText: "" };
    if (!(await akRinggGoto())) { out.failed.push("Couldn't open Advanced Analysis on this bot."); return out; }
    var f0 = akRinggAddRow(akRinggBox().box);
    if (f0 && ((f0.name && f0.name.value) || (f0.def && f0.def.value))) {
      out.failed.push("Nothing was imported: the add-key row already has text in it. Add or clear it first, then import again.");
      out.saved = "blocked"; return out;
    }
    var dirty = akRinggUnsaved();
    // v6: unsaved edits on the card (keys removed or changed, not saved) are
    // stored too: Ringg's Save stores the whole card. Not pressed over them when a
    // key failed — after Remove all that would store a list with keys missing.
    var before = akRinggRead() || [];
    var have = Object.create(null); before.forEach(function (k) { have[k.name.toLowerCase()] = k; });
    var typeNotes = [], defNotes = [], slowClears = 0, botPath = location.pathname;
    // no pause before Add on a page that takes typed values at once; the first key
    // that shows otherwise is done once more, with a pause from then on (v6.1)
    var settle = 0, again = Object.create(null);
    // take a key this import just added back off the page (never saved)
    var takeOff = async function (row, isK) {
      var rm = [].slice.call(akRinggBox() ? akRinggBox().box.querySelectorAll('button[aria-label^="Remove "]') : []).filter(function (b) {
        return akNorm(b.getAttribute("aria-label").replace(/^Remove\s+/, "")).toLowerCase() === row.name.toLowerCase();
      })[0];
      if (!rm) return false;
      d.clickEl(rm);
      return !!(await d.waitFor(function () { return !(akRinggRead() || []).some(isK); }, 2000, 120));
    };
    keys = akGroupByType(keys, function (k) { return akTypeForRingg(k.type, src).label; });
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (have[k.name.toLowerCase()]) {
        var cur = have[k.name.toLowerCase()];
        out.present.push(k.name + (cur.type && akTypeForRingg(k.type, src).label !== cur.type ? " (on the bot as " + cur.type + ", file says " + k.type + " — left as is)" : ""));
        continue;
      }
      var want = akTypeForRingg(k.type, src);
      if (want.note) typeNotes.push(k.name + ": " + want.note);
      var rb = akRinggBox(), f = rb && akRinggAddRow(rb.box);
      if (!rb || location.pathname !== botPath) { out.stopped = true; break; }   // the section closed or another bot was opened (navigation): stop, report what happened
      if (!f || !f.add) { out.failed.push(k.name + " — the add-key form was not found"); continue; }
      // what the add row holds now, read fresh (Ringg may redraw it)
      var nowRow = function () { var x = akRinggBox(); return x && akRinggAddRow(x.box); };
      var nameIn = function () { var x = nowRow(); return !!x && x.name.value.toLowerCase() === k.name.toLowerCase(); };
      d.setReactInput(f.name, k.name);
      await akTurn();   // Ringg takes the value (or puts the old one back) in this turn
      if (!(await akSoon(nameIn, 200))) { f = nowRow() || f; d.setReactInput(f.name, k.name); await d.sleep(80); }
      if (!(await akRinggSetType(f, want))) { out.failed.push(k.name + " — type " + want.label + " could not be chosen"); d.setReactInput(f.name, ""); continue; }
      rb = akRinggBox(); if (!rb) { out.stopped = true; break; }
      f = akRinggAddRow(rb.box);
      if (!f || !f.add) { out.failed.push(k.name + " — the add-key form was not found"); continue; }
      // always set the default box (empty when the key has none): a value left
      // from an earlier key must never be added to this one
      var dWant = k.default || "", hasDef = !!f.def;
      var sameDef = function (v) { return akNorm(v) === akNorm(dWant) || (akNorm(v) !== "" && akNorm(dWant) !== "" && Number(v) === Number(dWant)); };
      if (hasDef) {
        var defIn = function () { var x = nowRow(); return !!x && !!x.def && sameDef(x.def.value); };
        d.setReactInput(f.def, dWant); await akTurn();
        if (!(await akSoon(defIn, 200))) { f = nowRow() || f; if (f.def) d.setReactInput(f.def, dWant); await d.sleep(80); }
        // the box doesn't take this value: empty is allowed (and reported below),
        // another key's leftover value never is
        if (!defIn()) {
          f = nowRow() || f; if (f.def) d.setReactInput(f.def, ""); await d.sleep(80);
          var xd = nowRow();
          if (xd && xd.def && xd.def.value !== "") { out.failed.push(k.name + " — its default value could not be set"); d.setReactInput(xd.name, ""); await akTurn(); continue; }
        }
      }
      f = nowRow() || f;
      if (!nameIn()) { d.setReactInput((nowRow() || f).name, k.name); await d.sleep(80); f = nowRow() || f; }   // a late redraw emptied it: once more
      if (!nameIn() && !again["name " + k.name]) { again["name " + k.name] = 1; await d.sleep(300); i--; continue; }   // wiped by a slow redraw: once more
      if (!nameIn()) { out.failed.push(k.name + " — the add-key form did not take the name"); d.setReactInput(f.name, ""); await akTurn(); continue; }
      await akSoon(function () { var x = nowRow(); return x && x.add && !x.add.disabled; }, 1000);
      if (settle) await d.sleep(settle);
      f = nowRow() || f;
      var defShown = hasDef && !!f.def && sameDef(f.def.value);
      if (!nameIn() && !again["name " + k.name]) { again["name " + k.name] = 1; await d.sleep(300); i--; continue; }   // wiped by a slow redraw: once more
      if (!nameIn()) { out.failed.push(k.name + " — the add-key form did not take the name"); d.setReactInput(f.name, ""); await akTurn(); continue; }
      d.clickEl(f.add);
      var isK = function (x) { return x.name.toLowerCase() === k.name.toLowerCase(); };
      var ok = await akSoon(function () { return (akRinggRead() || []).some(isK); }, 3000);
      if (!ok) ok = await d.waitFor(function () { return (akRinggRead() || []).some(isK); }, 2000, 250);   // a late render
      if (!ok && settle < 150) { settle = 150; again[k.name] = 1; i--; continue; }
      if (!ok) { out.failed.push(k.name + " — Add did not take"); continue; }
      var row = (akRinggRead() || []).filter(isK)[0];
      // the box showed the right default but the key got another one: added too early
      if (row && row.type === want.label && defShown && !sameDef(row.default) && !again[k.name] && settle < 150) {
        settle = 150; again[k.name] = 1;
        if (await takeOff(row, isK)) { i--; continue; }
      }
      if (row && row.type === want.label && hasDef && !sameDef(row.default)) defNotes.push(k.name + " (shows \"" + row.default + "\", file says \"" + dWant + "\")");
      if (row && row.type !== want.label && !again[k.name] && settle < 150) {
        settle = 150; again[k.name] = 1;
        if (await takeOff(row, isK)) { i--; continue; }
      }
      if (row && row.type !== want.label) {
        // wrong type: take it back off the page (never saved), report it
        var gone = await takeOff(row, isK);
        if (!gone) out.wrongLeft = (out.wrongLeft || []).concat(row.name);   // never pressed Save over it
        out.failed.push(k.name + " — Ringg added it as " + row.type + " instead of " + want.label + (gone ? "; taken back off the page" : "; it is still on the page"));
        continue;
      }
      out.added.push(k.name);
      have[k.name.toLowerCase()] = row || k;
      // Ringg empties the add row after an Add: let it, so a late clear can't wipe
      // the next key's values (not waited for again if this page never does it)
      if (slowClears < 2) slowClears = await akSoon(function () { var x = nowRow(); return !!x && !x.name.value && (!x.def || !x.def.value); }, 400) ? 0 : slowClears + 1;
      await akTurn();
    }
    if (location.pathname !== botPath) out.stopped = true;   // never press Save on another bot
    if (out.stopped) {
      out.failed.push("The import stopped: Advanced Analysis closed while it ran." + (out.added.length ? " Added on the page, NOT saved: " + out.added.join(", ") + " — go back and press Save to keep them, or reload to drop them." : ""));
      out.saved = out.added.length ? "failed" : "nothing";
      out.saveText = "";
      return out;
    }
    if (typeNotes.length) out.notes.push("Type changed to fit Ringg: " + typeNotes.join("; ") + ".");
    if (defNotes.length) out.notes.push("Default value differs on the page — check: " + defNotes.join("; ") + ".");
    if (!out.added.length) { out.saved = "nothing"; return out; }
    if (!akRinggBox()) { out.saved = "failed"; out.saveText = "Advanced Analysis closed before Save — go back and press Save to keep the added keys"; return out; }
    // a wrong-typed key could not be taken back off the page: Save would store it — don't
    if (out.wrongLeft && out.wrongLeft.length) {
      out.saved = "failed";
      out.saveText = "NOT saved, because " + out.wrongLeft.join(", ") + " has the wrong type and is still on the page. Remove it, then press Save to keep the other added keys — or reload to drop everything";
      return out;
    }
    if (dirty && out.failed.length) { out.saved = "left"; return out; }
    out.withEdits = !!dirty;
    var sb = akRinggSave(akRinggBox().box);
    if (!sb) { out.saved = "failed"; out.saveText = "the Save button was not found — press Save on the page"; return out; }
    var snap = d.toastSnapshot();
    d.clickEl(sb);
    var res = await d.waitToastResult(/sav|updat|success/i, 8000, snap);
    out.saved = res.state === "ok" ? "saved" : res.state === "fail" ? "failed" : "unconfirmed";
    out.saveText = res.text || "";
    await d.sleep(400);
    if (out.saved === "saved") { var sn = akRinggSnap(); if (sn) _akRinggSaved = { path: location.pathname, snap: sn }; }
    var after = akRinggRead() || [];
    out.added = out.added.filter(function (n) {
      var there = after.some(function (x) { return x.name.toLowerCase() === n.toLowerCase(); });
      if (!there) out.failed.push(n + " — not on the page after Save");
      return there;
    });
    return out;
  }

  // Keys of one type go in one after another (the first type in the file first,
  // then the next, file order kept inside each type): the page's Type list then
  // only changes once per type instead of on almost every key.
  function akGroupByType(list, typeOf) {
    var order = [], by = Object.create(null);
    list.forEach(function (x) { var t = String(typeOf(x) || ""); if (!by[t]) { by[t] = []; order.push(t); } by[t].push(x); });
    return order.reduce(function (a, t) { return a.concat(by[t]); }, []);
  }
  // ---- Rezolv writer (Magic Port's analysis-keys step, keys only) -------------
  async function akRezolvImport(keys, src) {
    var out = { added: [], present: [], failed: [], notes: [], saved: "none", saveText: "" };
    var MPI = window.MagicPortImport, d = akD();
    if (!MPI || !MPI._sections || !MPI._sections.analysis) { out.failed.push("The Rezolv writer isn't available on this page."); return out; }
    // the unsaved-edits check below needs the new layout's Save bar; on the older
    // layout the import's Save could store the user's own unsaved analysis edits — refuse
    if (!d2NewUi()) {
      out.failed.push("Nothing was imported: post-call analysis keys import works on Rezolv's new layout only.");
      out.saved = "blocked"; return out;
    }
    // A Save still running redraws the list when it ends: wait for it first.
    if (d.v2SaveBar() && d.saveInFlight() && !(await d.waitFor(function () { return !d.saveInFlight(); }, 15000, 200))) {
      out.failed.push("Nothing was imported: the page is still saving. Wait for it to finish, then import again.");
      out.saved = "blocked"; return out;
    }
    // The page-wide Save stores EVERY unsaved change on the bot. v6: it is
    // pressed on top of the person's own unsaved edits too, but not when a key
    // failed — after Remove all that would store a list with keys missing.
    var dirty = !!d.v2SaveBar();
    if (MPI.gotoTabHidden) { try { await MPI.gotoTabHidden("Post-call analysis", { budgetMs: 8000 }); } catch (e) {} }
    var row0 = akRezolvAddRow(), kin = row0 && row0.querySelector("input");
    if (kin && kin.value) {
      out.failed.push("Nothing was imported: the Key name box already has text in it. Add or clear it first, then import again.");
      out.saved = "blocked"; return out;
    }
    var before = akRezolvRead() || [];
    var have = Object.create(null); before.forEach(function (k) { have[k.name.toLowerCase()] = k; });
    var add = [], typeNotes = [], defs = [];
    keys.forEach(function (k) {
      var m = akTypeForRezolv(k.type);
      var key = k.name.toLowerCase();
      if (have[key]) {
        out.present.push(k.name + (have[key].type && have[key].type !== m.type ? " (on the bot as " + have[key].type + ", file says " + m.type + " — left as is)" : ""));
        return;
      }
      if (m.note) typeNotes.push(k.name + ": " + m.note);
      if (k.default) defs.push(k.name + " = \"" + k.default + "\"");
      add.push({ name: k.name, type: m.type, required: k.required !== false });
      have[key] = { name: k.name };
    });
    if (typeNotes.length) out.notes.push("Type changed to fit Rezolv: " + typeNotes.join("; ") + ".");
    if (defs.length) out.notes.push("Default values can't be set on Rezolv — not carried: " + defs.join(", ") + ".");
    if (!add.length) { out.saved = "nothing"; return out; }
    add = akGroupByType(add, function (x) { return x.type; });
    var r = await MPI._sections.analysis({ prompt: "", keys: add, addOnly: true, noSaveOnFail: dirty }, {});
    r = r || {};
    out.added = (r.createdNames || []).slice();
    (r.pendingNames || []).forEach(function (n) { if (out.added.indexOf(n) === -1) out.added.push(n); });   // added on the page, Save didn't go through
    (r.failedItems || []).forEach(function (x) { out.failed.push(x); });
    (r.notes || []).forEach(function (x) { out.notes.push(x); });
    (r.warnings || []).forEach(function (x) { out.notes.push(x); });
    out.saved = r.saved || (r.ok ? "saved" : "failed");
    out.withEdits = dirty;
    if (r.reason) out.saveText = r.reason;
    // v5.9.6: the step stopped before any key (the section didn't open, the page
    // went to sign-in …): it returns a reason but no failed items. Say so — it
    // used to end as "Nothing to add — the bot already has every key".
    if (!r.ok && !out.added.length && !out.failed.length) {
      out.saved = "failed";
      out.failed.push("Nothing was imported: " + (r.reason === "auth-redirect" ? "the page asked you to sign in again. Sign in, then import again."
        : String(r.reason || "the page didn't take the keys").replace(/[.\s]+$/, "") + ". Reload the page, then import again."));
    }
    return out;
  }

  // While an import runs, a hidden tab's page still gets its animation frames
  // (menus open on them): one beat to interceptor.js after every wait.
  var _akBeat = null, _akVis = null;
  function akFrames(on) {
    var send = function (v) { try { window.__ppBridge && window.__ppBridge.send({ __ns: NS, type: "frames", on: v }); } catch (e) {} };
    if (window.PPHiddenSleep) window.PPHiddenSleep.beat = on ? function () { send(true); } : null;
    clearInterval(_akBeat); document.removeEventListener("visibilitychange", _akVis);
    _akVis = function () { send(true); };
    if (on) { _akBeat = setInterval(_akVis, 10000); document.addEventListener("visibilitychange", _akVis); }
    send(on);
  }

  // ---- run an import + show the result in the panel ---------------------------
  async function akRunImport(parsed) {
    if (_akBusy) { toast("A post-call analysis keys import is already running.", null, "info"); return; }
    if (_mpRun) { toast("A Magic Port migration is running — wait for it to finish.", null, "info"); return; }
    // ppLock("import") is re-entrant for the same kind: a prompt import / Undo
    // still writing would let this start in the middle of it — refuse instead.
    if (typeof ppBusy === "function" && ppBusy()) { toast(BUSY_MSG, null, "info"); return; }
    if (_pendingReview || _pendingMpConfirm) { toast("Finish or cancel the open import review in PromptPort first.", null, "info"); return; }
    if (typeof ppLock === "function" && !ppLock("import")) { toast(BUSY_MSG, null, "info"); return; }
    _akBusy = true;
    var out;
    try {
      akFrames(true);
      out = akPlatform() === "rezolv" ? await akRezolvImport(parsed.keys, parsed.source) : await akRinggImport(parsed.keys, parsed.source);
    } catch (e) {
      out = { added: [], present: [], failed: ["The import stopped: " + (e && e.message ? e.message : "unexpected error")], notes: [], saved: "failed" };
    } finally { akFrames(false); _akBusy = false; if (typeof ppUnlock === "function") ppUnlock("import"); }
    if (parsed.bad) out.notes.push(parsed.bad + " entr" + (parsed.bad === 1 ? "y" : "ies") + " in the file had no usable name — skipped.");
    if (parsed.long) out.notes.push(parsed.long + " name" + (parsed.long === 1 ? " is" : "s are") + " longer than 100 characters — skipped.");
    if (parsed.dups && parsed.dups.length) out.notes.push("Listed twice in the file (only the first was used): " + parsed.dups.join(", ") + ".");
    akShowResults(out, parsed);
  }
  function akShowResults(out, parsed) {
    try { ensureUI(); ppShowHost(true); } catch (e) {}
    freshPanel("Import results");
    var bad = out.failed.length, left = out.saved === "left", savedOk = out.saved === "saved" || out.saved === "nothing" || left;
    var head = el("div", "rs-donehead");
    head.innerHTML = (bad && !out.added.length) || !savedOk ? IC.err.replace(/width="24" height="24"/, 'width="42" height="42" class="rs-shake"') : IC.done;
    var ht = el("div");
    ht.appendChild(el("div", "rs-donehead-t", out.added.length
      ? (out.saved === "saved" ? "Post-call analysis keys saved" : left ? out.added.length + " key" + (out.added.length === 1 ? "" : "s") + " added — not saved yet" : "Keys added — save not confirmed")
      : (bad || !savedOk ? "No keys were added" : "Nothing to add — the bot already has every key")));
    ht.appendChild(el("div", "rs-donehead-s", out.added.length
      ? (out.saved === "saved" ? out.added.length + " added and saved. Keys already on the bot were left as they were." + (out.withEdits ? " The other unsaved changes on the page were saved too." : "")
        : left ? "Some keys couldn't be added and the page already had unsaved changes, so PromptPort didn't press Save. Add the missing keys, then press Save on the page."
        : "Check the page and press Save if it still shows unsaved changes." + (out.saveText ? " (" + out.saveText + ")" : ""))
      : "Keys already on the bot were left as they were."));
    head.appendChild(ht);
    panel.appendChild(head);
    if (parsed && parsed.fromCsv) panel.appendChild(el("div", "rs-note", "From: a CSV file"));
    else if (parsed && parsed.fromTable) panel.appendChild(el("div", "rs-note", "From: a Markdown table"));
    else if (parsed && (parsed.source || parsed.bot)) panel.appendChild(el("div", "rs-note", "From: " + (parsed.bot || "a bot") + (AK_SOURCES[parsed.source] ? " (" + AK_SOURCES[parsed.source] + ")" : "")));
    out.added.forEach(function (n) { panel.appendChild(lineRow("✓", null, n, out.saved === "saved" ? "added" : "added, not saved")); });
    out.present.forEach(function (n) { panel.appendChild(lineRow("=", null, n, "already on the bot")); });
    out.failed.forEach(function (n) { panel.appendChild(lineRow("✕", null, n)); });
    out.notes.forEach(function (n) { panel.appendChild(lineRow("!", null, n)); });
    if (out.added.length) setLinks(true);
    addCloseRow();
    akFocusHead(head);
  }

  // ---- the two buttons on the page ------------------------------------------
  var _akPickInput = null;   // held, so the picker's change event can't be lost to garbage collection
  function akPick(cb) {
    var inp = _akPickInput = document.createElement("input");
    inp.type = "file"; inp.accept = ".zip,.json,.md,.csv,.txt,application/zip,application/json,text/markdown,text/csv,text/plain";
    inp.addEventListener("change", function () {
      var f = inp.files && inp.files[0]; _akPickInput = null;
      if (f) Promise.resolve().then(function () { return cb(f); }).catch(function () { toast("Couldn't read the file.", null, "info"); });
    });
    inp.click();
  }
  async function akImportFile(file) {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) { toast("That file is too large to be a post-call analysis keys file.", null, "info"); return; }
    var parsed;
    if (/\.csv$/i.test(file.name || "")) {
      parsed = await akReadCsvFile(file);
      if (parsed.notKeys) { toast(AK_CSV_NOT_KEYS, null, "info"); return; }
    } else if (/\.zip$/i.test(file.name || "")) {
      parsed = await akPeekZip(await file.arrayBuffer());
      if (!parsed) { toast("That ZIP has no post-call analysis keys file — use one made by Export keys.", null, "info"); return; }
    } else if (/\.(json|md|markdown|txt)$/i.test(file.name || "")) {
      parsed = await akReadTextFile(file);
      if (parsed.notKeys) { toast(AK_TEXT_NOT_KEYS, null, "info"); return; }
    } else { toast("Choose the .zip or .json from Export keys, a .md, or a .csv (like Download Sample).", null, "info"); return; }
    if (parsed.error) { toast(parsed.error, null, "info"); return; }
    if (!parsed.keys.length) { toast("The file lists no keys.", null, "info"); return; }
    await akRunImport(parsed);
  }
  function akExport() {
    var keys = akRead();
    if (!keys) { toast("Open the post-call analysis keys first.", null, "info"); return; }
    if (!keys.length) { toast("This bot has no post-call analysis keys to export.", null, "info"); return; }
    var bot = nameFromUI() || assistantName() || "bot";
    saveZip([{ name: AK_FILE, content: akBuildFile(keys) }], fileBase(bot) + " - post-call analysis keys.zip");
    toast("Exported " + keys.length + " post-call analysis key" + (keys.length === 1 ? "" : "s") + ".");
  }
  // Download / upload arrows drawn like the page's own icons (Ringg: 14 px, Test Analysis).
  // Rezolv's icons are Lucide at 16 px (its Test Analysis button: "lucide lucide-chart-area"):
  // Lucide's own download / upload there, so the arrows match the page's icon set.
  var AK_ICON = {
    down: '<path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/>',
    up: '<path d="M12 20V9"/><path d="M7 14l5-5 5 5"/><path d="M5 4h14"/>',
    lucideDown: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
    lucideUp: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>'
  };
  // Icon look copied from the page's own button (its Test Analysis icon) each time
  // a button is drawn, so ours follow the page if it changes its icon style:
  // size, line weight, line ends and (Lucide pages) the "lucide" class. Ringg
  // draws its line inside a <mask>, so the weight is read from there too.
  // The page's values are used only when they look sane; else the defaults.
  function akIconLook(like, lucide) {
    var look = { px: lucide ? "16px" : "14px", sw: lucide ? "2" : "1.5", cap: "round", join: "round", lucide: lucide };
    try {
      var ref = like && like.querySelector("svg");
      if (!ref) return look;
      var pick = function (attr) {
        var v = ref.getAttribute(attr);
        if (v) return v;
        var k = ref.querySelector("[" + attr + "]");
        return k ? k.getAttribute(attr) : "";
      };
      var w = ref.getAttribute("width");
      if (w && /^\d+(\.\d+)?(px)?$/.test(w) && parseFloat(w) >= 10 && parseFloat(w) <= 32) look.px = /px$/.test(w) ? w : w + "px";
      var sw = pick("stroke-width");
      if (sw && /^\d+(\.\d+)?$/.test(sw) && +sw >= 0.5 && +sw <= 3) look.sw = sw;
      var cap = pick("stroke-linecap"); if (/^(round|square|butt)$/.test(cap)) look.cap = cap;
      var join = pick("stroke-linejoin"); if (/^(round|miter|bevel)$/.test(join)) look.join = join;
      look.lucide = /(^|\s)lucide(\s|$)/.test(ref.getAttribute("class") || "") || lucide;
    } catch (e) {}
    return look;
  }
  function akSvg(paths, like, lucideName) {
    var L = akIconLook(like, akPlatform() === "rezolv");
    var s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    s.setAttribute("width", L.px); s.setAttribute("height", L.px); s.setAttribute("viewBox", "0 0 24 24");
    if (L.lucide && lucideName) s.setAttribute("class", "lucide lucide-" + lucideName);
    s.setAttribute("fill", "none"); s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", L.sw);
    s.setAttribute("stroke-linecap", L.cap); s.setAttribute("stroke-linejoin", L.join); s.setAttribute("aria-hidden", "true");
    s.innerHTML = paths;
    return s;
  }
  function akMakeBtn(text, like, onClick, icon) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = like ? like.className : "";
    b.textContent = "";
    if (icon) b.appendChild(akSvg(AK_ICON[icon], like, icon === "lucideDown" || icon === "down" ? "download" : "upload"));
    b.appendChild(document.createTextNode(text));
    b.setAttribute("data-pp-ak", "1");
    b.addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); onClick(); });
    return b;
  }
  function akTestBtn() {
    // the page's own Test Analysis inside the analysis card only (never another one elsewhere)
    var scope = null;
    if (akPlatform() === "rezolv") scope = akRezolvRoot();
    else { var rb = akRinggBox(), n = rb && rb.box; for (var i = 0; i < 6 && n; i++) { n = n.parentElement; if (n && /Test Analysis/.test(n.textContent || "")) { scope = n; break; } } }
    if (!scope) return null;
    return [].slice.call(scope.querySelectorAll("button")).filter(function (b) { return /Test Analysis/.test(b.textContent || "") && !b.hasAttribute("data-pp-ak"); })[0] || null;
  }
  // ---- Remove all (v5.1.0, decided 2026-12-02) ---------------------------------
  // Removes every post-call analysis key ON THE PAGE ONLY — never presses Save:
  // Save keeps it, Discard / reload brings the keys back. Always downloads the
  // Export keys ZIP first as a backup (if that can't be built, nothing is
  // removed). Two-step: "Remove all" → "Yes, remove N keys" / "Cancel" (5 s).
  // Never presses Save, so it may run on top of unsaved edits (v5.9.9).
  var AK_BIN = '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>';
  // The page's own "danger" red, read off a throw-away probe with its class.
  function akDangerColor() {
    var p = document.createElement("span"), c = "";
    p.className = akPlatform() === "rezolv" ? "text-critical" : "text-danger";
    p.style.position = "absolute"; p.style.visibility = "hidden"; p.textContent = "x";
    try { document.body.appendChild(p); c = getComputedStyle(p).color; } catch (e) {}
    try { p.remove(); } catch (e) {}
    return c && c !== getComputedStyle(document.body).color ? c : "rgb(220, 38, 38)";
  }
  function akRemoveBtnsNow() {
    if (akPlatform() === "rezolv") {
      var MPI = window.MagicPortImport, m = (MPI && MPI._read && MPI._read.v2AnalysisKeys) ? MPI._read.v2AnalysisKeys() : {};
      return Object.keys(m).map(function (k) { return { name: k, btn: m[k].removeBtn }; });
    }
    var rb = akRinggBox(); if (!rb) return [];
    return [].slice.call(rb.box.querySelectorAll('button[aria-label^="Remove "]')).map(function (b) {
      return { name: akNorm(b.getAttribute("aria-label").replace(/^Remove\s+/, "")), btn: b };
    });
  }
  async function akRemoveAll() {
    var d = akD(), out = { removed: [], failed: [], backup: "", blocked: "" };
    if (_akBusy || _mpRun || (typeof ppBusy === "function" && ppBusy())) { toast("Another PromptPort task is running — wait for it to finish.", null, "info"); return; }
    if (typeof ppLock === "function" && !ppLock("import")) { toast(BUSY_MSG, null, "info"); return; }
    _akBusy = true;
    try {
      // 1. unsaved edits are fine (nothing is saved here; the backup below holds
      // the keys as they are on the page). Only a Save still running is waited
      // for: it redraws the list when it ends.
      if (akPlatform() === "rezolv") {
        if (d.v2SaveBar() && d.saveInFlight() && !(await d.waitFor(function () { return !d.saveInFlight(); }, 15000, 200))) out.blocked = "the page is still saving. Wait for it to finish, then try again";
        else out.dirty = !!d.v2SaveBar();
      } else out.dirty = !!akRinggUnsaved();
      var keys = akRead() || [];
      if (!out.blocked && !keys.length) out.blocked = "there are no post-call analysis keys to remove";
      if (out.blocked) { akShowRemoveResults(out); return; }
      // 2. backup first (the same Export ZIP); nothing is removed without it
      var bot = nameFromUI() || assistantName() || "bot";
      var bname = fileBase(bot) + " - post-call analysis keys (backup before remove all).zip";
      try { saveZip([{ name: AK_FILE, content: akBuildFile(keys) }], bname); out.backup = bname; }
      catch (e) { out.blocked = "the backup ZIP couldn't be made, so nothing was removed"; akShowRemoveResults(out); return; }
      await d.sleep(600);
      // 3. remove every key on the page (the page's own Remove buttons) — all
      // at once: click each listed button back to back (no wait per key), then
      // look once; a pass that a re-render cut short is simply repeated.
      var names0 = akRemoveBtnsNow().map(function (x) { return x.name; });
      // (a page that redraws its list after every click detaches the other
      // buttons: then each pass removes one — so allow one pass per key)
      for (var pass = 0; pass < names0.length + 3; pass++) {
        var list = akRemoveBtnsNow();
        if (!list.length) break;
        list.forEach(function (it) { if (it.btn && it.btn.isConnected) { try { d.clickEl(it.btn); } catch (e) {} } });
        await d.waitFor(function () { return akRemoveBtnsNow().length < list.length; }, 1500, 60);
      }
      var left = akRemoveBtnsNow();
      names0.forEach(function (n) { if (!left.some(function (x) { return x.name === n; })) out.removed.push(n); });
      left.forEach(function (x) { out.failed.push(x.name + " — still on the page (its Remove didn't take)"); });
    } finally { _akBusy = false; if (typeof ppUnlock === "function") ppUnlock("import"); }
    akShowRemoveResults(out);
  }
  function akShowRemoveResults(out) {
    try { ensureUI(); ppShowHost(true); } catch (e) {}
    freshPanel("Import results");
    var head = el("div", "rs-donehead");
    head.innerHTML = out.removed.length ? IC.done : IC.err.replace(/width="24" height="24"/, 'width="42" height="42" class="rs-shake"');
    var ht = el("div");
    ht.appendChild(el("div", "rs-donehead-t", out.blocked ? "Nothing was removed" : out.removed.length ? out.removed.length + " post-call analysis key" + (out.removed.length === 1 ? "" : "s") + " removed on the page" : "No keys were removed"));
    ht.appendChild(el("div", "rs-donehead-s", out.blocked ? "Stopped: " + out.blocked + "." :
      out.dirty ? "Not saved yet — press Save on the page to keep this. The page already had unsaved changes: Discard or a reload brings back the last saved keys and drops those changes too."
      : "Not saved yet — press Save on the page to keep this, or Discard / reload the page to bring the keys back."));
    head.appendChild(ht);
    panel.appendChild(head);
    if (out.backup) panel.appendChild(lineRow("✓", null, "Backup downloaded first", null, out.backup + (out.dirty ? " — the keys as they were on the page, with your unsaved changes. Import keys with this file adds them back."
      : " — to undo now, Discard or reload the page (nothing is saved). After a Save, Import keys with this file adds them back.")));
    out.removed.forEach(function (n) { panel.appendChild(lineRow("✓", null, n, "removed, not saved")); });
    out.failed.forEach(function (n) { panel.appendChild(lineRow("✕", null, n)); });
    addCloseRow();
    akFocusHead(head);
  }
  // The result opened from a page button: put focus on its heading (inside the panel).
  function akFocusHead(head) {
    try { var t = head.querySelector(".rs-donehead-t"); if (t) { t.tabIndex = -1; t.focus(); } } catch (e) {}
  }
  function akMakeRemoveBtn(like, pushRight) {
    var red = akDangerColor();
    var wrap = document.createElement("span");
    wrap.style.display = "contents";
    wrap.setAttribute("data-pp-ak-rm", "1");
    function icon(btn) { btn.insertBefore(akSvg(AK_BIN, like, "trash-2"), btn.firstChild); }
    var timer = null;
    // Keyboard: focus moves with the step (it never drops to the page body), and Escape cancels.
    function hadFocus() { var a = document.activeElement; return !!(a && wrap.contains(a)); }
    function idle() {
      wrap._akAsking = false;
      var refocus = hadFocus();
      clearTimeout(timer);
      wrap.textContent = "";
      var b = akMakeBtn("Remove all", like, ask);
      // The page's own secondary button (its fill and border) with red text + icon only.
      b.style.color = red;
      if (pushRight) b.style.marginLeft = "auto";
      icon(b);
      wrap.appendChild(b);
      if (refocus) { try { b.focus(); } catch (e) {} }
    }
    function ask() {
      // Never during another task: Magic Port clicks a visible "Cancel" by text,
      // and this step shows one.
      if (_mpRun || _akBusy || (typeof ppBusy === "function" && ppBusy())) { toast("Another PromptPort task is running — wait for it to finish.", null, "info"); return; }
      var n = (akRead() || []).length;
      if (!n) { toast("There are no post-call analysis keys to remove.", null, "info"); return; }
      wrap.textContent = "";
      var yes = akMakeBtn("Yes, remove " + n + " key" + (n === 1 ? "" : "s"), like, function () {
        clearTimeout(timer); yes.disabled = true; no.disabled = true;   // running: neither can be pressed again
        akRemoveAll().then(idle, idle);
      });
      yes.style.background = red; yes.style.borderColor = red; yes.style.color = "#fff";
      if (pushRight) yes.style.marginLeft = "auto";
      icon(yes);
      var no = akMakeBtn("Cancel", like, idle);
      [yes, no].forEach(function (bt) { bt.addEventListener("keydown", function (e) { if (e.key === "Escape" && !yes.disabled) { e.preventDefault(); e.stopPropagation(); idle(); } }); });
      wrap.appendChild(yes); wrap.appendChild(no);
      try { yes.focus(); } catch (e) {}
      timer = setTimeout(idle, 5000);
      wrap._akAsking = true;
    }
    wrap._akIdle = idle;
    idle();
    return wrap;
  }
  function akEnsureButtons() {
    try {
      if (!ppOn("keys")) {   // switched off: take our buttons off the card (not mid-task)
        if (!_akBusy) [].forEach.call(document.querySelectorAll("[data-pp-ak-wrap],[data-pp-ak-rm]"), function (n) { n.remove(); });
        return;
      }
      if (!ppInApp()) return;
      // Off the analysis page: nothing to add, and no scan of the page's buttons.
      if (!(akPlatform() === "rezolv" ? akRezolvRoot() : akRinggBox())) return;
      var w0 = document.querySelector("[data-pp-ak-wrap]"), r0 = document.querySelector("[data-pp-ak-rm]");
      if (w0 && w0.isConnected && r0 && r0.isConnected) return;
      // the page re-drew one of them: take both out and add them again together
      if (w0) w0.remove();
      if (r0) r0.remove();
      var like = akTestBtn();
      if (akPlatform() === "rezolv") {
        // Beside Test Analysis (like Ringg, chosen 2026-12-02): its row is
        // "Test Analysis · Coming soon · <note, ml-auto>" — the buttons go after
        // the tag and before the right-hand note.
        if (!akRezolvAddRow() || !like || !like.parentElement) return;
        var tbar = like.parentElement;
        var note = [].slice.call(tbar.children).filter(function (c) { return /(^|\s)ml-auto(\s|$)/.test(String(c.className || "")); })[0] || null;
        var wrap = document.createElement("span");
        wrap.setAttribute("data-pp-ak-wrap", "1");
        wrap.style.display = "contents";
        wrap.appendChild(akMakeBtn("Export keys", like, akExport, "lucideDown"));
        wrap.appendChild(akMakeBtn("Import keys", like, function () { akPick(akImportFile); }, "lucideUp"));
        tbar.insertBefore(wrap, note);
        tbar.appendChild(akMakeRemoveBtn(like, false));   // far right, after the note (ml-auto)
      } else {
        // Ringg (Option C, chosen 2026-12-02): beside Save and Test Analysis in
        // their own row ("flex w-fit gap-2"), same style + a 14 px icon each.
        if (!akRinggBox() || !like || !like.parentElement) return;
        var bar = like.parentElement;
        var span = document.createElement("span");
        span.setAttribute("data-pp-ak-wrap", "1");
        span.style.display = "contents";
        span.appendChild(akMakeBtn("Export keys", like, akExport, "down"));
        span.appendChild(akMakeBtn("Import keys", like, function () { akPick(akImportFile); }, "up"));
        bar.appendChild(span);
        // Remove all at the card's far right: the row is "w-fit", so let it span the width.
        bar.style.width = "100%";
        bar.appendChild(akMakeRemoveBtn(like, true));
      }
    } catch (e) {}
  }
  setInterval(function () {
    akEnsureButtons();
    try { akRinggWatchSave(); } catch (e) {}
    // Magic Port clicks a visible "Cancel" by text: never leave ours showing during a run
    try { var rmw = _mpRun && document.querySelector("[data-pp-ak-rm]"); if (rmw && rmw._akAsking && rmw._akIdle) rmw._akIdle(); } catch (e) {}
  }, 800);


  // ---- boot ---------------------------------------------------------------
  try { mpDash2Hosts(); } catch (e) {}   // read the manifest now: an orphaned script can't later
  askInterceptorForLatest();
  // Switches changed in the toolbar: show / hide now, in every open tab. A task
  // that is running finishes first (the change is applied when it is done).
  var _swWait = null, _swAfterTask = false;
  var _swLast = null;
  function ppApplySwitches() {
    clearTimeout(_swWait);
    if (_mpRun || _akBusy || ppBusy()) { _swAfterTask = true; _swWait = setTimeout(ppApplySwitches, 1000); return; }
    // A task just finished under a switch that is now off: leave its report on
    // screen and apply the change once the person closes the panel.
    if (_swAfterTask && UI.card && !(ppPanelOn() && ppInApp())) { _swWait = setTimeout(ppApplySwitches, 1000); return; }
    _swAfterTask = false;
    // Rebuild the panel only when what it shows changed (main / Main Prompt /
    // Magic Port); Post Call Analysis or Call recording leave an open panel alone.
    var now = [ppPanelOn(), ppOn("prompt"), ppOn("magic")].join();
    var panelChanged = now !== _swLast;
    _swLast = now;
    // An open Import report / review stays as it is (the tabs update the next
    // time the panel is drawn); Export and Find redraw, or close when all off.
    var keepOpen = UI.card && ppPanelOn() && ppInApp() && currentTab !== "export" && !(currentTab === "find" && !ppOn("prompt"));
    if (panelChanged && keepOpen) {   // just drop a Find tab whose tool went off
      try { [].forEach.call(UI.card.querySelectorAll(".rs-tab"), function (t) { if (/^find$/i.test((t.textContent || "").trim())) t.style.display = ppOn("prompt") ? "" : "none"; }); } catch (e) {}
    }
    if (panelChanged && !keepOpen) {
      _appPath = null;
      var wasOpen = !!UI.card;
      if (wasOpen) closePanel();
      ppAppCheck();
      if (wasOpen && ppPanelOn() && ppInApp()) openPanel();
    }
    akEnsureButtons();
  }
  try { window.PPSettings.onChange(ppApplySwitches); } catch (e) {}
  var ppBoot = function () {
    _swLast = [ppPanelOn(), ppOn("prompt"), ppOn("magic")].join();
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", ensureUI);
    else ensureUI();
  };
  try { window.PPSettings.ready.then(ppBoot, ppBoot); } catch (e) { ppBoot(); }
  // SPA navigation in and out of the app: the Navigation API where there is
  // one, popstate, and a light path poll for pushState navigations.
  try {
    if (window.navigation && typeof window.navigation.addEventListener === "function") window.navigation.addEventListener("navigatesuccess", ppAppCheck);
  } catch (e) {}
  window.addEventListener("popstate", ppAppCheck);
  setInterval(ppAppCheck, 1000);
})();
