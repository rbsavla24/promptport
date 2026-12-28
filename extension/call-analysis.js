/*
 * call-analysis.js  (ISOLATED world) — v6.1
 *
 * Rezolv voicebot panel, Call history > a call > "Client analysis": a Download
 * button at the right end of the tab row. It saves that call's analysis as
 * call-analysis-<call id>.json, in the shape of Ringg's call analysis download.
 *
 * The record is the one the page itself already loaded for the open call
 * (interceptor.js reads it from the open drawer when the button is pressed, over
 * the bridge.js channel). It must be the call named in the address and carry the
 * same fields as the ones on screen, else nothing is saved. No request is made
 * and nothing is sent anywhere. What Rezolv doesn't have is null, never guessed.
 */
(function () {
  "use strict";
  if (window.__ppCallAnalysisLoaded) return;
  window.__ppCallAnalysisLoaded = true;

  // Ours carry this copy's id; 6.1 uses data-pp-analysis and removes every one it didn't add.
  var MARK = "data-pp7-analysis", ME = (window.PPSettings && window.PPSettings.me) || "1", NS = "PROMPTPORT_BRIDGE";
  var bridge = window.__ppBridge || null;

  // Part of Post Call Analysis: follows that toolbar switch.
  function on() {
    try { return /^\/voicebot(?:\/|$)/i.test(location.pathname) && !!(window.PPSettings && window.PPSettings.has("keys")); }
    catch (e) { return false; }
  }

  // ---- the open drawer --------------------------------------------------------
  // { tabs, list } of the drawer whose "Client analysis" tab is open and filled.
  function openAnalysis() {
    var tabs = document.querySelectorAll('[role="dialog"] [role="tab"][aria-selected="true"]');
    for (var i = 0; i < tabs.length; i++) {
      if ((tabs[i].textContent || "").trim().toLowerCase() !== "client analysis") continue;
      var panel = document.getElementById(tabs[i].getAttribute("aria-controls") || "");
      var list = panel && panel.querySelector("dl");
      var tabs2 = tabs[i].closest('[role="tablist"]');
      if (list && list.querySelector("dt") && tabs2) return { tabs: tabs2, list: list };
    }
    return null;
  }
  function squash(s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); }
  function label(s) { return squash(String(s).replace(/_/g, " ")).toLowerCase(); }
  // What the drawer shows: [{ name, value }]
  function shown(list) {
    return [].map.call(list.querySelectorAll("dt"), function (dt) {
      var n = "", dd = dt.parentElement && dt.parentElement.querySelector("dd");
      for (var c = dt.firstChild; c; c = c.nextSibling) if (c.nodeType === 3) n += c.nodeValue;
      return { name: label(n), value: squash(dd && dd.textContent) };
    });
  }

  // ---- the file -----------------------------------------------------------------
  function isObj(o) { return !!o && typeof o === "object" && !Array.isArray(o); }
  function parseObj(v) {
    if (typeof v === "string") { try { v = JSON.parse(v); } catch (e) { return null; } }
    return isObj(v) ? v : null;
  }
  function has(v) { return v != null && v !== "" && !(typeof v === "string" && /^(na|n\/a|null)$/i.test(v.trim())); }
  function orNull(v) { return has(v) ? v : null; }
  function bool(v) {
    if (typeof v === "boolean") return v;
    return /^true$/i.test(String(v)) ? true : /^false$/i.test(String(v)) ? false : null;
  }
  function list(v) {
    if (typeof v === "string") { try { v = JSON.parse(v); } catch (e) { return has(v) ? [v] : []; } }
    return Array.isArray(v) ? v : [];
  }
  function when(v) { return has(v) ? String(v).replace(/Z$/, "+00:00") : null; }

  function buildFile(call, analysis) {
    var a = analysis;
    var hung = has(call.hungup_type) ? String(call.hungup_type).toLowerCase().replace(/hungup/, "hangup") : null;
    var secs = Number(call.call_duration);
    return {
      call_details: {
        duration: has(call.call_duration) && isFinite(secs) ? String(Math.floor(secs)) : null,
        start_time: when(call.answered_at) || when(call.created_at),
        custom_args_values: isObj(call.source_variables) ? call.source_variables : {},
        end_time: when(call.ended_at),
        agent_type: has(call.direction) ? String(call.direction).toLowerCase() : null,
        participants: { user: orNull(call.callee_name), assistant: orNull(call.voiceagent_name) },
        overall_latency: typeof call.avg_call_latency_seconds === "number" ? call.avg_call_latency_seconds : null,
        first_tts_time: null,
        voicemail_detected: null,
        next_attempt_time: when(call.scheduled_at),
        call_transfer_details: null
      },
      general_analysis_status: has(a.summary),
      general_analysis: {
        call_disconnect_reason: hung,
        classification: null,
        timezone: orNull(call.call_timezone),
        key_points: list(a.key_points),
        action_items: list(a.action_items),
        summary: orNull(a.summary),
        sentiment: orNull(a.sentiment),
        sentiment_reason: orNull(a.sentiment_reason),
        callback_requested: bool(a.callback_requested),
        callback_requested_time: orNull(a.callback_requested_time),
        callback_requested_via_human_agent: bool(a.callback_requested_via_human_agent)
      },
      client_analysis_status: Object.keys(a).length > 0,
      client_analysis: a,
      call_feedback: { is_good: null, comment: null, feedback_array: [], submitted_at: null }
    };
  }

  // The copy of the call that matches the screen: right call, same fields; of
  // two copies (the page keeps a previous render) the one whose values match best.
  function pick(calls, rows) {
    var want = "";
    try { want = String(new URLSearchParams(location.search).get("call") || "").toLowerCase(); } catch (e) {}
    var names = rows.map(function (r) { return r.name; }).sort().join("\n");
    var best = null;
    calls.forEach(function (c) {
      if (!isObj(c) || typeof c.call_id !== "string" || !/^[\w-]{8,80}$/.test(c.call_id)) return;
      if (want && c.call_id.toLowerCase() !== want) return;
      var a = parseObj(c.analysis);
      if (!a || Object.keys(a).map(label).sort().join("\n") !== names) return;
      var by = {}, score = 0;
      Object.keys(a).forEach(function (k) { by[label(k)] = a[k]; });
      rows.forEach(function (r) { if (typeof by[r.name] === "string" && squash(by[r.name]) === r.value) score++; });
      if (!best || score > best.score) best = { call: c, analysis: a, score: score };
    });
    return best;
  }

  function askPage() {   // the page side answers during send()
    var got = null;
    if (!bridge || typeof bridge.onCallRecord !== "function") return null;
    bridge.onCallRecord(function (m) { got = m.payload; });
    try { bridge.send({ __ns: NS, type: "call-record-request" }); } catch (e) {}
    bridge.onCallRecord(null);
    return got && Array.isArray(got.calls) ? got.calls : null;
  }

  function save(text, name) {
    var href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    var el = document.createElement("a");
    el.href = href; el.download = name; el.style.display = "none";
    el.addEventListener("click", function (e) { e.stopPropagation(); });
    document.documentElement.appendChild(el);
    el.click();
    el.remove();
    setTimeout(function () { URL.revokeObjectURL(href); }, 60000);
  }

  function download(btn) {
    var at = openAnalysis();
    if (!at) { state(btn, "error", "Open the Client analysis tab, then try again."); return; }
    var calls = askPage();
    var hit = calls && pick(calls, shown(at.list));
    if (!hit) { state(btn, "error", "Couldn't read this call's analysis, so nothing was saved. Reload the page, then try again."); return; }
    var name = "call-analysis-" + hit.call.call_id + ".json";
    try { save(JSON.stringify(buildFile(hit.call, hit.analysis), null, 2), name); }
    catch (e) { state(btn, "error", "Couldn't save the file. Try again."); return; }
    state(btn, "done", "Downloaded: " + name);
  }

  // ---- the button ------------------------------------------------------------------
  var ICON = { idle: ["M12 4v11", "m7 11 5 5 5-5", "M5 20h14"], done: ["m5 13 4 4L19 7"], error: ["M12 6v7", "M12 17.5v.5"] };
  var WORD = { idle: "Download", done: "Downloaded", error: "Try again" };
  var IDLE_TITLE = "Download this call's client analysis (JSON)";
  function state(btn, s, title) {
    var svg = btn.querySelector("svg");
    svg.textContent = "";
    ICON[s].forEach(function (d) {
      var p = document.createElementNS("http://www.w3.org/2000/svg", "path");
      p.setAttribute("d", d); svg.appendChild(p);
    });
    btn.querySelector("span").textContent = WORD[s];
    btn.style.color = s === "error" ? "#b42318" : "var(--color-action-ink, #1f5aae)";
    btn.title = title || IDLE_TITLE;
    btn.setAttribute("aria-label", btn.title);
    btn.setAttribute("data-state", s);
    clearTimeout(btn._ppReset);
    if (s !== "idle") btn._ppReset = setTimeout(function () { state(btn, "idle"); }, s === "done" ? 3000 : 8000);
  }
  function makeButton() {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute(MARK, ME);
    btn.style.cssText = "display:inline-flex;align-items:center;gap:6px;flex:none;align-self:center;height:32px;margin-left:8px;padding:0 10px;" +
      "border:1px solid var(--color-hairline, #e5e9f0);border-radius:8px;background:#fff;font:inherit;font-size:12.5px;font-weight:700;" +
      "line-height:1;white-space:nowrap;cursor:pointer;";
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    [["width", "15"], ["height", "15"], ["viewBox", "0 0 24 24"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "2"],
      ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["aria-hidden", "true"]].forEach(function (p) { svg.setAttribute(p[0], p[1]); });
    btn.appendChild(svg);
    btn.appendChild(document.createElement("span"));
    btn.addEventListener("mouseenter", function () { btn.style.background = "var(--color-action-tint, #eaf2fe)"; });
    btn.addEventListener("mouseleave", function () { btn.style.background = "#fff"; });
    btn.addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); download(btn); });
    state(btn, "idle");
    return btn;
  }

  // One button, only while the Client analysis tab is open; a new call or a new
  // drawer starts with a fresh one.
  function sync() {
    var at = on() ? openAnalysis() : null, row = at && at.tabs.parentElement;
    var id = "";
    try { id = new URLSearchParams(location.search).get("call") || ""; } catch (e) {}
    var mine = null;
    [].forEach.call(document.querySelectorAll("[" + MARK + '="' + ME + '"]'), function (b) {
      if (row && b.parentElement === row && b._ppCall === id && !mine) mine = b;
      else { clearTimeout(b._ppReset); b.remove(); }
    });
    if (row && !mine) { var b = makeButton(); b._ppCall = id; row.appendChild(b); }
  }
  var queued = false;
  function later() {
    if (queued) return;
    queued = true;
    setTimeout(function () { queued = false; sync(); }, 120);
  }
  try {
    new MutationObserver(function () { if (on()) later(); })
      .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-selected"] });
  } catch (e) {}
  // another copy of PromptPort takes over after the outcome on the button is gone (3 / 8 s)
  try { window.PPSettings.holdWhile(function () { return document.querySelector("[" + MARK + '="' + ME + '"]:not([data-state="idle"])'); }); } catch (e) {}
  try { window.PPSettings.onChange(sync); window.PPSettings.ready.then(sync); } catch (e) {}
})();
