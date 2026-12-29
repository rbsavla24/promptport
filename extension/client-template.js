/*
 * client-template.js (ISOLATED world), v7.4
 *
 * Rezolv Client panel (panels.gorezolv.com/client/, and QA at
 * client-panel.qa.devrezolv.com): one or more Magic Port ZIPs become templates in
 * "Create Voicebot Template". For each one the window is opened, filled and saved:
 *   Template Name       the bot's name
 *   Client Template ID  the bot's ID
 *   Language            the bot's primary language
 *   Category / Type     always Event Based / Service Implicit
 *   Tags                from the bot's name, in capitals (BUCKET X, POSTDUE, ...)
 *   Context             the bot's variables, pasted as {{name}}{{name}}
 *                       (callee_name goes in as customer_name, once; a client's own
 *                       one as custom_attributes.<name>, see contextFor)
 *   V2 switch           always off. Additional Data is never touched.
 * Save is pressed once per template (a
 * saved template goes to the panel's manual review), again only for a taken name, and only when every field was
 * read back right. Otherwise the window stays open for the person, who presses Save
 * or Cancel, and the next one follows: a field that couldn't be filled, a tag that
 * is not in the panel and couldn't be created with "+ Add", a QA bot on the
 * production panel, or a window still open after Save.
 * A template name that is taken gets 1_ in front (then 2_, 3_, ...) and is saved again.
 * After each Save the page is refreshed once, and the next template follows on the
 * fresh page. What is left waits in this tab's sessionStorage (JOB: only the values
 * for the window, nothing else of the ZIP) and is taken out as soon as it is read.
 * A template whose Save was pressed is never created again.
 * The list to confirm and the report are content.js's (window.PPClientUi). The
 * files are read on this computer; only the page itself sends what it saves.
 */
(function () {
  "use strict";
  if (window.__ppClientTemplate) return;
  window.__ppClientTemplate = true;

  var ME = (window.PPSettings && window.PPSettings.me) || "1";
  var MARK = "data-pp7-ct", MINE = "[" + MARK + '="' + ME + '"]';
  var TITLE = "Create Voicebot Template", busy = false, stopped = false;

  // Plain text: no space at the ends, one between words, and none of the characters
  // nobody sees (zero-width, direction marks, soft hyphen, control). A joiner stays
  // only inside a word in another script, where it is part of the spelling.
  function norm(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ")
      .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufff9-\ufffc]/g, "")
      .replace(/(^|[\u0000-\u007f])[\u200c\u200d]+/g, "$1").replace(/[\u200c\u200d]+(?=[\u0000-\u007f]|$)/g, "")
      .replace(/ +/g, " ").trim();
  }
  function key(s) { return norm(s).toLowerCase().replace(/[^a-z0-9]/g, ""); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  async function waitFor(fn, ms) {
    var t = Date.now();
    for (;;) { var v = fn(); if (v) return v; if (Date.now() - t > ms) return null; await sleep(40); }
  }
  function on() { try { return !!(window.PPSettings && window.PPSettings.has("template")); } catch (e) { return false; } }
  function inClientApp() {
    return /^client-panel\.qa\.devrezolv\.com$/i.test(location.hostname) || /^\/client(?:\/|$)/i.test(location.pathname);
  }

  // ---- what goes in -----------------------------------------------------------
  var LANGS = { hi: "Hindi", en: "English", gu: "Gujarati", mr: "Marathi", ta: "Tamil", te: "Telugu", kn: "Kannada",
    ml: "Malayalam", pa: "Punjabi", bn: "Bengali", ur: "Urdu", or: "Oriya", od: "Oriya", as: "Assamese" };
  function language(v) {
    v = norm(v);
    var code = /^([a-z]{2})(?:[-_][a-z]{2,4})?$/i.exec(v);
    if (code) return LANGS[code[1].toLowerCase()] || "";
    v = v.replace(/\s*\(.*$/, "");
    return /^odia$/i.test(v) ? "Oriya" : v;
  }
  function tagFor(name) {
    var n = norm(name).replace(/_/g, " "), m, best = null;
    [[/\bbucket\s*-?\s*(x|\d+)\b/i, function (x) { return "BUCKET " + x[1].toUpperCase(); }],
     [/\bpre\s*-?\s*due\b/i, function () { return "PREDUE"; }],
     [/\bpost\s*-?\s*due\b/i, function () { return "POSTDUE"; }],
     [/\bwelcome\s*-?\s*call(?:ing)?\b/i, function () { return "WELCOME_CALL"; }],
     [/\bsales?\s*-?\s*call(?:ing)?\b/i, function () { return "SALES_CALL"; }],
     [/\b(npa|pdm|pdd)\b/i, function (x) { return x[1].toUpperCase(); }]
    ].forEach(function (r) { m = r[0].exec(n); if (m && (!best || m.index < best.at)) best = { at: m.index, tag: r[1](m) }; });
    if (best) return best.tag;
    // "Client - Use case - Language": the part in the middle
    var p = n.split(/\s+[-–—|]\s+/);
    return p.length >= 3 ? norm(p[1]).toUpperCase() : "";
  }
  function planFrom(cfg) {
    var s = (cfg && cfg.source) || {}, d = (cfg && cfg.data) || {}, seen = {}, vars = [];
    (Array.isArray(d.variables) ? d.variables : []).forEach(function (v) {
      var n = norm(v && typeof v === "object" ? v.name : v).replace(/^\{\{\s*|\s*\}\}$/g, "");
      if (n.toLowerCase() === "mobile_number") return;   // sent on every call by the backend
      if (n === "callee_name") n = "customer_name";   // the panel's name for it
      if (n && !seen[n]) { seen[n] = 1; vars.push(n); }
    });
    var h = String(s.host || "").toLowerCase();   // Ringg's files (and old Rezolv ones) have only the page's address
    if (!h) try { h = new URL(s.url).hostname.toLowerCase(); } catch (e) {}
    return {
      name: norm(s.botName), id: norm(s.botId), lang: language(d.languageVoice && d.languageVoice.primaryLanguage),
      tag: tagFor(s.botName), vars: vars, context: vars.map(function (n) { return "{{" + n + "}}"; }).join(""),
      from: s.platform === "dash5" ? "Ringg" : s.platform === "dash2" ? "Rezolv" : "",
      env: /\.qa\./.test(h) ? "QA" : /gorezolv\.com$/.test(h) ? "production" : ""
    };
  }
  async function readZip(file) {
    if (!/\.zip$/i.test(file.name)) throw new Error("Choose the Magic Port ZIP file.");
    var list = await window.PPUnzip.read(await file.arrayBuffer()), cfg = null;
    var f = list.filter(function (e) { return /(^|\/)magicport\.json$/i.test(e.name); })[0];
    if (!f) throw new Error("This is not a Magic Port ZIP. Export the bot with Magic Port first.");
    try { cfg = JSON.parse(f.text); } catch (e) {}
    if (!cfg || !cfg.magicport || !cfg.source || !cfg.data) throw new Error("The Magic Port file in this ZIP is damaged. Export the bot again.");
    if (Number(cfg.magicport.format) > 1) throw new Error("This ZIP was made by a newer PromptPort. Update PromptPort first.");
    return planFrom(cfg);
  }

  // ---- the window ---------------------------------------------------------------
  function findWindow() {
    var h = [].filter.call(document.querySelectorAll("h1,h2,h3"), function (n) { return norm(n.textContent) === TITLE; })[0];
    var up = h && h.parentElement;
    while (up && up !== document.body) {
      var form = up.querySelector("form");
      if (form && form.querySelector("input[name=title]") && form.querySelector("input[name=template_id]")) return { form: form };
      up = up.parentElement;
    }
    return null;
  }
  function setText(el, v) {
    if (!el) return false;
    var proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  function contextBox(form) { return form.querySelector("textarea#textarea-body") || form.querySelector('textarea[placeholder="Context Here"]'); }
  function dropBox(form, label) {
    var l = [].filter.call(form.querySelectorAll("label"), function (n) { return norm(n.textContent) === label; })[0];
    return l ? l.closest("[role=button]") : null;
  }
  function openMenu() { var m = document.querySelectorAll("[role=menu]"); return m[m.length - 1] || null; }
  function items(m) { return [].slice.call(m.querySelectorAll("[role=menuitem]")); }
  async function closeMenu(box) {
    if (!openMenu()) return true;
    box.click();
    return !!(await waitFor(function () { return !openMenu(); }, 1500));
  }
  async function open(box) {
    if (openMenu()) { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await waitFor(function () { return !openMenu(); }, 500); }
    if (openMenu()) return null;
    box.click();
    return waitFor(openMenu, 3000);
  }
  function shown(box) { var i = box.querySelector("input"); return norm(i && i.value); }
  async function pick(form, label, want) {
    var box = dropBox(form, label);
    if (!box) return false;
    if (key(shown(box)) === key(want)) return true;
    var m = await open(box);
    if (!m) return false;
    var hit = await waitFor(function () {
      var mm = openMenu();
      return mm && items(mm).filter(function (i) { return key(i.textContent) === key(want); })[0];
    }, 3000);
    if (!hit) { await closeMenu(box); return false; }
    hit.click();
    var ok = await waitFor(function () { return key(shown(box)) === key(want); }, 2000);
    await closeMenu(box);
    return !!ok;
  }
  // Uses the tag when the panel has it (capitals, spaces and _ don't matter), else
  // creates it with the box's own "+ Add". "ok" chosen | "add" couldn't be created | "" failed
  async function pickTag(form, tag) {
    var box = dropBox(form, "Tags");
    if (!box) return "";
    var has = function () { return key(box.textContent).replace(/tags$/, "").indexOf(key(tag)) !== -1; };
    if (has()) return "ok";
    if (!(await open(box))) return "";
    var filter = function () { var mm = openMenu(); return mm && mm.querySelector("input"); };
    var hit = function () {
      var mm = openMenu();
      return mm && items(mm).filter(function (i) { return key(i.textContent) === key(tag); })[0];
    };
    var choose = async function () {
      hit().click();
      var ok = await waitFor(has, 2000);
      await closeMenu(box);
      return ok ? "ok" : "";
    };
    if (filter() && filter().value) setText(filter(), "");
    // The panel's tags must be on screen before one can be called missing.
    var loaded = await waitFor(function () { var mm = openMenu(); return mm && items(mm).length; }, 8000);
    if (loaded && (await waitFor(hit, 600))) return choose();
    if (!filter()) { await closeMenu(box); return ""; }
    setText(filter(), tag);
    if (await waitFor(hit, 1000)) return choose();
    if (!loaded) return "add";
    var add = await waitFor(function () {   // it can come, or be switched on, a moment after the typing
      var mm = openMenu();
      return mm && [].filter.call(mm.querySelectorAll("button"), function (b) { return /^\+?\s*Add$/i.test(norm(b.textContent)) && !b.disabled; })[0];
    }, 3000);
    if (!add) return "add";
    add.click();
    // The page chooses it by itself, or only puts it in the list.
    await waitFor(function () { return has() || hit(); }, 8000);
    if (!has() && !(await waitFor(has, 500)) && hit()) return choose();
    if (!has()) return "add";
    await closeMenu(box);
    return "ok";
  }

  // The bot's variables as this panel names them. The "Add Variable" list is only
  // read, nothing in it is pressed: a name that is there as custom_attributes.<name>
  // is written so, any other one as it is. null = the list didn't load.
  async function contextFor(form, vars) {
    var box = dropBox(form, "Add Variable"), m = box && (await open(box));
    if (!m) return null;
    var labels = (await waitFor(function () {
      var mm = openMenu(), l = mm ? items(mm) : [];
      return l.length ? l.map(function (i) { return norm(i.textContent); }) : null;
    }, 8000)) || [];
    await closeMenu(box);
    if (!labels.length) return null;
    var custom = Object.create(null);
    labels.forEach(function (l) {
      var c = /^custom[ _]attributes?\.(.+)$/i.exec(l);
      if (c) custom[key(c[1])] = /^custom_attributes\.\w+$/.test(l) ? l : "";
    });
    return vars.map(function (n) {
      var k = key(n);
      return "{{" + (k in custom ? custom[k] || "custom_attributes." + n : n) + "}}";
    }).join("");
  }
  async function fill(form, p) {
    var bad = [], notes = [], add = false, wrong = false;
    var title = form.querySelector("input[name=title]"), id = form.querySelector("input[name=template_id]"), ctx = contextBox(form);
    var v2 = form.querySelector("#use-system-attributes");
    if (v2 && v2.getAttribute("aria-checked") === "true") { v2.click(); await sleep(150); }
    if (v2 && v2.getAttribute("aria-checked") === "true") bad.push("User V2 Variable System (turn it off)");
    if (p.name) setText(title, p.name); else bad.push("Template Name (not in the file)");
    if (p.id) setText(id, p.id); else bad.push("Client Template ID (not in the file)");
    if (!p.lang) bad.push("Language (not in the file)");
    else if (!(await pick(form, "Language", p.lang))) bad.push("Language (" + p.lang + ")");
    if (!(await pick(form, "Category", "Event Based"))) bad.push("Category (Event Based)");
    if (!(await pick(form, "Type", "Service Implicit"))) bad.push("Type (Service Implicit)");
    var text = p.context;
    if (text) {
      var named = await contextFor(form, p.vars);
      if (named) text = named; else bad.push("Context (the Add Variable list didn't open, so check for custom_attributes names)");
      setText(ctx, text);
    } else notes.push("This bot has no variables, so Context was not filled.");
    // read back: the page may have redrawn a box while the lists were used
    await sleep(150);
    if (p.name && title.value !== p.name) bad.push("Template Name");
    if (p.id && id.value !== p.id) bad.push("Client Template ID");
    if (text && (!ctx || ctx.value !== text)) bad.push("Context");
    var qa = /\.qa\./.test(location.hostname);
    if (p.env === "QA" && !qa) wrong = true;
    if (p.env && (p.env === "QA") !== qa) notes.push("This is a " + p.env + " bot, but this is the " + (qa ? "QA" : "production") + " panel.");
    // last: its list may stay open for "+ Add"
    if (!p.tag) notes.push("No tag found in the bot's name. Choose Tags yourself.");
    else {
      var t = await pickTag(form, p.tag);
      if (t === "add") add = true;
      else if (!t) bad.push("Tags (" + p.tag + ")");
    }
    return { bad: bad, notes: notes, add: add, wrong: wrong };
  }

  // ---- the bar ------------------------------------------------------------------
  function say(bar, kind, lines) {
    var out = bar.querySelector("[data-out]");
    out.textContent = "";
    lines.forEach(function (l, i) {
      var d = document.createElement("div");
      d.textContent = l;
      d.style.cssText = "margin-top:" + (i ? 3 : 8) + "px;color:" + (kind === "bad" && !i ? "#b42318" : i ? "#5b6470" : "#14663f") + ";";
      out.appendChild(d);
    });
  }
  // What the person or we did in this window: Save, Cancel / ✕, or both.
  function watch(form) {
    var w = { save: false, cancel: false }, box = form.parentElement;
    form.addEventListener("submit", function () { w.save = true; w.cancel = false; }, true);
    box.addEventListener("click", function (e) {
      var b = e.target && e.target.closest && e.target.closest("button");
      if (b && !b.closest(MINE) && (norm(b.textContent) === "Cancel" || !form.contains(b))) w.cancel = true;
    }, true);
    return w;
  }
  // Time in a hidden tab doesn't count: the page finishes closing its window only in front.
  async function gone(form, ms) {
    for (var t = 0; ms == null || t < ms; ) {
      if (!form.isConnected) return true;
      if (ms == null && stopped) return false;
      await sleep(100);
      if (!document.hidden) t += 100;
    }
    return !form.isConnected;
  }
  // The page's own error message on screen ("Error" and a line under it), or null.
  function pageError(seen) {
    var hit = null;
    [].forEach.call(document.querySelectorAll("div,p,span,h1,h2,h3,h4,h5,strong,b"), function (n) {
      if (hit || n.children.length || norm(n.textContent) !== "Error" || !n.getClientRects().length || n.closest(MINE)) return;
      var box = n;
      for (var i = 0; i < 4 && box.parentElement && norm(box.textContent) === "Error"; i++) box = box.parentElement;
      var text = norm(norm(box.textContent).replace(/^Error/, ""));
      if (text && text.length < 300 && (!seen || seen.indexOf(n) === -1)) hit = { node: n, box: box, text: text };
    });
    return hit;
  }
  // Presses Save. A name that is taken gets 1_, 2_, ... in front and is saved again
  // (the page saved nothing then). "" = the window closed, else what the person is told.
  async function saveIt(w, save, it) {
    var seen = [], title = w.form.querySelector("input[name=title]");
    for (var n = 0; ; ) {
      var old = pageError(); if (old) seen.push(old.node);
      save.click();
      var err = null, closed = false;
      for (var t = 0; t < 15000; ) {
        closed = !w.form.isConnected; if (closed) break;
        err = pageError(seen); if (err) break;
        await sleep(100);
        if (!document.hidden) t += 100;
      }
      if (closed) return "";
      if (!err) return "The window is still open after Save. Check the page's message.";
      if (!/same (title|name).*already exists/i.test(err.text) || n >= 20 || stopped) return "The page says: " + err.text.replace(/\.?$/, ".") + " Correct it and press Save, or press Cancel.";
      it.saveAs = ++n + "_" + it.plan.name;
      say(w.bar, "ok", ["This name is taken. Saving as " + it.saveAs + "…"]);
      setText(title, it.saveAs);
      // Its message goes away first, so that the next one is not mistaken for it.
      var up = err.box, x = null;
      for (var k = 0; k < 4 && up && up !== document.body && !up.contains(w.form) && !x; k++, up = up.parentElement) x = up.querySelector("button");
      if (x) x.click();
      if (!(await waitFor(function () { return !err.node.isConnected; }, 7000))) seen.push(err.node);
      if (title.value !== it.saveAs) return "The name is taken. Change Template Name, then press Save.";
    }
  }
  function windowButton() {
    return [].filter.call(document.querySelectorAll("button"), function (b) { return norm(b.textContent) === TITLE && b.getClientRects().length; })[0] || null;
  }
  // The Voicebot templates page: every job starts there, whatever page is open.
  function onList() { return /\/communication\/core-templates\/list\/?$/i.test(location.pathname); }
  function listUrl() {
    return location.origin + (/^client-panel\./i.test(location.hostname) ? "" : "/client") + "/communication/core-templates/list?channel=VOICEBOT";
  }
  function here() { return !!(findWindow() || windowButton()); }
  // "" = templates can be created now, else what to do first.
  function blocked() {
    var w = findWindow();
    if (w) {
      var c = contextBox(w.form);
      return w.form.querySelector("input[name=title]").value || w.form.querySelector("input[name=template_id]").value || (c && c.value)
        ? "The open Create Voicebot Template window already has text in it. Save or close it first." : "";
    }
    if (document.querySelector("form input[name=template_id]")) return "Another template is open. Close it first.";
    return "";
  }
  async function openWindow() {
    if (!findWindow()) {
      var b = await waitFor(windowButton, 30000);
      if (!b) throw new Error("The Voicebot templates page didn't open. Open Digital Communications, Core Templates, Voicebot, then import again.");
      b.click();
      if (!(await waitFor(findWindow, 8000))) throw new Error("The Create Voicebot Template window didn't open.");
      await sleep(300);   // it slides in
    }
    check();
    var bar = document.querySelector(MINE), w = findWindow();
    if (!bar || !w) throw new Error("The Create Voicebot Template window closed.");
    return { bar: bar, form: w.form };
  }
  // The files as a list: { name, plan } or { name, error }.
  async function readAll(files) {
    var out = [], ids = {};
    for (var i = 0; i < files.length; i++) {
      var it = { name: files[i].name };
      try {
        it.plan = await readZip(files[i]);
        if (it.plan.id && ids[it.plan.id]) { it.error = "Same bot as " + ids[it.plan.id] + "."; it.plan = null; }
        else if (it.plan.id) ids[it.plan.id] = it.name;
      } catch (e) { it.error = (e && e.message) || "Couldn't read this file."; }
      out.push(it);
    }
    return out;
  }
  // ---- across our own refresh ---------------------------------------------------
  var JOB = "promptport-client-templates", JOB_MS = 600000, came = false;   // came: this page was opened for the job
  function keepJob(items, go) {
    try { sessionStorage.setItem(JOB, JSON.stringify({ at: Date.now(), go: !!go, items: items })); return true; } catch (e) { return false; }
  }
  function dropJob() { try { sessionStorage.removeItem(JOB); } catch (e) {} }
  function takeJob() {
    try {
      var j = JSON.parse(sessionStorage.getItem(JOB) || "null");
      sessionStorage.removeItem(JOB);
      if (!j || !Array.isArray(j.items) || !(Date.now() - j.at < (j.go ? JOB_MS : 12 * 3600000))) return null;
      // Save was pressed, but the page went away before its window closed.
      j.items.forEach(function (i) { if (i.state === "pressed") i.state = "unsure"; });
      return j;
    } catch (e) { return null; }
  }
  // The job of the page before this one. Refreshed by the person in the middle: only the report.
  async function resume() {
    var j = inClientApp() ? takeJob() : null;
    if (!j) return;
    if (!(await waitFor(function () { return on() && window.PPClientUi && document.readyState === "complete"; }, 15000))) return;
    // (an old session shows the page for a moment, then goes to sign in: nothing was saved, so that is asked again below)
    if (!j.go && (onList() || j.items.some(function (i) { return i.state; }))) {
      j.items.forEach(function (i) { if (i.plan && !i.state) i.state = "left"; });
      j.items.stop = "The page was refreshed or left in the middle.";
      window.PPClientUi.report(j.items);
      return;
    }
    keepJob(j.items, j.go);   // a sign-in page may still come in between
    // Signing in ends on another page, after its own steps ("/callback").
    await waitFor(function () { return onList() || here(); }, 6000);
    await waitFor(function () { return !/\/callback\/?$/i.test(location.pathname); }, 30000);
    if (j.go && (onList() || here())) { came = true; window.PPClientUi.go(j.items); return; }
    // Somebody signed in, maybe to another client: ask again.
    dropJob();
    window.PPClientUi.ask(j.items);
  }
  // Sets on every item: state "saved" | "skipped" | "unsure" | "left", and why.
  async function createAll(items, ui) {
    if (busy) throw new Error("Templates are already being created.");
    busy = true; stopped = false;
    var todo = items.filter(function (i) { return i.plan; }), locked = false, refreshing = false;
    var lock = function (v) { if (v !== locked) { locked = v; if (v) ui.lock(); else ui.unlock(); } };
    try {
      var opened = came; came = false;
      if (!here() && !opened && !(onList() && /[?&]channel=VOICEBOT\b/i.test(location.search))) {
        lock(true);
        if (keepJob(items, true)) { refreshing = true; location.assign(listUrl()); return new Promise(function () {}); }
      }
      for (var i = 0; i < todo.length; i++) {
        var it = todo[i];
        if (it.state) continue;   // done before the refresh
        if (stopped || !on()) break;
        lock(true);
        if (!here()) keepJob(items, true);   // the page may still send the person to sign in
        var w = await openWindow(), did = watch(w.form), hold = "";
        keepJob(items);   // refreshed by the person from here on: the next page tells what was saved
        head(w.bar, "Template " + (i + 1) + " of " + todo.length, i + 1 < todo.length);
        say(w.bar, "ok", ["Filling…"]);
        var r = await fill(w.form, it.plan);
        // from here on a reload never creates this one twice
        (function (item) { w.form.addEventListener("submit", function () { item.state = "pressed"; keepJob(items); }, true); })(it);
        if (r.bad.length) hold = "Please fill these yourself, then press Save: " + r.bad.join(", ") + ".";
        else if (r.add) hold = "Tag " + it.plan.tag + " is not in this panel yet and couldn't be added. Add or choose a tag, then press Save.";
        else if (!it.plan.tag) hold = "Choose Tags, then press Save.";
        else if (r.wrong) hold = "This is a QA bot, but this is the production panel. Press Save only if that is right.";
        else if (stopped) hold = "Stopped. This one is filled but not saved.";
        else {
          var s = [].filter.call(w.form.querySelectorAll("button[type=submit]"), function (b) { return norm(b.textContent) === "Save"; })[0];
          if (!s || s.disabled) hold = "Save can't be pressed yet. Check the fields.";
          else {
            say(w.bar, "ok", ["Saving…"]);
            hold = await saveIt(w, s, it);
          }
        }
        if (hold) {   // the person's turn; the next one follows when this window is closed
          lock(false);
          say(w.bar, "bad", [hold].concat(r.wrong ? [] : r.notes));
          await gone(w.form);
        }
        it.state = did.save ? (did.cancel ? "unsure" : w.form.isConnected ? "unsure" : "saved") : w.form.isConnected ? "left" : "skipped";
        if (w.form.isConnected) { head(w.bar, "Fill this window from a bot", false); break; }
        if (it.state !== "skipped" || (!stopped && i + 1 < todo.length)) {   // every template starts on a fresh page
          if (stopped) todo.forEach(function (t) { if (!t.state) t.state = "left"; });
          await sleep(1500);   // whatever the page still sends after closing its window
          if (keepJob(items, true)) { refreshing = true; location.reload(); return new Promise(function () {}); }
        }
        await sleep(400);
      }
    } catch (e) { items.stop = (e && e.message) || "Something went wrong on the page."; }
    finally {
      if (!refreshing) {
        lock(false); busy = false; dropJob();
        todo.forEach(function (t) { if (!t.state) t.state = "left"; });
        var b = document.querySelector(MINE); if (b) head(b, "Fill this window from a bot", false);
        soon();
      }
    }
    return items;
  }
  function head(bar, text, more) {
    bar.querySelector("[data-head]").textContent = text;
    bar.querySelector("[data-pick]").style.display = busy ? "none" : "";
    bar.querySelector("[data-stop]").style.display = more ? "" : "none";
  }
  function makeBar() {
    var bar = document.createElement("div");
    bar.setAttribute(MARK, ME);
    bar.style.cssText = "margin:12px;padding:10px 12px;border:1px solid #cfe3d8;border-radius:8px;background:#f3faf6;font:12px/1.45 Verdana,sans-serif;color:#1f2933;flex:none;";
    var row = document.createElement("div");
    row.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:12px;";
    var txt = document.createElement("span");
    txt.setAttribute("data-head", ""); txt.textContent = "Fill this window from a bot";
    var mk = function (name, text, css) {
      var b = document.createElement("button");
      b.type = "button"; b.setAttribute(name, ""); b.textContent = text;
      b.style.cssText = "cursor:pointer;border:0;border-radius:6px;padding:8px 12px;font:bold 12px Verdana,sans-serif;white-space:nowrap;" + css;
      return b;
    };
    var btn = mk("data-pick", "Choose Magic Port ZIPs", "background:#14663f;color:#fff;");
    var stop = mk("data-stop", "Stop", "background:#fff;color:#14663f;box-shadow:inset 0 0 0 1px #14663f;display:none;");
    stop.title = "Don't create the templates that are left";
    btn.addEventListener("click", function () { try { window.PPClientUi.pick(); } catch (e) {} });
    stop.addEventListener("click", function () { stopped = true; stop.style.display = "none"; });
    var out = document.createElement("div");
    out.setAttribute("data-out", ""); out.setAttribute("role", "status");
    row.appendChild(txt); row.appendChild(btn); row.appendChild(stop);
    bar.appendChild(row); bar.appendChild(out);
    return bar;
  }
  window.PPClientTemplate = { readAll: readAll, blocked: blocked, away: function () { return !here(); }, createAll: createAll, busy: function () { return busy; } };
  function check() {
    var bars = [].slice.call(document.querySelectorAll(MINE));
    var w = on() && inClientApp() ? findWindow() : null;
    bars.forEach(function (b) { if (!busy && (!w || b.nextElementSibling !== w.form)) b.remove(); });
    if (w && !document.querySelector(MINE)) w.form.parentElement.insertBefore(makeBar(), w.form);
  }
  var queued = false;
  function soon() { if (queued) return; queued = true; setTimeout(function () { queued = false; check(); }, 150); }
  try { new MutationObserver(function () { if (inClientApp() && on()) soon(); }).observe(document.documentElement, { childList: true, subtree: true }); } catch (e) {}
  try { window.PPSettings.holdWhile(function () { return busy; }); } catch (e) {}
  try { window.PPSettings.onChange(check); window.PPSettings.ready.then(check); window.PPSettings.ready.then(resume); } catch (e) {}
})();
