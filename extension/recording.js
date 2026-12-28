/*
 * recording.js — Rezolv client panel (panels.gorezolv.com/client/, and QA at
 * client-panel.qa.devrezolv.com): a small download icon beside the call
 * recording player in the Communication History drawer. Nothing else: no
 * launcher, no panel on these pages.
 *
 * The page's player fetches the recording (an .mp3 behind a short-lived signed
 * storage link) each time a call's drawer opens. The button saves the recording
 * the page loaded for THIS call — the one fetch that started as this player
 * appeared — under its original file name, after checking that its date matches
 * the call's Date. If that can't be told apart (still loading, or two loaded at
 * once) it says so and saves nothing, rather than guess. The file is fetched by
 * the page's own rules (the same link the player just used) and saved locally;
 * it is never sent anywhere else.
 */
(function () {
  "use strict";
  if (window.__ppRecordingLoaded) return;
  window.__ppRecordingLoaded = true;

  // Where the client panel app lives: under /client/ on production, the whole
  // site on the QA client panel.
  function inClientApp() {
    var h = location.hostname, p = location.pathname;
    if (/^client-panel\.qa\.devrezolv\.com$/i.test(h)) return true;
    return /^\/client(?:\/|$)/i.test(p);
  }
  var TIME_RE = /^\s*\d{1,2}:\d{2}(?::\d{2})?\s*\/\s*\d{1,2}:\d{2}(?::\d{2})?\s*$/;
  var AUDIO_RE = /\.(mp3|wav|m4a|ogg|aac|webm)$/i;
  var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  // Ours carry this copy's id; older builds' buttons are [data-pp-rec].
  var MARK = "data-pp7-rec", ME = (window.PPSettings && window.PPSettings.me) || "1";
  var MINE = "[" + MARK + '="' + ME + '"]', PLAY = "button:not([" + MARK + "]):not([data-pp-rec])";
  // A player appears a moment after its call is opened, and the page starts
  // loading that call's recording at the same moment.
  var BEFORE_MS = 1500, AFTER_MS = 20000;

  // ---- recordings the page loaded -----------------------------------------
  // Kept from a PerformanceObserver, which still reports entries after the
  // page's resource-timing buffer (250 entries) is full.
  var recs = [];           // { t: startTime, url }
  var ours = [];           // { url, t } fetches this script made itself (never a page load)
  function noteEntry(e) {
    var u;
    try { u = new URL(e.name); } catch (x) { return; }
    if (u.protocol !== "https:" || !AUDIO_RE.test(u.pathname)) return;
    for (var o = 0; o < ours.length; o++) if (ours[o].url === u.href && Math.abs(ours[o].t - e.startTime) < 250) return;
    for (var i = 0; i < recs.length; i++) if (recs[i].url === u.href && recs[i].t === e.startTime) return;
    recs.push({ t: e.startTime, url: u.href });
    if (recs.length > 200) recs.splice(0, recs.length - 200);
  }
  try {
    new PerformanceObserver(function (list) { list.getEntries().forEach(noteEntry); })
      .observe({ type: "resource", buffered: true });
  } catch (e) {
    try { performance.getEntriesByType("resource").forEach(noteEntry); } catch (x) {}
  }
  function refreshRecs() {   // fallback when the observer isn't available
    try { performance.getEntriesByType("resource").forEach(noteEntry); } catch (e) {}
  }

  // The recording loaded for a player that appeared at `born`:
  // { url, name, day } | { why: "none" | "many" }.
  function recordingFor(born) {
    refreshRecs();
    var hits = [], seen = {};
    for (var i = 0; i < recs.length; i++) {
      var r = recs[i];
      if (r.t < born - BEFORE_MS || r.t > born + AFTER_MS) continue;
      var key = r.url.split("?")[0];
      if (!seen[key]) { seen[key] = 1; hits.push(r); }
    }
    if (!hits.length) return { why: "none" };
    if (hits.length > 1) return { why: "many" };
    var u = new URL(hits[0].url);
    var segs = u.pathname.split("/").filter(Boolean);
    var name = segs[segs.length - 1] || "recording.mp3";
    try { name = decodeURIComponent(name); } catch (e) {}
    name = name.replace(/[\\/:*?"<>|\u0000-\u001f‪-‮⁦-⁩]+/g, "_");
    var day = null;
    for (var k = 0; k < segs.length; k++) {
      var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(segs[k]);
      if (m) { day = Date.UTC(+m[1], +m[2] - 1, +m[3]); break; }
    }
    return { url: u.href, name: name, day: day };
  }

  // ---- the call's Date in the drawer ----------------------------------------
  function parseDay(text) {
    var m = /\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/i.exec(text || "");
    return m ? Date.UTC(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()] - 1, +m[1]) : null;
  }
  // The value under the drawer's "Date" label (nearest drawer around the player).
  function callDay(player) {
    var up = player.parentElement, guard = 0;
    while (up && up !== document.body && guard++ < 8) {
      var labels = up.querySelectorAll("div, span, p, dt, label");
      for (var i = 0; i < labels.length; i++) {
        var l = labels[i];
        if (l.children.length || (l.textContent || "").trim().toLowerCase() !== "date") continue;
        var d = parseDay(l.parentElement && l.parentElement.innerText);
        if (d != null) return d;
      }
      up = up.parentElement;
    }
    return null;
  }

  // ---- finding the player ----------------------------------------------------
  function hasPlay(box) { return !!(box && box.querySelector(PLAY)); }
  // The player box for a time text ("0:00 / 4:39"): the nearest ancestor (up to
  // 4 levels) that also holds a real button (Play). None → not a player.
  function playerFor(timeEl) {
    var box = timeEl.parentElement, guard = 0;
    while (box && guard++ < 4) {
      if (hasPlay(box)) return box;
      box = box.parentElement;
    }
    return null;
  }
  function timeLeaves(root) {
    var out = [];
    if (root.nodeType === 1 && !root.children.length && TIME_RE.test(root.textContent || "")) out.push(root);
    if (!root.querySelectorAll) return out;
    var nodes = root.querySelectorAll("div, span, p");
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n.children.length && TIME_RE.test(n.textContent || "")) out.push(n);
    }
    return out;
  }

  // ---- the button --------------------------------------------------------------
  // Icon-only, drawn like the player's own Play button (same classes, 15px icon
  // in the panel's primary colour). The state shows in the icon and the
  // tooltip; a finished download goes back to the download icon.
  var ICON = {
    idle: "M7.5 1.5v8.5m0 0L4.25 6.75M7.5 10l3.25-3.25M2.5 13h10",
    busy: "M7.5 2a5.5 5.5 0 1 0 5.5 5.5",
    done: "M3 7.75l3 3 6-6.5",
    error: "M7.5 3.5v5m0 2.75v.25"
  };
  var PRIMARY = "var(--color-primary, #4588e4)", ERROR = "#dc2626";
  var IDLE_TITLE = "Download this call recording";
  function setState(btn, state, title) {
    var path = btn.querySelector("path");
    if (path) {
      path.setAttribute("d", ICON[state] || ICON.idle);
      path.setAttribute("stroke", state === "error" ? ERROR : PRIMARY);
    }
    btn.style.opacity = state === "busy" ? "0.6" : "";
    btn.setAttribute("data-state", state);
    btn.title = title || IDLE_TITLE;
    btn.setAttribute("aria-label", btn.title);
    clearTimeout(btn._ppReset);
    btn._ppAt = Date.now();
    if (state === "done") btn._ppReset = setTimeout(function () { setState(btn, "idle"); }, 3000);
  }

  function save(blob, name) {
    var href = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = href;
    a.download = name;
    a.style.display = "none";
    a.addEventListener("click", function (e) { e.stopPropagation(); });   // page link handlers stay out of it
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(href); }, 60000);
  }

  async function download(btn, player) {
    if (btn.disabled) return;
    var rec = recordingFor(btn._ppBorn || 0);
    if (rec.why === "none") { setState(btn, "error", "This call's recording hasn't loaded yet. Wait a moment (or press play once), then try again."); return; }
    if (rec.why === "many") { setState(btn, "error", "More than one recording loaded at once. Close and reopen this call, then try again."); return; }
    var dd = callDay(player);
    if (rec.day != null && dd != null && Math.abs(rec.day - dd) > 86400000) {
      setState(btn, "error", "The loaded recording doesn't match this call's date. Close and reopen the call, then try again.");
      return;
    }
    btn.disabled = true;
    setState(btn, "busy", "Downloading…");
    try {
      var res;
      try { ours.push({ url: rec.url, t: performance.now() }); res = await fetch(rec.url, { credentials: "omit" }); }
      catch (e) {   // a cached copy without CORS headers: ask the server again
        ours.push({ url: rec.url, t: performance.now() });
        res = await fetch(rec.url, { credentials: "omit", cache: "reload" });
      }
      if (ours.length > 50) ours.splice(0, ours.length - 50);
      if (!res.ok) throw new Error(res.status === 403 ? "expired" : "http " + res.status);
      save(await res.blob(), rec.name);
      setState(btn, "done", "Downloaded: " + rec.name);
    } catch (e) {
      var expired = String(e && e.message) === "expired";
      setState(btn, "error", expired
        ? "The recording link has expired. Close and reopen the call, then try again."
        : "Couldn't download the recording. Close and reopen the call, then try again.");
    } finally {
      btn.disabled = false;
    }
  }

  function makeButton(player) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute(MARK, ME);
    btn._ppBorn = performance.now();   // when this call's player appeared
    // Same look as the Play button beside it: borrow its classes, with the
    // same values inline in case the page's styles change.
    var play = player.querySelector(PLAY);
    if (play && play.className) btn.className = play.className;
    btn.style.cssText = "cursor:pointer;border:none;border-radius:6px;background:#fff;padding:8px;margin-left:8px;" +
      "display:inline-flex;align-items:center;justify-content:center;flex:none;line-height:0;";
    var NS = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(NS, "svg");
    svg.setAttribute("width", "15"); svg.setAttribute("height", "15"); svg.setAttribute("viewBox", "0 0 15 15");
    svg.setAttribute("fill", "none"); svg.setAttribute("aria-hidden", "true");
    var path = document.createElementNS(NS, "path");
    path.setAttribute("stroke-width", "1.3"); path.setAttribute("stroke-linecap", "round"); path.setAttribute("stroke-linejoin", "round");
    svg.appendChild(path);
    btn.appendChild(svg);
    setState(btn, "idle");
    btn.addEventListener("click", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      download(btn, player);
    });
    return btn;
  }

  function addTo(player) {
    if (player.querySelector(MINE)) return;
    player.appendChild(makeButton(player));
  }
  // Only the parts of the page that changed are looked at (a big list page
  // costs nothing extra).
  // Toolbar switch "Call recording" (settings.js): off = no buttons, no scanning.
  function audioOn() { try { return !!(window.PPSettings && window.PPSettings.has("audio")); } catch (e) { return false; } }
  function scanIn(root) {
    if (!root || !inClientApp() || !audioOn()) return;
    timeLeaves(root).forEach(function (t) {
      if (t.closest("[" + MARK + "],[data-pp-rec]")) return;
      var p = playerFor(t);
      if (p) addTo(p);
    });
  }

  var pending = [], queued = false;
  function flush() {
    queued = false;
    var roots = pending; pending = [];
    for (var i = 0; i < roots.length; i++) if (roots[i].isConnected) scanIn(roots[i]);
  }
  try {
    new MutationObserver(function (muts) {
      if (!inClientApp() || !audioOn()) return;
      for (var i = 0; i < muts.length; i++) {
        var m = muts[i];
        if (m.type === "characterData") { if (m.target.parentElement) pending.push(m.target.parentElement); continue; }
        if (m.target && m.target.nodeType === 1 && m.target.closest && m.target.closest("[" + MARK + "],[data-pp-rec]")) continue;
        for (var j = 0; j < m.addedNodes.length; j++) {
          var n = m.addedNodes[j];
          if (n.nodeType === 1) pending.push(n);
          else if (n.nodeType === 3 && n.parentElement) pending.push(n.parentElement);
        }
      }
      if (pending.length && !queued) { queued = true; setTimeout(flush, 150); }
    }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  } catch (e) {}
  function applySwitch() {
    if (audioOn()) { if (document.body) scanIn(document.body); }
    else [].forEach.call(document.querySelectorAll(MINE), function (n) { if (n.getAttribute("data-state") !== "busy") n.remove(); });
  }
  // another copy of PromptPort takes over only after a running download, and
  // after its outcome (shown on the button only) could be seen
  try {
    window.PPSettings.holdWhile(function () {
      return [].some.call(document.querySelectorAll(MINE), function (b) {
        var s = b.getAttribute("data-state");
        return s === "busy" || (s !== "idle" && Date.now() - b._ppAt < 8000);
      });
    });
  } catch (e) {}
  try { window.PPSettings.onChange(applySwitch); window.PPSettings.ready.then(applySwitch); } catch (e) {}
})();
