/* bg.js — service worker (v6.1): keeps the toolbar icon's OFF badge right
   from browser start, install and every switch change (no popup needed). */
"use strict";
var KEY = "ppSwitches";
function badge() {
  try {
    var a = chrome.storage.local;
    a.get(KEY, function (got) {
      var v = got && got[KEY], on = !!(v && v.on === true);
      chrome.action.setBadgeText({ text: on ? "" : "OFF" });
      chrome.action.setBadgeBackgroundColor({ color: "#6e6e6e" });
      chrome.action.setTitle({ title: on ? "PromptPort" : "PromptPort (off)" });
    });
  } catch (e) {}
}
chrome.runtime.onInstalled.addListener(badge);
chrome.runtime.onStartup.addListener(badge);
chrome.storage.onChanged.addListener(function (ch, area) { if (area === "local" && ch[KEY]) badge(); });
badge();
// v6.1: a clock for tabs in the background. Chrome slows the timers of a tab
// you are not looking at; this worker's timers run at normal speed. A page
// script asks { ppTimer: ms } and gets the answer when the time is up.
chrome.runtime.onMessage.addListener(function (m, from, reply) {
  if (!m || typeof m.ppTimer !== "number" || !from || from.id !== chrome.runtime.id) return;
  setTimeout(function () { try { reply(1); } catch (e) {} }, Math.max(0, Math.min(5000, m.ppTimer)));
  return true;   // answered later
});
