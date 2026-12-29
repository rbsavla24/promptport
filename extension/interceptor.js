/*
 * interceptor.js  (runs in the PAGE / MAIN world, at document_start)
 *
 * The dashboards are single-page apps: the bot's configuration is loaded from
 * their own APIs as JSON. This script patches fetch() and XMLHttpRequest so we
 * can keep a copy of the RELEVANT JSON responses (bot / agent / gateway APIs,
 * application/json only, at most 5 MB each) as they flow by, and hands them to
 * the extension's content script (ISOLATED world) on request.
 *
 * Extension channel: at document_start — before any page script can run —
 * this script and bridge.js (ISOLATED world, also document_start) meet on one
 * <promptport-bridge> element that is taken out of the document straight away
 * (at the latest before the first page script runs). Events dispatched on that
 * detached element reach only listeners on it. The DOM / event / JSON methods
 * used for it are saved here before the page can replace them, so a later
 * override of dispatchEvent, CustomEvent, addEventListener or JSON.parse
 * doesn't hand the page the element. This is defence in depth, NOT a hard
 * boundary: this script shares the page's JavaScript world, so a page script
 * could in principle still tamper with what is captured here (e.g. by patching
 * fetch or Array methods first). The extension therefore treats everything
 * that arrives over this channel as untrusted data — bridge.js checks message
 * shapes and content.js validates what it uses.
 *
 * Every kept response is tagged with the page it was captured on (page key =
 * the bot id in the address, else the path) and with the bot id in the
 * request's own address when it has one. When the page moves to another bot the
 * previous bot's responses are dropped, so one bot's data never travels with
 * another bot's export. Only response BODIES are read — never request headers
 * or tokens.
 */
(function () {
  "use strict";

  // ---- built-ins saved at document_start, before any page script runs ------
  // Called through bound "call" wrappers, so a page that later replaces the
  // prototype method (or Function.prototype.call) can't intercept them.
  var uncurry = Function.prototype.bind.bind(Function.prototype.call);
  var ET = EventTarget.prototype;
  var dispatchOn = uncurry(ET.dispatchEvent);
  var listenOn = uncurry(ET.addEventListener);
  var removeChildOf = uncurry(Node.prototype.removeChild);
  var appendChildTo = uncurry(Node.prototype.appendChild);
  var createEl = uncurry(Document.prototype.createElement);
  var setAttr = uncurry(Element.prototype.setAttribute);
  var getAttr = uncurry(Element.prototype.getAttribute);
  var parentOf = (function () {
    var d = Object.getOwnPropertyDescriptor(Node.prototype, "parentNode");
    return d && d.get ? uncurry(d.get) : function () { return null; };
  })();
  // URL parsing for the same-site check (constructor + getters saved).
  var URLC = window.URL;
  var urlGet = function (name) {
    var d = URLC && Object.getOwnPropertyDescriptor(URLC.prototype, name);
    return d && d.get ? uncurry(d.get) : null;
  };
  var urlProtocol = urlGet("protocol"), urlHostname = urlGet("hostname");
  var urlPathname = urlGet("pathname"), urlSearch = urlGet("search");
  var keysOf = Object.keys;
  var CE = window.CustomEvent;
  var detailOf = (function () {
    var d = Object.getOwnPropertyDescriptor(CustomEvent.prototype, "detail");
    return d && d.get ? uncurry(d.get) : function (ev) { return ev.detail; };
  })();
  var MO = window.MutationObserver;
  var moObserve = MO ? uncurry(MO.prototype.observe) : null;
  var moDisconnect = MO ? uncurry(MO.prototype.disconnect) : null;
  var jsonParse = JSON.parse;
  var jsonStringify = JSON.stringify;
  var now = Date.now;
  var createObj = Object.create;
  // An event init with no prototype: the browser reads bubbles / cancelable /
  // composed from it, and a getter the page puts on Object.prototype must not
  // see (or change) the payload.
  function evInit(detail) {
    var o = createObj(null);
    o.detail = detail; o.bubbles = false; o.cancelable = false; o.composed = false;
    return o;
  }

  var NS = "PROMPTPORT_BRIDGE";
  var MAX_BYTES = 5 * 1024 * 1024;   // never keep (or even read) a body larger than this
  var BUDGET = 40 * 1024 * 1024;     // all kept bodies together (ring + gateway store), approx.
  var RING_MAX = 25;
  var captures = [];        // recent relevant JSON payloads, most recent last: { url, at, data, key, urlBot }
  var lastAssistant = null; // newest assistant payload (same shape), kept even after captures roll over

  // ---- page identity --------------------------------------------------------
  function pathBot(path) {
    var m = String(path || "").match(/\/voice-agents\/([0-9a-f-]{36})(?:[\/?#]|$)/i) ||
            String(path || "").match(/\/assistants\/([0-9a-f-]{8,})(?:[\/?#]|$)/i);
    return m ? m[1].toLowerCase() : "";
  }
  function pageKeyOf(path) { var b = pathBot(path); return b ? "bot:" + b : "path:" + String(path || ""); }
  function curPath() { try { return String(location.pathname || ""); } catch (e) { return ""; } }
  var ringKey = pageKeyOf(curPath());
  var initialKey = ringKey;          // what embedded (server-rendered) data belongs to
  // The bot a request's own address names (tools/<bot>, voiceagents/<bot>, agent/<bot>, …).
  var URL_BOT_RE = /\/(?:assistants?|agents?|voiceagents|voice-agents|tools|webhooks|bots?)\/([0-9a-f][0-9a-f-]{7,})(?=[\/?#]|$)/i;
  function urlBot(url) { var m = String(url || "").match(URL_BOT_RE); return m ? m[1].toLowerCase() : ""; }

  // The page moved to another bot (SPA navigation): drop what belongs to the
  // previous one. Responses whose own address names the new bot stay (the app
  // may load the next bot just before it changes the address).
  function syncPage() {
    var k = pageKeyOf(curPath());
    if (k === ringKey) return;
    ringKey = k;
    var bot = k.indexOf("bot:") === 0 ? k.slice(4) : "";
    var keep = function (c) { return !!(c && bot && c.urlBot && c.urlBot === bot); };
    captures = captures.filter(keep);
    if (lastAssistant && !keep(lastAssistant)) lastAssistant = null;
  }

  // ---- 2-field gateway store ----------------------------------------------
  // The bot is loaded from a gateway API in many separate responses (agent,
  // tools per phase, webhooks, catalogues). A big bot's responses would roll out
  // of the small ring buffer above, so they are also kept here, newest response
  // per URL. Entries tied to another bot id are dropped when the page's bot changes.
  var GATEWAY_RE = /\/v1\/(voiceagents\/[0-9a-f-]{36}(\?|$)|tools\/[0-9a-f-]{36}|webhooks\/[0-9a-f-]{36}|webhook-events|providers|provider-models|voiceagents\/compatible-voices|voiceagents\/language-catalog)/i;
  var BOT_SCOPED_RE = /\/v1\/(?:voiceagents|tools|webhooks)\/([0-9a-f-]{36})(?:[?#\/]|$)/i;
  var gateway = {};          // url -> { url, at, data }
  var gatewayBot = "";       // bot id of the page the store belongs to
  function pageBotId() {
    var m = curPath().match(/\/voice-agents\/([0-9a-f-]{36})(?:[\/?#]|$)/i);
    return m ? m[1].toLowerCase() : "";
  }
  function gwUrlBotId(url) {
    var m = String(url || "").match(BOT_SCOPED_RE);
    return m ? m[1].toLowerCase() : "";
  }
  // While the list export runs (keepBots) the other bots' entries stay: the page
  // does not ask again for a bot it has just loaded. Only the open bot's are ever
  // handed out (answer). The end of the export, or a page reload, clears them.
  var keepBots = false;
  function dropOtherBots() {
    if (gatewayBot) Object.keys(gateway).forEach(function (u) {
      var id = gwUrlBotId(u);
      if (id && id !== gatewayBot) delete gateway[u];
    });
  }
  function pruneGateway() {
    var bot = pageBotId();
    if (bot === gatewayBot) return;
    gatewayBot = bot;
    if (!keepBots) dropOtherBots();
  }
  // The new layout saves with POST /v1/voiceagents/update/<id> and answers with
  // the saved agent: kept under the agent's own GET address (the store is keyed
  // by address, and the export looks the agent up there).
  var UPDATE_RE = /^(.*\/v1\/voiceagents\/)update\/([0-9a-f-]{36})\/?(?:[?#].*)?$/i;
  var GW_MAX = 300;          // bounded: the bot list page prefetches every listed bot
  function recordGateway(url, method, data, bytes) {
    var m = (method || "GET").toUpperCase();
    var up = m === "POST" ? String(url || "").match(UPDATE_RE) : null;
    if (up) {
      var ud = data && typeof data === "object" ? (data.data && typeof data.data === "object" ? data.data : data) : null;
      if (!ud || !("variable_schema" in ud || "agent_config" in ud || "system_prompt" in ud)) return;
      if (ud.id != null && String(ud.id).toLowerCase() !== up[2].toLowerCase()) return;
      url = up[1] + up[2];
      m = "GET";
    }
    if (m !== "GET") {
      // A save (PATCH/PUT on the agent itself) answers with the saved agent:
      // keep it as the newest copy, so an export after a save without a
      // re-read uses what was saved, not the older GET.
      if (!(m === "PATCH" || m === "PUT") || !/\/v1\/voiceagents\/[^\/?#]+\/?(?:[?#]|$)/i.test(String(url || ""))) return;
      var d = data && typeof data === "object" ? (data.data && typeof data.data === "object" ? data.data : data) : null;
      if (!d || !("variable_schema" in d || "agent_config" in d || "system_prompt" in d)) return;
    }
    if (!GATEWAY_RE.test(String(url || ""))) return;
    // Also on the bot LIST page (no bot in the address): it prefetches every
    // listed bot's agent and the voice catalogue, and a bot opened from the list
    // within ~30 s is NOT fetched again — those responses are the only copy.
    pruneGateway();
    var id = gwUrlBotId(url);
    if (id && gatewayBot && id !== gatewayBot && !keepBots) return;   // another bot's response
    gateway[url] = { url: url, at: now(), data: data, bytes: bytes || 0 };
    var keys = Object.keys(gateway);
    if (keys.length > GW_MAX) {
      // Evicted first: other bots' entries, then catalogues; this bot's own
      // (agent, tools, webhooks) last. Oldest first within each.
      var rank = function (u) { var b = gwUrlBotId(u); return !b ? 1 : (gatewayBot && b === gatewayBot ? 2 : 0); };
      keys.sort(function (a, b) { return (rank(a) - rank(b)) || (gateway[a].at - gateway[b].at); });
      for (var i = 0; i < keys.length - GW_MAX; i++) delete gateway[keys[i]];
    }
  }

  // Only bot-related API responses are kept (never arbitrary page traffic).
  // What the extension reads from captures: the 2-field gateway (GATEWAY_RE)
  // and, on the 5-field dashboard, any payload that holds the bot's prompt /
  // tools / voice settings — whose endpoints (e.g. /ca/api/v0/agent/...) are
  // not all known, so the keyword match stays broad. It is narrowed only by
  // what is certainly NOT bot configuration: UI words that merely contain a
  // keyword ("toolbar", "tooltip") and the big list / log / analytics feeds.
  var RELEVANT_RE = /assistant|agent|bot\b|bots\b|tool(?!bar|tip)|webhook|voice|language|provider/i;
  var NOISE_RE = /\/(?:analytics|metrics|telemetry|logs?|call[-_]?logs?|call[-_]?history|calls|recordings?|transcripts?|billing|usage|notifications?)(?:[\/?#]|$)|\.(?:js|mjs|css|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf)(?:[?#]|$)/i;
  // Only the page's own site (last two labels of its host, e.g. ringg.ai
  // covers prod-api.ringg.ai), over https. Third-party traffic is never kept.
  var SITE = (function () {
    try { return String(location.hostname || "").toLowerCase().split(".").slice(-2).join("."); } catch (e) { return ""; }
  })();
  // Parsed { path, search } of a same-site https request URL, else null.
  function sameSiteUrl(url) {
    var u = String(url || "");
    if (!u || !SITE || SITE.indexOf(".") === -1 || !URLC || !urlProtocol || !urlHostname || !urlPathname || !urlSearch) return null;
    try {
      var x = new URLC(u, location.href);
      if (urlProtocol(x) !== "https:") return null;
      var h = String(urlHostname(x)).toLowerCase();
      if (h !== SITE && h.slice(-(SITE.length + 1)) !== "." + SITE) return null;
      return { path: urlPathname(x), search: urlSearch(x) };
    } catch (e) { return null; }
  }
  function relevant(url) {
    var x = sameSiteUrl(url);
    if (!x) return false;
    var p = x.path + x.search, path = x.path;
    if (GATEWAY_RE.test(p)) return true;
    return RELEVANT_RE.test(p) && !NOISE_RE.test(path);
  }
  // application/json or any "+json" type (application/vnd.x+json, problem+json);
  // not ndjson / json-seq / event streams.
  function jsonType(ct) {
    var mime = String(ct || "").split(";")[0].replace(/^\s+|\s+$/g, "").toLowerCase();
    return mime === "application/json" || /^[a-z0-9.+-]+\/[a-z0-9.+-]*\+json$/.test(mime);
  }

  var ASSIST_KEYS = ["objective", "first_message", "firstmessage", "greeting",
    "response_guideline", "responseguideline", "guideline", "conversation", "script", "faq"];
  function hitsIn(s, seen) {
    s = String(s || "").toLowerCase();
    for (var i = 0; i < ASSIST_KEYS.length; i++) if (!seen[i] && s.indexOf(ASSIST_KEYS[i]) !== -1) { seen[i] = 1; seen.n++; }
    return seen.n;
  }
  // Text: a substring test on the body. An already-parsed object (XHR
  // responseType "json"): its KEY names are checked in a bounded walk instead
  // of serialising the whole payload.
  function looksLikeAssistant(s) {
    var seen = { n: 0 };
    if (typeof s === "string") return hitsIn(s, seen) >= 2;
    if (!s || typeof s !== "object") return false;
    var stack = [{ o: s, d: 0 }], visited = 0;
    while (stack.length && visited < 5000) {
      var top = stack.pop(), o = top.o;
      visited++;
      if (Array.isArray(o)) {
        for (var a = 0; a < o.length && a < 50; a++) if (o[a] && typeof o[a] === "object" && top.d < 6) stack.push({ o: o[a], d: top.d + 1 });
        continue;
      }
      for (var k in o) {
        if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
        if (hitsIn(k, seen) >= 2) return true;
        var v = o[k];
        if (v && typeof v === "object" && top.d < 6) stack.push({ o: v, d: top.d + 1 });
      }
    }
    return false;
  }

  // Approximate size of an already-parsed payload (for the byte budget):
  // string lengths plus a little per value, counted until `cap` is passed.
  function approxSize(o, cap) {
    var n = 0, stack = [o];
    while (stack.length && n <= cap) {
      var v = stack.pop();
      if (typeof v === "string") n += v.length + 2;
      else if (v && typeof v === "object") {
        n += 2;
        for (var k in v) { if (Object.prototype.hasOwnProperty.call(v, k)) { n += k.length + 4; stack.push(v[k]); } }
      } else n += 8;
    }
    return n;
  }

  // Keep every kept body together under BUDGET: the oldest ring entries go
  // first, then gateway entries in the same order GW_MAX evicts them.
  function enforceBudget() {
    var counted = typeof Set === "function" ? new Set() : null, total = 0;
    var add = function (c) {
      if (!c || (counted && counted.has(c.data))) return;
      if (counted) counted.add(c.data);
      total += c.bytes || 0;
    };
    captures.forEach(add);
    Object.keys(gateway).forEach(function (u) { add(gateway[u]); });
    if (lastAssistant) add(lastAssistant);
    if (total <= BUDGET) return;
    var inGateway = function (d) { return Object.keys(gateway).some(function (u) { return gateway[u].data === d; }); };
    while (total > BUDGET && captures.length) {
      var c = captures.shift();
      if (c !== lastAssistant && !inGateway(c.data)) total -= c.bytes || 0;
    }
    if (total <= BUDGET) return;
    var rank = function (u) { var b = gwUrlBotId(u); return !b ? 1 : (gatewayBot && b === gatewayBot ? 2 : 0); };
    var keys = Object.keys(gateway).sort(function (a, b) { return (rank(a) - rank(b)) || (gateway[a].at - gateway[b].at); });
    for (var i = 0; i < keys.length && total > BUDGET; i++) {
      var g = gateway[keys[i]];
      delete gateway[keys[i]];
      if (!(lastAssistant && lastAssistant.data === g.data)) total -= g.bytes || 0;
    }
  }

  // reqKey: the page key when the request was MADE (a response that lands after
  // the page moved on belongs to the page that asked for it).
  function record(url, method, text, data, reqKey) {
    if (!sameSiteUrl(url)) return;   // covers the ring and the gateway store
    var bytes;
    if (data === undefined) {
      if (!text || typeof text !== "string" || text.length > MAX_BYTES) return;
      try { data = jsonParse(text); } catch (e) { return; }
      bytes = text.length;
    }
    if (!data || typeof data !== "object") return;
    if (bytes === undefined) { bytes = approxSize(data, MAX_BYTES); if (bytes > MAX_BYTES) return; }
    syncPage();
    var ub = urlBot(url);
    // Without its own bot id, a response asked for by a page we already left is dropped.
    if (!ub && reqKey && reqKey !== ringKey) return;
    var entry = { url: url, at: now(), data: data, key: reqKey || ringKey, urlBot: ub, bytes: bytes };
    captures.push(entry);
    if (captures.length > RING_MAX) captures.shift();
    try { recordGateway(url, method, data, bytes); } catch (e) {}
    var isAssistant = looksLikeAssistant(text != null ? text : data);
    if (isAssistant) lastAssistant = entry;
    try { enforceBudget(); } catch (e) {}
    if (isAssistant) send("assistant-data", tagged(entry));
  }
  function tagged(c) { return { url: c.url, at: c.at, data: c.data, key: c.key, urlBot: c.urlBot }; }

  // Look for assistant data embedded in the initial HTML (SSR / Next.js).
  function scanEmbedded() {
    var found = [];
    try { if (window.__NEXT_DATA__) found.push({ url: "__NEXT_DATA__", data: window.__NEXT_DATA__, key: initialKey, urlBot: "" }); } catch (e) {}
    var scripts = document.querySelectorAll('script[type="application/json"], script#__NEXT_DATA__');
    for (var i = 0; i < scripts.length; i++) {
      var t = scripts[i].textContent || "";
      if (t.length > 200 && t.length <= MAX_BYTES && /objective|first_?message|faq|guideline|script/i.test(t)) {
        try { found.push({ url: "embedded-script", data: jsonParse(t), key: initialKey, urlBot: "" }); } catch (e) {}
      }
    }
    return found;
  }

  // ---- extension channel ----------------------------------------------------
  // Whichever of interceptor.js / bridge.js runs second finds the element, takes
  // it out at once and says "pp-hello" on it. data-pp says who added it ("7i"
  // this script, "7b" bridge.js; older builds: "1"): only the partner's is taken,
  // so two copies of PromptPort never share a channel. The first one, if no partner
  // shows up in the same document_start batch, takes it out itself before the
  // first page script can run: a MutationObserver fires at the microtask
  // checkpoint the HTML parser performs before running each parser-inserted
  // script (the parser's own insertions trigger it). setTimeout /
  // readystatechange stay as backstops.
  var bridgeEl = null;
  (function handshake() {
    try {
      var de = document.documentElement;
      if (!de) return;
      var TAG = "promptport-bridge";
      for (var c = de.firstElementChild; c; c = c.nextElementSibling) {
        if (c.localName === TAG && getAttr(c, "data-pp") === "7b") { bridgeEl = c; break; }
      }
      if (bridgeEl) {
        removeChildOf(de, bridgeEl);
        try { dispatchOn(bridgeEl, new CE("pp-hello", evInit(null))); } catch (e) {}
        return;
      }
      // First of the two: leave it for bridge.js (same document_start batch).
      var el = createEl(document, TAG), mo = null, dropped = false;
      setAttr(el, "data-pp", "7i");
      bridgeEl = el;
      // One-shot: later triggers (timer, readystatechange) never touch the
      // element; parentNode is read through the saved native getter.
      var drop = function () {
        if (dropped) return;
        dropped = true;
        var e0 = el; el = null;
        try { if (mo) { moDisconnect(mo); mo = null; } } catch (e) {}
        try { var pn = parentOf(e0); if (pn) removeChildOf(pn, e0); } catch (e) {}
      };
      listenOn(el, "pp-hello", drop);
      appendChildTo(de, el);
      try { if (MO) { mo = new MO(function (recs) {
        // another copy's element coming or going is not the page starting
        for (var r = 0; r < recs.length; r++) for (var n = 0; n < recs[r].addedNodes.length; n++) if (recs[r].addedNodes[n].localName !== TAG) { drop(); return; }
      }); moObserve(mo, document, { childList: true, subtree: true }); } } catch (e) {}
      setTimeout(drop, 0);
      listenOn(document, "readystatechange", drop, { once: true });
    } catch (e) {}
  })();
  function send(type, payload) {
    if (!bridgeEl) return;
    try { dispatchOn(bridgeEl, new CE("pp-to-ext", evInit({ __ns: NS, type: type, payload: payload }))); }
    catch (e) { /* payload not clonable — ignore */ }
  }

  // ---- patch fetch --------------------------------------------------------
  // Read a clone with a byte cap; a body that goes past it is cancelled.
  function readCapped(res) {
    var body = res.clone().body;
    if (!body || typeof body.getReader !== "function") return Promise.resolve(null);
    var rd = body.getReader(), chunks = [], n = 0;
    return (function pump() {
      return rd.read().then(function (c) {
        if (c.done) {
          var all = new Uint8Array(n), o = 0;
          chunks.forEach(function (ch) { all.set(ch, o); o += ch.length; });
          return new TextDecoder().decode(all);
        }
        n += c.value.length;
        if (n > MAX_BYTES) { try { rd.cancel(); } catch (e) {} return null; }
        chunks.push(c.value);
        return pump();
      });
    })();
  }
  // ---- GET/DELETE tool fix (only while a Magic Port run is adding tools) ----
  // The 2-field dashboard's tool form always sends an empty body and a
  // Content-Type header, and its server refuses both for GET/DELETE ("config.body
  // is not allowed for GET/DELETE"), so a GET tool can't be added at all. While
  // the extension asks for it (a migration is running), an EMPTY body and the
  // JSON Content-Type header are dropped from such a tool request. Nothing else
  // is changed, and a non-empty body is left for the server to judge.
  // Bounded: each "on" lasts TOOL_FIX_TTL only. The extension must renew it
  // (re-send "tool-fix" on, e.g. every minute) for as long as a run is adding
  // tools, and send "off" when the run ends; a run that dies without saying
  // "off" can't leave the fix on for long.
  var TOOL_FIX_TTL = 2 * 60 * 1000;
  var toolFixUntil = 0;
  function isEmptyBody(b) {
    if (b == null || b === "") return true;
    if (Array.isArray(b)) return !b.length;
    return typeof b === "object" && !Object.keys(b).length;
  }
  function fixToolBody(url, body) {
    try {
      if (!(toolFixUntil > now()) || typeof body !== "string" || body.length > 200000) return null;
      if (!/\/v1\/tools(\/|$|\?)/.test(String(url))) return null;
      var j = jsonParse(body), c = j && j.config;
      if (!c || typeof c !== "object" || !/^(GET|DELETE)$/i.test(String(c.method || ""))) return null;
      var changed = false;
      if ("body" in c && isEmptyBody(c.body)) { delete c.body; changed = true; }
      var h = c.headers;
      if (changed && h && typeof h === "object" && !Array.isArray(h)) {
        Object.keys(h).forEach(function (k) {
          var v = h[k], val = v && typeof v === "object" ? v.value : v;
          if (/^content-type$/i.test(k) && /^application\/json\b/i.test(String(val || ""))) delete h[k];
        });
      }
      return changed ? jsonStringify(j) : null;
    } catch (e) { return null; }
  }
  var origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function () {
      var args = arguments;
      try {
        // Only a string body in the init object is fixed. fetch(new Request(url,
        // { body })) is deliberately left alone: a Request's body is a stream
        // that would have to be read (async) and the Request rebuilt — the
        // dashboard's tool form doesn't send that way.
        var f0 = args[0], f1 = args[1];
        if (toolFixUntil > now() && f1 && typeof f1 === "object" && typeof f1.body === "string" &&
            /^(POST|PUT|PATCH)$/i.test(String(f1.method || ""))) {
          var u0 = (f0 && typeof f0 === "object" && typeof f0.url === "string") ? f0.url : String(f0);
          var nb = fixToolBody(u0, f1.body);
          if (nb !== null) {
            // Own keys only: nothing inherited from a polluted Object.prototype.
            var ni = {}, ks = keysOf(f1);
            for (var j = 0; j < ks.length; j++) ni[ks[j]] = f1[ks[j]];
            ni.body = nb; args = [f0, ni];
          }
        }
      } catch (e) {}
      var url = "", method = "GET", reqKey = "";
      try {
        var a0 = args[0];
        url = (a0 && typeof a0 === "object" && typeof a0.url === "string") ? a0.url : String(a0);
        method = String((args[1] && args[1].method) || (a0 && typeof a0 === "object" && a0.method) || "GET");
        reqKey = pageKeyOf(curPath());
      } catch (e) {}
      var p = origFetch.apply(this, args);
      try {
        if (relevant(url)) {
          p.then(function (res) {
            try {
              if (!res || !jsonType(res.headers.get("content-type"))) return;
              if (res.url && !sameSiteUrl(res.url)) return;   // redirected off-site
              var cl = +(res.headers.get("content-length") || 0);
              if (cl > MAX_BYTES) return;
              readCapped(res).then(function (t) { if (t) record(url, method, t, undefined, reqKey); }).catch(function () {});
            } catch (e) {}
          }, function () {});
        }
      } catch (e) {}
      return p;
    };
  }

  // ---- patch XMLHttpRequest ----------------------------------------------
  var OrigXHR = window.XMLHttpRequest;
  if (OrigXHR) {
    var open = OrigXHR.prototype.open;
    var sendX = OrigXHR.prototype.send;
    var info = new WeakMap();   // xhr -> { url, method, key, hooked }
    var onLoad = function () {
      var xhr = this, i = info.get(xhr);
      if (!i || !relevant(i.url)) return;
      try {
        if (!jsonType(xhr.getResponseHeader("content-type"))) return;
        if (xhr.responseURL && !sameSiteUrl(xhr.responseURL)) return;   // redirected off-site
        if (xhr.responseType === "" || xhr.responseType === "text") {
          var t = xhr.responseText;
          if (t && t.length <= MAX_BYTES) record(i.url, i.method, t, undefined, i.key);
        } else if (xhr.responseType === "json") {
          var r = xhr.response;
          if (r && typeof r === "object") record(i.url, i.method, null, r, i.key);
        }
      } catch (e) {}
    };
    OrigXHR.prototype.open = function (method, url) {
      try {
        var i = info.get(this) || {};
        i.url = String(url); i.method = String(method || "GET"); i.key = pageKeyOf(curPath());
        info.set(this, i);
      } catch (e) {}
      return open.apply(this, arguments);
    };
    OrigXHR.prototype.send = function () {
      var sargs = arguments;
      try {
        var i0 = info.get(this);
        if (i0 && toolFixUntil > now() && /^(POST|PUT|PATCH)$/i.test(i0.method) && typeof sargs[0] === "string") {
          var nbx = fixToolBody(i0.url, sargs[0]);
          if (nbx !== null) sargs = [nbx];
        }
      } catch (e) {}
      try {
        var i = info.get(this);
        if (i && !i.hooked) { i.hooked = true; listenOn(this, "load", onLoad); }   // once per instance
      } catch (e) {}
      return sendX.apply(this, sargs);
    };
  }

  // ---- answer the extension -------------------------------------------------
  function answer(post) {
    syncPage();
    // Every kept response, tagged with the page / bot it belongs to.
    post("captures", { list: captures.map(tagged) });
    // 2-field bot: every kept gateway response for this bot (oldest first).
    try {
      pruneGateway();
      var gw = Object.keys(gateway).filter(function (u) { var id = gwUrlBotId(u); return !gatewayBot || !id || id === gatewayBot; })
        .map(function (u) { return gateway[u]; })
        .sort(function (a, b) { return a.at - b.at; })
        .map(function (c) { return { url: c.url, at: c.at, data: c.data, key: ringKey, urlBot: gwUrlBotId(c.url) }; });
      if (gw.length || pageBotId()) post("captures", { list: gw, gateway: true, botId: gatewayBot });
    } catch (e) {}
    var embedded = scanEmbedded();
    if (embedded.length) post("captures", { list: embedded });
    if (lastAssistant) post("assistant-data", tagged(lastAssistant));
  }
  // The call open in the voicebot panel's Call history drawer: the record the
  // page itself holds for the drawer's Client analysis list. Up to two copies
  // (the page's current and previous render); call-analysis.js picks the one
  // that matches the screen. Only the fields the file needs are handed over.
  var CALL_FIELDS = ["call_id", "voiceagent_name", "callee_name", "created_at", "answered_at", "ended_at", "scheduled_at", "direction",
    "hungup_type", "call_duration", "avg_call_latency_seconds", "call_timezone", "source_variables", "analysis"];
  function openCallRecords() {
    var out = [], from = [];
    var lists = document.querySelectorAll('[role="dialog"] [role="tabpanel"][data-state="active"] dl');
    for (var i = 0; i < lists.length && i < 3; i++) {
      var names = keysOf(lists[i]), f = null;
      for (var j = 0; j < names.length; j++) if (names[j].indexOf("__reactFiber$") === 0) f = lists[i][names[j]];
      for (var up = 0; f && up < 60; up++, f = f.return) {
        var props = [f.memoizedProps, f.alternate && f.alternate.memoizedProps];
        for (var p = 0; p < 2; p++) {
          if (!props[p] || typeof props[p] !== "object") continue;
          var ks = keysOf(props[p]);
          for (var k = 0; k < ks.length; k++) {
            var v = props[p][ks[k]];
            if (!v || typeof v !== "object" || typeof v.call_id !== "string" || !v.analysis || from.indexOf(v) !== -1) continue;
            from.push(v);
            var c = {};
            for (var n = 0; n < CALL_FIELDS.length; n++) if (v[CALL_FIELDS[n]] !== undefined) c[CALL_FIELDS[n]] = v[CALL_FIELDS[n]];
            out.push(jsonParse(jsonStringify(c)));
            if (out.length >= 6) return out;
          }
        }
      }
    }
    return out;
  }
  // Frames for a hidden tab (v6.1). Chrome runs no requestAnimationFrame in a
  // background tab, so menus that open "on the next frame" never open there.
  // While PromptPort imports post-call analysis keys, the page's frame requests are also
  // kept here, and each "frames" beat from the extension runs the waiting ones
  // if the tab is hidden. Off again (on: false, or 30 s without a beat) the
  // page's own function is used untouched.
  var rafReal = null, cafReal = null, framesUntil = 0, frameNo = 0, waiting = new Map();
  function runFrame(id, t) {
    var w = waiting.get(id); if (!w) return;
    waiting.delete(id);
    try { cafReal.call(window, w.real); } catch (e) {}
    w.fn.call(window, t);
  }
  function frames(on) {
    if (on !== true) { framesUntil = 0; return; }
    framesUntil = now() + 30000;
    if (!rafReal) {
      rafReal = window.requestAnimationFrame; cafReal = window.cancelAnimationFrame;
      window.requestAnimationFrame = function (fn) {
        if (typeof fn !== "function" || now() > framesUntil) return rafReal.call(window, fn);
        var id = "pp" + (++frameNo), w = { fn: fn, real: 0 };
        waiting.set(id, w);
        w.real = rafReal.call(window, function (t) { runFrame(id, t); });
        w.id = -frameNo;                 // negative: never clashes with the page's own ids
        return w.id;
      };
      window.cancelAnimationFrame = function (id) {
        var k = "pp" + (-id);
        if (id < 0 && waiting.has(k)) { cafReal.call(window, waiting.get(k).real); waiting.delete(k); return; }
        return cafReal.call(window, id);
      };
    }
    if (document.visibilityState !== "hidden") return;
    // only the ones waiting now: a frame that asks for the next one waits for the next beat
    Array.from(waiting.keys()).forEach(function (id) {
      try { runFrame(id, performance.now()); } catch (e) { setTimeout(function () { throw e; }, 0); }
    });
  }
  // Requests come only from the extension (bridge.js → this element); nothing
  // posted on the window is listened to.
  if (bridgeEl) listenOn(bridgeEl, "pp-to-page", function (ev) {
    var msg;
    try { msg = detailOf(ev); } catch (e) { return; }
    if (!msg || typeof msg !== "object" || msg.__ns !== NS) return;
    if (msg.type === "request-latest") answer(send);
    else if (msg.type === "call-record-request") {
      var calls = [];
      try { calls = openCallRecords(); } catch (e) {}
      send("call-record", { calls: calls });
    }
    else if (msg.type === "frames") frames(msg.on);
    else if (msg.type === "keep-bots") { pruneGateway(); keepBots = msg.on === true; if (!keepBots) dropOtherBots(); }
    else if (msg.type === "tool-fix") toolFixUntil = msg.on === true ? now() + TOOL_FIX_TTL : 0;
  });
})();
