/*
 * template-keys.js  (ISOLATED world) — v6.1
 *
 * Voicebot POC admin, template editor (voicebot-poc-demo.qa.devrezolv.com, and the
 * same app at voicebot-poc-demo.devrezolv.com / voicebot-poc-demo.gorezolv.com;
 * /admin/templates/<id>/edit and /admin/templates/new): Export keys / Import keys / Remove all on the
 * "Output fields" table of the Post-call analysis card. (The prompt itself —
 * Export, Import, Find & replace — is PromptPort's launcher panel, content.js,
 * which treats this page as 2-field: see isPoc() there.)
 *
 * - Export: a ZIP with post-call-analysis-keys.json — the same file Ringg and the
 *   Rezolv voicebot panels export, so keys move between all three.
 * - Import (.zip from Export keys, or a .csv in the sample format): adds a row
 *   ("Add field") for each key the template doesn't have yet and sets its key
 *   and type. Keys already there are never changed. It NEVER presses "Save
 *   changes": the rows stay on the page until you save (Cancel drops them).
 * - Remove all: confirm (5 s), downloads the Export ZIP first as a backup, then
 *   presses every row's own Remove. Page-only, never saved.
 *
 * The page's types: Text, Number, Whole number, Yes / no, List of text (its
 * hidden <select> values string, number, integer, boolean, string_list).
 * The file's generic types: String, Number, Integer, Boolean, String[].
 */
(function () {
  "use strict";
  if (window.__ppTemplateKeys) return;
  window.__ppTemplateKeys = true;

  var AK_FILE = "post-call-analysis-keys.json";
  var AK_MARK = "promptport/post-call-analysis-keys";
  var AK_MAX = 300;
  var SRC = "rezolv-template";
  var busy = false;
  // This copy's id on what it adds: older builds use data-pp-tk-bar / -result and
  // remove every one of those, a newer copy has its own id in there.
  var ME = (window.PPSettings && window.PPSettings.me) || "1";
  var BAR = '[data-pp7-tk-bar="' + ME + '"]', RESULT = '[data-pp7-tk-result="' + ME + '"]';

  function norm(s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); }
  function sleep(ms) {
    // Background tabs stretch setTimeout to 1 s+ (and to 1 min after 5 min),
    // which made an import look paused until the tab came back to front.
    // In a hidden tab, short waits are timed by the background worker, which
    // Chrome does not throttle; a visible tab keeps the plain timer.
    ms = Math.max(0, +ms || 0);
    var hidden = false;
    try { hidden = document.visibilityState === "hidden"; } catch (e) {}
    if (!hidden || ms > 5000 || typeof window.PPHiddenSleep !== "function") return new Promise(function (r) { setTimeout(r, ms); });
    return window.PPHiddenSleep(ms);   // host.js, v6.1: timed by the background worker
  }
  async function waitFor(fn, ms, step) {
    var t = Date.now();
    while (Date.now() - t < ms) { try { var v = fn(); if (v) return v; } catch (e) {} await sleep(step || 25); }
    try { return fn(); } catch (e) { return null; }
  }
  // A template's editor: an existing one (/admin/templates/<id>/edit) or a new,
  // blank one (/admin/templates/new). The script loads on every page of the
  // site (the app moves between pages without reloading) and acts only here.
  function onEditPage() { return /^\/admin\/templates\/(?:new|[^\/]+\/edit)\/?$/.test(location.pathname); }

  // ---- the page -------------------------------------------------------------
  // The "Output fields" label inside the Post-call analysis card, and its table.
  function outputFields() {
    if (!onEditPage()) return null;
    var label = [].slice.call(document.querySelectorAll("section *")).filter(function (n) {
      return n.children.length === 0 && norm(n.textContent) === "Output fields";
    })[0];
    if (!label) return null;
    var card = label.closest("section");
    if (!card || !/Post-call analysis/.test(card.textContent || "")) return null;
    var after = function (a, b) { return !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING); };
    // "Add field" after the label is the anchor: with no fields the page drops
    // the table altogether (seen after Remove all), but Add field stays.
    var add = [].slice.call(card.querySelectorAll("button")).filter(function (b) {
      return norm(b.textContent) === "Add field" && after(label, b);
    })[0] || null;
    if (!add) return null;
    // the table between the label and Add field, when there are fields
    var table = [].slice.call(card.querySelectorAll("table")).filter(function (t) {
      return after(label, t) && after(t, add);
    })[0] || null;
    return { card: card, label: label, table: table, add: add };
  }
  function rows(of) {
    if (!of || !of.table) return [];
    return [].slice.call(of.table.querySelectorAll("tr")).map(function (tr) {
      var key = tr.querySelector('input[aria-label^="Key of field"]');
      if (!key) return null;
      return {
        tr: tr, key: key,
        select: tr.querySelector("select"),
        trigger: tr.querySelector('button[role="combobox"]'),
        remove: tr.querySelector('button[aria-label^="Remove field"]')
      };
    }).filter(Boolean);
  }

  // ---- types ---------------------------------------------------------------
  var PAGE_TO_FILE = { string: "String", number: "Number", integer: "Integer", boolean: "Boolean", string_list: "String[]" };
  var PAGE_LABEL = { string: "Text", number: "Number", integer: "Whole number", boolean: "Yes / no", string_list: "List of text" };
  var LABEL_TO_PAGE = { "text": "string", "number": "number", "whole number": "integer", "yes / no": "boolean", "list of text": "string_list" };
  // A file type (any dashboard's, or a CSV cell) → this page's value.
  function typeForPage(t) {
    var n = norm(t).toLowerCase().replace(/\s+/g, "");
    var m = {
      string: "string", text: "string",
      number: "number", float: "number", decimal: "number",
      integer: "integer", int: "integer", wholenumber: "integer",
      boolean: "boolean", bool: "boolean", "yes/no": "boolean",
      "string[]": "string_list", array: "string_list", list: "string_list", listoftext: "string_list", string_list: "string_list"
    };
    if (m[n]) return { value: m[n] };
    if (/\[\]$/.test(n)) return { value: "string_list", note: "'" + t + "' → List of text" };
    if (n === "date" || n === "datetime") return { value: "string", note: "'" + t + "' → Text (no date type here)" };
    return { value: "string", note: "'" + t + "' → Text (no matching type here)" };
  }
  function rowType(r) {
    var v = r.select ? r.select.value : "";
    if (!v && r.trigger) v = LABEL_TO_PAGE[norm(r.trigger.textContent).toLowerCase()] || "";
    return v || "string";
  }
  function readKeys(of) {
    return rows(of).map(function (r) {
      return { name: norm(r.key.value), type: PAGE_TO_FILE[rowType(r)] || "String", required: true };
    }).filter(function (k) { return k.name; });
  }

  // ---- file ------------------------------------------------------------------
  function templateName() {
    var lab = [].slice.call(document.querySelectorAll("label")).filter(function (l) { return norm(l.textContent) === "Name"; })[0];
    var inp = lab && (lab.htmlFor ? document.getElementById(lab.htmlFor) : null);
    if (!inp && lab) inp = lab.parentElement && lab.parentElement.querySelector("input");
    return inp ? norm(inp.value) : "";
  }
  function fileBase(name) {
    var s = String(name || "")
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      .replace(/\p{Cf}/gu, "")
      .replace(/[\/\\:*?"<>|]/g, " ")
      .replace(/\.{2,}/g, ".")
      .replace(/\s+/g, " ")
      .replace(/^[. ]+|[. ]+$/g, "");
    var cps = Array.from(s);
    if (cps.length > 120) s = cps.slice(0, 120).join("").replace(/[. ]+$/, "");
    return s || "template";
  }
  function buildFile(keys) {
    return JSON.stringify({
      format: AK_MARK, version: 1,
      exportedAt: new Date().toISOString(),
      source: { dashboard: SRC, bot: templateName() },
      keys: keys.map(function (k) { return { name: k.name, type: k.type || "String", required: k.required !== false }; })
    }, null, 2) + "\n";
  }
  function saveZip(files, filename) {
    var href;
    try { href = window.PPZip.toDataUrl(files); }
    catch (e) { href = URL.createObjectURL(window.PPZip.make(files)); }
    var a = document.createElement("a");
    a.href = href; a.download = filename; a.click(); a = null;
    if (/^blob:/.test(href)) { var h = href; setTimeout(function () { try { URL.revokeObjectURL(h); } catch (e) {} }, 10000); }
  }
  // Same checks as the other dashboards (content.js akParse).
  function parse(text) {
    var j;
    try { j = JSON.parse(String(text || "").replace(/^﻿/, "")); } catch (e) { return { error: "This post-call analysis keys file is damaged. Export it again." }; }
    if (!j || j.format !== AK_MARK) return { error: "That isn't a post-call analysis keys file (use Export keys, or a CSV in the sample format)." };
    if (!Array.isArray(j.keys)) return { error: "This post-call analysis keys file is damaged. Export it again." };
    if (j.keys.length > AK_MAX) return { error: "The file lists " + j.keys.length + " keys, more than " + AK_MAX + ". It was not imported." };
    var keys = [], seen = Object.create(null), bad = 0, long = 0, dups = [], defs = 0;
    j.keys.forEach(function (k) {
      var name = k && typeof k.name === "string" ? k.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/(?![‌‍])\p{Cf}/gu, "").replace(/\s+/g, " ").trim() : "";
      if (!name) { bad++; return; }
      if (name.length > 100) { long++; return; }
      var low = name.toLowerCase();
      if (seen[low]) { dups.push(name); return; }
      seen[low] = 1;
      if (k.default != null && String(k.default) !== "") defs++;
      keys.push({ name: name, type: typeof k.type === "string" && k.type.trim() ? k.type.trim().slice(0, 40) : "String" });
    });
    return { keys: keys, bad: bad, long: long, dups: dups, defs: defs };
  }
  function csvRows(text, sep) {
    var out = [], row = [], cell = "", q = false, i = 0, c;
    for (; i < text.length; i++) {
      c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += c;
      } else if (c === '"' && cell.trim() === "") { q = true; cell = ""; }
      else if (c === sep) { row.push(cell); cell = ""; }
      else if (c === "\r") { }
      else if (c === "\n") { row.push(cell); out.push(row); row = []; cell = ""; }
      else cell += c;
    }
    if (cell !== "" || row.length) { row.push(cell); out.push(row); }
    out.unclosed = q;
    return out;
  }
  function parseCsv(text) {
    text = String(text == null ? "" : text).replace(/^﻿/, "");
    var first = (text.split(/\r?\n/)[0] || "");
    var sep = (first.split(";").length > first.split(",").length) ? ";" : ",";
    var raw = csvRows(text, sep);
    if (raw.unclosed) return { error: "The CSV has a quote (\") that never closes. Fix it in the sheet and save it as CSV again." };
    var rs = raw.filter(function (r) { return r.some(function (x) { return String(x).trim() !== ""; }); });
    if (!rs.length) return { error: "The CSV is empty." };
    var head = rs[0].map(function (h) { return norm(h).toLowerCase().replace(/^﻿/, ""); });
    var col = function (names) { for (var i = 0; i < head.length; i++) if (names.indexOf(head[i]) !== -1) return i; return -1; };
    var iName = col(["name", "key", "key name"]), iType = col(["type", "key type"]), iDef = col(["default", "default value"]);
    if (iName === -1 || iType === -1) return { error: "That CSV isn't a post-call analysis keys file: its first row must name the columns, with at least name and type." };
    var keys = rs.slice(1).map(function (r) {
      var cell = function (i) { return i === -1 || i >= r.length ? "" : String(r[i]).trim(); };
      return { name: cell(iName), type: cell(iType) || "String", default: cell(iDef) };
    });
    if (!keys.length) return { error: "The CSV has a header row but no keys under it." };
    return parse(JSON.stringify({ format: AK_MARK, version: 1, keys: keys }));
  }
  function decodeText(u8) {
    var txt = window.PPUnzip && window.PPUnzip.decodeText ? window.PPUnzip.decodeText(u8) : new TextDecoder("utf-8").decode(u8);
    if (String(txt).indexOf("�") === -1) return txt;
    try { new TextDecoder("utf-8", { fatal: true }).decode(u8); return txt; } catch (e) {}
    if (u8.indexOf(0) !== -1) return txt;
    try { return new TextDecoder("windows-1252").decode(u8); } catch (e) { return txt; }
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
  async function readFile(file) {
    var name = String(file.name || "").toLowerCase();
    if (/\.csv$/.test(name)) return parseCsv(decodeText(new Uint8Array(await file.arrayBuffer())));
    if (/\.(json|md|markdown|txt)$/.test(name)) {   // the keys file on its own (v6.1)
      var txt = decodeText(new Uint8Array(await file.arrayBuffer()));
      var js = /^PK[\u0003\u0005]/.test(txt) ? "" : keysJsonIn(txt);
      if (!js) return { error: "That file has no post-call analysis keys. Use the .json or .zip from Export keys, or a .csv in the sample format." };
      return parse(js);
    }
    if (!/\.zip$/.test(name)) return { error: "Pick the .zip or .json from Export keys, or a .csv in the sample format." };
    var entries;
    try { entries = await window.PPUnzip.read(await file.arrayBuffer()); } catch (e) { return { error: "That ZIP can't be read." }; }
    var hits = [].slice.call(entries).filter(function (f) {
      var n = String(f.name);
      return /(^|[\/\\])post-call-analysis-keys\.json$/i.test(n) && !/(^|[\/\\])__MACOSX[\/\\]/i.test(n);
    });
    if (!hits.length) return { error: "That ZIP has no post-call analysis keys file (export one with Export keys)." };
    if (hits.length > 1) return { error: "This ZIP holds more than one post-call analysis keys file. Export it again." };
    return parse(hits[0].text);
  }

  // ---- writing -----------------------------------------------------------------
  function setInput(inp, v) {
    var set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(inp, v);
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function press(el) {
    var o = { bubbles: true, cancelable: true, button: 0, pointerType: "mouse", isPrimary: true };
    try { el.dispatchEvent(new PointerEvent("pointerdown", o)); } catch (e) {}
    el.dispatchEvent(new MouseEvent("mousedown", o));
    try { el.dispatchEvent(new PointerEvent("pointerup", o)); } catch (e) {}
    el.dispatchEvent(new MouseEvent("mouseup", o));
    el.dispatchEvent(new MouseEvent("click", o));
  }
  // The type picker: its hidden <select> first (the page listens to it), then
  // the visible list as a fallback. Checked afterwards by the shown label.
  async function setType(r, want, away) {
    var label = PAGE_LABEL[want];
    var shown = function () { return r.trigger && norm(r.trigger.textContent) === label; };
    if (rowType(r) === want && shown()) return true;
    if (r.select) {
      var set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      set.call(r.select, want);
      r.select.dispatchEvent(new Event("change", { bubbles: true }));
      if (await waitFor(shown, 600)) return true;
    }
    if (r.trigger && !away()) {
      press(r.trigger);
      var opt = await waitFor(function () {
        return [].slice.call(document.querySelectorAll('[role="option"]')).filter(function (o) { return norm(o.textContent) === label; })[0];
      }, 1500);
      if (opt && !away()) { press(opt); if (await waitFor(shown, 1000)) return true; }
      if (!away()) { try { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } catch (e) {} }
    }
    return shown();
  }

  // at: the template's address when Import keys was pressed; nothing is written on another one.
  // A move is remembered, also when the person comes back: the page is looked at all the time.
  async function runImport(parsed, at) {
    var left = false, away = function () { return left || (left = location.pathname !== at); };
    var eye = setInterval(away, 40);
    try { return await addKeys(parsed, away); } finally { clearInterval(eye); }
  }
  async function addKeys(parsed, away) {
    var out = { added: [], skipped: [], failed: [], notes: [], blocked: "" }, done = [];
    if (away()) { out.moved = true; return out; }
    var of = outputFields();
    if (!of || !of.add) { out.blocked = "the Output fields table isn't on the page"; return out; }
    var have = Object.create(null);
    readKeys(of).forEach(function (k) { have[k.name.toLowerCase()] = k; });
    if (parsed.bad) out.notes.push(parsed.bad + " key" + (parsed.bad === 1 ? "" : "s") + " without a name skipped");
    if (parsed.long) out.notes.push(parsed.long + " key name" + (parsed.long === 1 ? "" : "s") + " over 100 characters skipped");
    if (parsed.dups.length) out.notes.push("listed twice, added once: " + parsed.dups.join(", "));
    if (parsed.defs) out.notes.push("default values aren't on this page, so they were left out");
    // Keys of one type go in one after another (first type in the file first,
    // file order kept inside each type), so the Type list changes once per type.
    var order = [], by = Object.create(null);
    parsed.keys.forEach(function (k) { var t = typeForPage(k.type).value; if (!by[t]) { by[t] = []; order.push(t); } by[t].push(k); });
    var list = order.reduce(function (a, t) { return a.concat(by[t]); }, []);
    for (var i = 0; i < list.length; i++) {
      var k = list[i];
      if (away()) { out.moved = true; break; }
      var ex = have[k.name.toLowerCase()];
      var t = typeForPage(k.type);
      if (ex) {
        var differs = (PAGE_TO_FILE[t.value] || "String") !== ex.type;
        out.skipped.push(k.name + (differs ? " (already here as " + PAGE_LABEL[typeForPage(ex.type).value] + "; the file has " + PAGE_LABEL[t.value] + ", left as it is)" : ""));
        continue;
      }
      of = outputFields();
      if (!of || !of.add) { out.failed.push(k.name + ": the table went away"); continue; }
      var before = rows(of).length;
      press(of.add);
      var r = await waitFor(function () { var f = outputFields(), rs = f && rows(f); return rs && rs.length > before ? rs[rs.length - 1] : null; }, 2000);
      if (away()) { out.moved = true; break; }
      if (!r) { out.failed.push(k.name + ": Add field didn't add a row"); continue; }
      setInput(r.key, k.name);
      await sleep(30);
      await waitFor(function () { return norm(r.key.value) === k.name; }, 50, 20);
      if (away()) { out.moved = true; break; }
      var typed = await setType(r, t.value, away);
      if (away()) { out.moved = true; break; }
      if (norm(r.key.value) !== k.name) {
        out.failed.push(k.name + ": the key didn't take; that empty row is left on the page");
        continue;
      }
      if (!typed) {
        out.failed.push(k.name + ": added, but its type couldn't be set to " + PAGE_LABEL[t.value] + " (it shows " + norm(r.trigger ? r.trigger.textContent : "") + "); set it by hand");
        continue;
      }
      have[k.name.toLowerCase()] = { name: k.name, type: PAGE_TO_FILE[t.value] };
      done.push(k.name);
      out.added.push(k.name + ": " + PAGE_LABEL[t.value] + (r.key.getAttribute("aria-invalid") === "true" ? " (the page marks this key as invalid, check it)" : ""));
      if (t.note) out.notes.push(k.name + ": " + t.note);
    }
    if (away()) { out.moved = true; return out; }
    // only what is still on the page counts as added (the page may have loaded its fields again)
    of = outputFields();
    var now = Object.create(null);
    if (of) readKeys(of).forEach(function (x) { now[x.name] = true; });
    out.added = out.added.filter(function (x, n) {
      if (now[done[n]]) return true;
      out.failed.push(done[n] + ": not on the page any more, import it again");
      return false;
    });
    return out;
  }

  // ---- results (a small box under the buttons; dismissable) -----------------
  function showResult(of, title, lines, sub) {
    // the page may have redrawn the card meanwhile (e.g. its last field removed):
    // look it up again and put the buttons back before the note goes under them
    try { ensure(); } catch (e) {}
    of = outputFields() || of;
    if (!of || !of.card.isConnected) return;
    var old = of.card.querySelector(RESULT);
    if (old) old.remove();
    var box = document.createElement("div");
    box.setAttribute("data-pp7-tk-result", ME);
    box.setAttribute("role", "status");
    box.style.cssText = "margin-top:12px;padding:12px 14px;border:1px solid currentColor;border-radius:10px;font-size:13px;line-height:1.5;opacity:.9";
    var h = document.createElement("div"); h.style.fontWeight = "600"; h.textContent = title; box.appendChild(h);
    if (sub) { var s = document.createElement("div"); s.textContent = sub; box.appendChild(s); }
    if (lines.length) {
      var ul = document.createElement("ul"); ul.style.cssText = "margin:6px 0 0 18px;padding:0;list-style:disc";
      lines.forEach(function (l) { var li = document.createElement("li"); li.textContent = l; ul.appendChild(li); });
      box.appendChild(ul);
    }
    var x = document.createElement("button"); x.type = "button"; x.textContent = "Close";
    x.style.cssText = "margin-top:8px;text-decoration:underline;background:none;border:0;padding:0;cursor:pointer;font:inherit";
    x.addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); box.remove(); });
    box.appendChild(x);
    var bar = of.card.querySelector(BAR);
    (bar && bar.parentNode ? bar.parentNode.insertBefore(box, bar.nextSibling) : of.card.appendChild(box));
    try { h.tabIndex = -1; h.focus(); } catch (e) {}
  }

  // ---- buttons --------------------------------------------------------------
  var ICON = {
    down: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
    up: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
    bin: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>'
  };
  // Icon look copied from the page's own Add field icon (size, line weight, ends).
  function iconLook(like) {
    var L = { px: "16", sw: "2", cap: "round", join: "round", cls: "" };
    try {
      var ref = like && like.querySelector("svg");
      if (!ref) return L;
      var w = ref.getAttribute("width"); if (w && /^\d+(\.\d+)?(px)?$/.test(w) && parseFloat(w) >= 10 && parseFloat(w) <= 32) L.px = String(parseFloat(w));
      var pick = function (a) { var v = ref.getAttribute(a); if (v) return v; var k = ref.querySelector("[" + a + "]"); return k ? k.getAttribute(a) : ""; };
      var sw = pick("stroke-width"); if (/^\d+(\.\d+)?$/.test(sw) && +sw >= 0.5 && +sw <= 3) L.sw = sw;
      var cap = pick("stroke-linecap"); if (/^(round|square|butt)$/.test(cap)) L.cap = cap;
      var join = pick("stroke-linejoin"); if (/^(round|miter|bevel)$/.test(join)) L.join = join;
      L.cls = /(^|\s)lucide(\s|$)/.test(ref.getAttribute("class") || "") ? "lucide" : "";
      var c = ref.getAttribute("class") || ""; var size = c.match(/(?:^|\s)(size-\S+)/); if (size) L.cls += " " + size[1];
    } catch (e) {}
    return L;
  }
  function makeBtn(text, like, onClick, icon) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = like ? like.className : "";
    if (icon) {
      var L = iconLook(like), s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      s.setAttribute("width", L.px); s.setAttribute("height", L.px); s.setAttribute("viewBox", "0 0 24 24");
      if (L.cls.trim()) s.setAttribute("class", L.cls.trim());
      s.setAttribute("fill", "none"); s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", L.sw);
      s.setAttribute("stroke-linecap", L.cap); s.setAttribute("stroke-linejoin", L.join); s.setAttribute("aria-hidden", "true");
      s.innerHTML = ICON[icon];
      b.appendChild(s);
    }
    b.appendChild(document.createTextNode(text));
    b.setAttribute("data-pp-tk", "1");
    b.addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); onClick(); });
    return b;
  }
  function dangerColor() {
    var p = document.createElement("span"), c = "";
    p.className = "text-destructive"; p.style.position = "absolute"; p.style.visibility = "hidden"; p.textContent = "x";
    try { document.body.appendChild(p); c = getComputedStyle(p).color; } catch (e) {}
    try { p.remove(); } catch (e) {}
    return c && c !== getComputedStyle(document.body).color ? c : "rgb(220, 38, 38)";
  }

  function doExport() {
    var of = outputFields(); if (!of) return;
    var keys = readKeys(of);
    if (!keys.length) { showResult(of, "Nothing to export", [], "There are no output fields with a key yet."); return; }
    var name = fileBase(templateName() || "template") + " - post-call analysis keys.zip";
    saveZip([{ name: AK_FILE, content: buildFile(keys) }], name);
    showResult(of, keys.length + " output field" + (keys.length === 1 ? "" : "s") + " exported", [], name);
  }
  function pickFile() {
    var inp = document.createElement("input");
    inp.type = "file"; inp.accept = ".zip,.json,.md,.csv,.txt,application/zip,application/json,text/markdown,text/csv,text/plain";
    inp.style.display = "none";
    var at = location.pathname;
    inp.addEventListener("change", function () {
      var f = inp.files && inp.files[0];
      try { inp.remove(); } catch (e) {}
      if (f) doImport(f, at);
    });
    document.body.appendChild(inp);
    inp.click();
  }
  var MOVED = "Another template was opened. Nothing was written there. Go back to the first template, check its fields, then try again.";
  async function doImport(file, at) {
    if (busy) return;
    busy = true;
    var of = outputFields(), parsed, out;
    try {
      parsed = await readFile(file);
      if (parsed.error) { showResult(of, "Nothing was imported", [], parsed.error); return; }
      if (!parsed.keys.length) { showResult(of, "Nothing was imported", [], "The file has no keys."); return; }
      out = await runImport(parsed, at);
    } catch (e) {
      showResult(outputFields(), "Import stopped", [], "Something went wrong. Rows added so far stay on the page (not saved).");
      return;
    } finally { busy = false; }
    of = outputFields();
    if (out.moved) { showResult(of, "Import stopped", [], MOVED); return; }
    if (out.blocked) { showResult(of, "Nothing was imported", [], "Stopped: " + out.blocked + "."); return; }
    var lines = [];
    out.added.forEach(function (x) { lines.push("✓ " + x); });
    out.failed.forEach(function (x) { lines.push("✕ " + x); });
    out.skipped.forEach(function (x) { lines.push("Already here: " + x); });
    out.notes.forEach(function (x) { lines.push("Note: " + x); });
    showResult(of,
      out.added.length ? out.added.length + " output field" + (out.added.length === 1 ? "" : "s") + " added, not saved yet" : "No output fields were added",
      lines,
      out.added.length ? "Check them, then press Save changes to keep them (Cancel drops them)." : "");
  }

  function makeRemove(like) {
    var red = dangerColor(), wrap = document.createElement("span"), timer = null;
    wrap.style.display = "contents";
    wrap.setAttribute("data-pp-tk-rm", "1");
    function hadFocus() { var a = document.activeElement; return !!(a && wrap.contains(a)); }
    function idle() {
      var refocus = hadFocus();
      clearTimeout(timer);
      wrap.textContent = "";
      var b = makeBtn("Remove all", like, ask, "bin");
      b.style.color = red; b.style.marginLeft = "auto";
      wrap.appendChild(b);
      if (refocus) { try { b.focus(); } catch (e) {} }
    }
    function ask() {
      if (busy) return;
      var of = outputFields(); if (!of) return;
      var n = rows(of).length;
      if (!n) { showResult(of, "Nothing to remove", [], "There are no output fields."); return; }
      wrap.textContent = "";
      var at = location.pathname;
      var yes = makeBtn("Yes, remove " + n + " field" + (n === 1 ? "" : "s"), like, function () {
        clearTimeout(timer); yes.disabled = true; no.disabled = true;
        removeAll(at).then(idle, idle);
      }, "bin");
      yes.style.background = red; yes.style.borderColor = red; yes.style.color = "#fff"; yes.style.marginLeft = "auto";
      var no = makeBtn("Cancel", like, idle);
      [yes, no].forEach(function (bt) { bt.addEventListener("keydown", function (e) { if (e.key === "Escape" && !yes.disabled) { e.preventDefault(); e.stopPropagation(); idle(); } }); });
      wrap.appendChild(yes); wrap.appendChild(no);
      try { yes.focus(); } catch (e) {}
      timer = setTimeout(idle, 5000);
    }
    idle();
    return wrap;
  }
  async function removeAll(at) {   // at: the template's address when Remove all was pressed
    if (busy) return;
    var away = function () { return location.pathname !== at; };
    if (away()) { showResult(outputFields(), "Remove all stopped", [], MOVED); return; }
    busy = true;
    var of = outputFields(), removed = 0, before = 0, backup = "";
    try {
      if (!of) return;
      var keys = readKeys(of);
      before = rows(of).length;
      if (keys.length) {
        backup = fileBase(templateName() || "template") + " - post-call analysis keys (backup before remove all).zip";
        try { saveZip([{ name: AK_FILE, content: buildFile(keys) }], backup); }
        catch (e) { showResult(of, "Nothing was removed", [], "The backup ZIP couldn't be made, so nothing was removed."); return; }
        await sleep(600);
      }
      // the last row first, so the others keep their place; one pass per row at most
      for (var pass = 0; pass < before + 3; pass++) {
        if (away()) break;
        of = outputFields(); if (!of) break;
        var rs = rows(of); if (!rs.length) break;
        var last = rs[rs.length - 1];
        if (!last.remove) break;
        press(last.remove);
        await waitFor(function () { var f = outputFields(); return away() || (f && rows(f).length < rs.length); }, 1500);
      }
      if (away()) { showResult(outputFields(), "Remove all stopped", [], MOVED); return; }
      of = outputFields();
      removed = before - (of ? rows(of).length : before);
    } finally { busy = false; }
    var left = before - removed;
    showResult(of, removed ? removed + " output field" + (removed === 1 ? "" : "s") + " removed on the page, not saved" : "No output fields were removed",
      backup ? ["Backup downloaded first: " + backup] : [],
      (left ? left + " couldn't be removed. " : "") + "Press Save changes to keep this, or Cancel / reload the page to bring them back.");
  }

  // Toolbar switch "Post Call Analysis" (settings.js): off = no buttons here.
  function keysOn() { try { return !!(window.PPSettings && window.PPSettings.has("keys")); } catch (e) { return false; } }
  function ensure() {
    if (!keysOn()) {
      if (!busy) [].forEach.call(document.querySelectorAll(BAR), function (n) { n.remove(); });
      return;
    }
    var of = outputFields();
    if (!of || !of.add) return;
    if (of.card.querySelector(BAR)) return;
    var like = of.add;
    // Add field shares its block with the table's scroll box, so that block is
    // never restyled: our buttons sit in their own inline row right beside Add
    // field, filling the rest of the line (Remove all at its far right).
    var span = document.createElement("span");
    span.setAttribute("data-pp7-tk-bar", ME);
    var addW = Math.round(like.getBoundingClientRect().width) || 110;
    span.style.cssText = "display:inline-flex;align-items:center;gap:8px;vertical-align:top;margin:0 0 0 8px;width:calc(100% - " + (addW + 12) + "px)";
    span.appendChild(makeBtn("Export keys", like, doExport, "down"));
    span.appendChild(makeBtn("Import keys", like, pickFile, "up"));
    span.appendChild(makeRemove(like));
    like.insertAdjacentElement("afterend", span);
  }

  setInterval(function () { try { ensure(); } catch (e) {} }, 800);
  // Switched off (not mid-task): an old result note leaves with the buttons.
  // A note from a task that finished after the switch went off stays.
  var wasOn = null;
  try {
    // another copy of PromptPort takes over only when nothing runs and no note is left to read
    window.PPSettings.holdWhile(function () { return busy || document.querySelector(RESULT); });
    window.PPSettings.ready.then(function () { wasOn = keysOn(); });
    window.PPSettings.onChange(function () {
      var on = keysOn();
      if (wasOn && !on && !busy) [].forEach.call(document.querySelectorAll(RESULT), function (n) { n.remove(); });
      wasOn = on;
    });
  } catch (e) {}
})();
