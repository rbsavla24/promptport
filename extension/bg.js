/* bg.js — service worker (v5.9.6): keeps the toolbar icon's OFF badge right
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
