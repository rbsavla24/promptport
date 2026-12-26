/*
 * host.js — which dashboard is this page?
 *
 * The extension supports two voice-bot dashboard layouts:
 *   - "dash5": a 5-field editor (First Message, Objective, Response
 *     Guidelines, Conversation Script, FAQs)
 *   - "dash2": a 2-field editor (First Message, Main Prompt)
 * Their web addresses live in ONE place only: manifest.json. content_scripts
 * entry [1] lists the 5-field dashboard's addresses and entry [2] the 2-field
 * dashboard's. This file reads those match patterns at run time, so no
 * host name is repeated anywhere in the code.
 *
 * The manifest injects on the WHOLE host (so in-app navigation into the bot
 * editor from another part of the panel still has the scripts). Where on that
 * host the dashboard app itself lives is decided here at run time (APP_PATH):
 * the 5-field dashboard is /dashboard on its host, the 2-field one the
 * /voicebot/ app of its panel host.
 */
(function () {
  "use strict";
  var esc = function (s) { return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"); };
  function parse(pattern) {
    var m = /^(\*|https?):\/\/([^/]+)(\/.*)$/.exec(pattern || "");
    if (!m) return null;
    var host = m[2] === "*" ? "[^/]+" : (m[2].indexOf("*.") === 0 ? "(?:[^/]+\\.)?" + esc(m[2].slice(2)) : esc(m[2]));
    return {
      host: new RegExp("^" + host + "$", "i"),
      // Match patterns ignore the port (Chrome injects on any port), so does this.
      url: new RegExp("^" + (m[1] === "*" ? "https?" : m[1]) + ":\\/\\/" + host + "(?::\\d+)?" + esc(m[3]).replace(/\\\*/g, ".*").replace(/\*/g, ".*") + "$", "i")
    };
  }
  // The part of a layout's host that is the dashboard app (null = all of it).
  // "poc": the Voicebot POC admin (2-field: Opening line + Persona prompt),
  // only its template editor — an existing template or a new one.
  var APP_PATH = { dash5: /^\/dashboard(?:\/|$)/i, dash2: /^\/voicebot(?:\/|$)/i,
    poc: /^\/admin\/templates\/(?:new|[^\/]+\/edit)\/?$/i };
  function pathOf(url) {
    try { return new URL(String(url)).pathname; } catch (e) { return ""; }
  }
  var cache = null;
  function lists() {
    if (cache) return cache;
    var cs = [];
    try { cs = (chrome.runtime.getManifest().content_scripts) || []; } catch (e) {}
    var pick = function (i) { return ((cs[i] && cs[i].matches) || []).map(parse).filter(Boolean); };
    // the POC sites: the content_scripts entry that loads template-keys.js
    var pocAt = -1;
    cs.forEach(function (c, i) { if (pocAt === -1 && c && (c.js || []).indexOf("template-keys.js") !== -1) pocAt = i; });
    cache = { dash5: pick(1), dash2: pick(2), poc: pocAt === -1 ? [] : pick(pocAt) };
    return cache;
  }
  function any(list, key, value) { return list.some(function (p) { return p[key].test(value); }); }
  // In-page: by hostname, so in-app navigation to other paths keeps the layout.
  function layout(hostname) {
    var h = String(hostname != null ? hostname : (typeof location !== "undefined" ? location.hostname : "") || "");
    var L = lists();
    if (any(L.poc, "host", h)) return "poc";
    if (any(L.dash2, "host", h)) return "dash2";
    if (any(L.dash5, "host", h)) return "dash5";
    return "";
  }
  // Is this path (default: the current page's) inside the dashboard app of
  // the layout? Re-check on in-app navigation; the scripts stay loaded.
  function inApp(path, lay) {
    var l = lay != null ? lay : layout();
    if (!l) return false;
    var re = APP_PATH[l];
    var p = String(path != null ? path : (typeof location !== "undefined" ? location.pathname : "") || "");
    return !re || re.test(p);
  }
  // Toolbar popup: by full address — the manifest's host match plus the app
  // path, the same rule the page itself applies (inApp).
  function layoutOfUrl(url) {
    var u = String(url || ""), L = lists(), l = "";
    if (any(L.poc, "url", u)) l = "poc";
    else if (any(L.dash2, "url", u)) l = "dash2";
    else if (any(L.dash5, "url", u)) l = "dash5";
    return l && inApp(pathOf(u), l) ? l : "";
  }
  // Waiting in a background tab (v6.1). Chrome stretches a hidden tab's timers to
  // 1 s and more, so short waits there are timed by bg.js. The old way (spinning
  // on MessageChannel until the time was up) kept a processor core busy per tab,
  // so several imports at once starved each other; it is only the fallback when
  // the worker can't be reached. `beat` runs after every wait: during an import
  // it lets the page draw its waiting frames (see interceptor.js, "frames").
  function spin(ms, done) {
    var end = Date.now() + ms, ch = new MessageChannel();
    ch.port1.onmessage = function () {
      if (Date.now() >= end) { ch.port1.close(); done(); return; }
      ch.port2.postMessage(0);
    };
    ch.port2.postMessage(0);
  }
  function hiddenSleep(ms) {
    return new Promise(function (res) {
      var over = false, end = Date.now() + ms;
      function done() {
        if (over) return; over = true;
        try { if (hiddenSleep.beat) hiddenSleep.beat(); } catch (e) {}
        res();
      }
      function fallback() { if (!over) spin(Math.max(0, end - Date.now()), done); }
      if (ms < 2) { spin(0, done); return; }
      try {
        chrome.runtime.sendMessage({ ppTimer: ms }, function (r) {
          var err = chrome.runtime.lastError;
          if (err || !r) fallback(); else done();
        });
      } catch (e) { fallback(); return; }
      setTimeout(done, ms + 1000);   // the worker never answered
    });
  }
  hiddenSleep.beat = null;
  window.PPHiddenSleep = hiddenSleep;
  window.PPHost = { layout: layout, layoutOfUrl: layoutOfUrl, inApp: inApp };
})();
