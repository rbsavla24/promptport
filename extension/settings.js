/*
 * settings.js — the toolbar switches (v6.1).
 *
 * One main switch and one switch per tool, kept in chrome.storage.local (on
 * this computer only, never synced) until the person changes them:
 *   on      the whole plugin            (default OFF)
 *   prompt  Main Prompt: export / import / find
 *   keys    Post Call Analysis: keys export / import; Client analysis download
 *   magic   Magic Port: full-bot export / import
 *   audio   Call recording download button
 * A tool works only when the main switch AND its own switch are on. Every
 * script asks PPSettings.has(tool) before it shows or does anything, and
 * re-checks on PPSettings.onChange (all open tabs update at once).
 */
(function () {
  "use strict";
  if (window.PPSettings) return;
  var KEY = "ppSwitches";
  var DEFAULTS = { on: false, prompt: true, keys: true, magic: true, audio: true };
  var cur = clone(DEFAULTS), fns = [];
  function clone(o) { var r = {}; for (var k in o) r[k] = o[k]; return r; }
  function merge(v) {
    var r = clone(DEFAULTS);
    if (v && typeof v === "object") for (var k in DEFAULTS) if (typeof v[k] === "boolean") r[k] = v[k];
    return r;
  }
  function area() {
    try { return chrome.storage && chrome.storage.local; } catch (e) { return null; }
  }
  var ready = new Promise(function (res) {
    var a = area();
    if (!a) { res(cur); return; }   // no storage: stays OFF
    try {
      a.get(KEY, function (got) {
        try { if (!chrome.runtime.lastError) cur = merge(got && got[KEY]); } catch (e) {}
        res(cur);
      });
    } catch (e) { res(cur); }
  });
  try {
    chrome.storage.onChanged.addListener(function (ch, name) {
      if (!ch[KEY] || name !== "local") return;
      var before = cur;
      cur = merge(ch[KEY].newValue);
      fns.forEach(function (f) { try { f(cur, before); } catch (e) {} });
    });
  } catch (e) {}
  window.PPSettings = {
    KEY: KEY, DEFAULTS: DEFAULTS, ready: ready,
    all: function () { return clone(cur); },
    has: function (tool) { return !!(cur.on && (tool == null || cur[tool])); },
    onChange: function (f) { fns.push(f); },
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
