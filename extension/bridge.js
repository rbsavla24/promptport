/*
 * bridge.js  (ISOLATED world, document_start) — the extension's end of the
 * channel with interceptor.js (MAIN world).
 *
 * Both scripts run before any page script. They meet on one
 * <promptport-bridge> element: whichever runs first adds it under <html>, the
 * other takes it out again at once (and says "pp-hello" on it). Its data-pp says
 * who added it ("7b" this script, "7i" interceptor.js; older builds: "1"), so
 * another copy of PromptPort on the page never ends up on this channel: a
 * script only ever takes a partner's element. If no partner
 * shows up, the first one takes it out before the first page script runs.
 * From then on the element is detached and only these two scripts hold it.
 * That keeps the page out of the channel in practice, but interceptor.js shares
 * the page's JavaScript world, so its data could in principle be tampered with
 * there: everything received here is untrusted. Message shapes are checked
 * below, and content.js validates what it uses. content.js (same isolated
 * world, later) reads window.__ppBridge.
 */
(function () {
  "use strict";
  if (window.__ppBridge) return;
  var NS = "PROMPTPORT_BRIDGE";
  var FROM_PAGE = { "assistant-data": 1, "captures": 1, "call-record": 1 };     // interceptor → extension
  var TO_PAGE = { "request-latest": 1, "tool-fix": 1, "call-record-request": 1, "frames": 1, "keep-bots": 1 };       // extension → interceptor
  // Saved now (the isolated world's own built-ins, untouchable by the page).
  var CE = window.CustomEvent;
  var dispatch = EventTarget.prototype.dispatchEvent;
  var listen = EventTarget.prototype.addEventListener;
  var removeChild = Node.prototype.removeChild;
  var parentGet = (Object.getOwnPropertyDescriptor(Node.prototype, "parentNode") || {}).get;
  var getProto = Object.getPrototypeOf;
  var OBJ_PROTO = Object.prototype;

  function plainObject(o) {
    if (!o || typeof o !== "object" || Array.isArray(o)) return false;
    var p = getProto(o);
    return p === OBJ_PROTO || p === null;
  }
  function validFromPage(m) {
    return plainObject(m) && m.__ns === NS && typeof m.type === "string" &&
      FROM_PAGE.hasOwnProperty(m.type) && plainObject(m.payload);
  }
  function validToPage(m) {
    return plainObject(m) && m.__ns === NS && typeof m.type === "string" && TO_PAGE.hasOwnProperty(m.type);
  }

  var el = null;
  try {
    var de = document.documentElement;
    if (de) {
      var TAG = "promptport-bridge";
      for (var c = de.firstElementChild; c; c = c.nextElementSibling) {
        if (c.localName === TAG && c.getAttribute("data-pp") === "7i") { el = c; break; }
      }
      if (el) {
        // Second of the two: take it out now and tell the other side.
        removeChild.call(de, el);
        try { dispatch.call(el, new CE("pp-hello", { detail: null })); } catch (e) {}
      } else {
        el = document.createElement(TAG);
        el.setAttribute("data-pp", "7b");
        var mo = null, dropped = false, own = el;
        // One-shot: the backstops below do nothing once it has run.
        var drop = function () {
          if (dropped) return;
          dropped = true;
          var e0 = own; own = null;
          try { if (mo) { mo.disconnect(); mo = null; } } catch (e) {}
          try { var pn = parentGet ? parentGet.call(e0) : e0.parentNode; if (pn) removeChild.call(pn, e0); } catch (e) {}
        };
        listen.call(el, "pp-hello", drop);
        de.appendChild(el);
        // No partner in this document_start batch: out before the first page
        // script (the parser's insertions fire this at the checkpoint it runs
        // before each script). setTimeout / readystatechange are backstops.
        try { mo = new MutationObserver(function (recs) {
          // another copy's element coming or going is not the page starting
          if (recs.some(function (r) { return [].some.call(r.addedNodes, function (n) { return n.localName !== TAG; }); })) drop();
        }); mo.observe(document, { childList: true, subtree: true }); } catch (e) {}
        setTimeout(drop, 0);
        listen.call(document, "readystatechange", drop, { once: true });
      }
    }
  } catch (e) { el = null; }
  // Messages that arrive before content.js is ready are queued (bounded).
  var queue = [], handler = null, callHandler = null;   // callHandler: call-analysis.js, only while it asks
  if (el) listen.call(el, "pp-to-ext", function (ev) {
    var m = ev.detail;
    if (!validFromPage(m)) return;
    if (m.type === "call-record") { if (callHandler) { try { callHandler(m); } catch (e) {} } return; }
    if (handler) { try { handler(m); } catch (e) {} }
    else { queue.push(m); if (queue.length > 20) queue.shift(); }
  });
  window.__ppBridge = {
    ok: !!el,
    send: function (msg) {
      if (!el || !validToPage(msg)) return false;
      try { dispatch.call(el, new CE("pp-to-page", { detail: msg })); return true; } catch (e) { return false; }
    },
    onCallRecord: function (fn) { callHandler = typeof fn === "function" ? fn : null; },
    listen: function (fn) {
      handler = fn;
      var q = queue; queue = [];
      q.forEach(function (m) { try { fn(m); } catch (e) {} });
    }
  };
})();
