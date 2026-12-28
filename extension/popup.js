/* popup.js — toolbar popup: the main switch and one switch per tool (v6.1). */
(function () {
  "use strict";
  var S = window.PPSettings;
  var TOOLS = ["prompt", "keys", "magic", "audio"];
  var BOT = ["prompt", "keys", "magic"];
  function $(id) { return document.getElementById(id); }
  var st = S.all(), loaded = false;

  try { $("ver").textContent = "v" + chrome.runtime.getManifest().version; } catch (e) {}

  function set(btn, v) { btn.setAttribute("aria-checked", v ? "true" : "false"); btn.disabled = !loaded; }
  function draw() {
    set($("sw-on"), st.on);
    $("state").textContent = st.on ? "ON" : "OFF";
    $("off").hidden = st.on;
    $("tools").hidden = !st.on;
    if (!st.on) $("newer").hidden = true;
    TOOLS.forEach(function (k) { set($("sw-" + k), st[k]); });
    var n = BOT.filter(function (k) { return st[k]; }).length;
    set($("sw-all"), n === BOT.length);
    var part = n > 0 && n < BOT.length;   // shown on the row only when some, not all, are on
    $("d-all").textContent = part ? n + " of 3 bot tools on" : "All three bot tools";
    $("d-all").className = part ? "part" : "sr-only";
    if (loaded) $("tools").removeAttribute("aria-busy");
  }
  var NAMES = { on: "PromptPort", prompt: "Main Prompt", keys: "Post Call Analysis", magic: "Magic Port", audio: "Call recording" };
  function say(t) { var l = $("live"); l.textContent = ""; setTimeout(function () { l.textContent = t; }, 50); }
  // Nothing is saved before the stored switches are read (else the defaults
  // could overwrite them); a failed save redraws what is really stored.
  function save() {
    if (!loaded) return;
    S.save(st, function (err) { if (err) { st = S.all(); draw(); say("Couldn't save. Try again."); } });
    draw();
  }

  $("sw-on").addEventListener("click", function () { st.on = !st.on; save(); say("PromptPort " + (st.on ? "on" : "off")); });
  $("sw-all").addEventListener("click", function () {
    var v = !BOT.every(function (k) { return st[k]; });
    BOT.forEach(function (k) { st[k] = v; });
    save(); say("All 3 bot tools " + (v ? "on" : "off"));
  });
  TOOLS.forEach(function (k) {
    $("sw-" + k).addEventListener("click", function () { st[k] = !st[k]; save(); say(NAMES[k] + " " + (st[k] ? "on" : "off")); });
  });

  // Two copies of PromptPort: does the open page use a newer one? Only this
  // copy's own script on that page is asked (no answer: nothing is shown).
  function askPage() {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, function (t) {
        if (chrome.runtime.lastError || !t || !t[0]) return;
        chrome.tabs.sendMessage(t[0].id, { ppCopy: 1 }, function (r) {
          if (chrome.runtime.lastError) return;
          $("newer").hidden = !(st.on && r && r.newer);
        });
      });
    } catch (e) {}
  }

  S.ready.then(function () { loaded = true; st = S.all(); draw(); askPage(); });
  S.onChange(function () { setTimeout(askPage, 300); });   // the page follows the switch first
  S.onChange(function () { if (loaded) { st = S.all(); draw(); say("Switches changed in another window"); } });   // changed in another window
  draw();
})();
