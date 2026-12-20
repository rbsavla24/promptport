/*
 * unzip.js  (ISOLATED world)
 *
 * Minimal ZIP reader used for the "Import MD" feature. Parses the central
 * directory (robust for zips written by other tools, incl. macOS Finder and
 * Windows Compress-Archive), and extracts each entry — STORE (method 0)
 * directly, DEFLATE (method 8) via the browser's native DecompressionStream.
 * Returns decoded text per entry (UTF-8, or UTF-16 when the entry has a BOM).
 *
 * window.PPUnzip.read(arrayBuffer) -> Promise<[{ name, text }]> (+ .skipped)
 *
 * Safety limits (a zip is untrusted input):
 *   - only .md / .markdown / .txt / .json entries are inflated; other entries
 *     are listed in .skipped ("not a prompt file") without being read;
 *   - at most MAX_ENTRIES central-directory records;
 *   - decompression bombs: inflating streams chunk by chunk and is cancelled
 *     as soon as an entry passes MAX_ENTRY bytes or the whole read passes
 *     MAX_TOTAL — whatever sizes the directory claims. MAX_TOTAL is ONE work
 *     budget: every inflated byte and every CRC-checked stored byte counts,
 *     whether the entry is then kept or skipped (too large / damaged);
 *   - two directory records naming the exact same local offset are read once
 *     (the duplicate is skipped); an entry whose data bytes overlap bytes
 *     already used by another entry is skipped as damaged (so one compressed
 *     blob can't be inflated over and over through many headers);
 *   - more than a few damaged / too-large entries end the read with an error;
 *   - entry names over MAX_NAME bytes are skipped ("name too long") and
 *     reported with a shortened name;
 *   - ZIP64 archives are refused with a clear message (not parsed);
 *   - a damaged / encrypted / binary entry is skipped (listed), never fatal on
 *     its own: the good files in the same zip still import.
 * The same ArrayBuffer is parsed once — later calls share the first result.
 */
(function () {
  "use strict";

  var MAX_ENTRY = 20 * 1024 * 1024;
  var MAX_TOTAL = 50 * 1024 * 1024;
  var MAX_ENTRIES = 2000;
  var MAX_NAME = 255;   // bytes; longer entry names are skipped
  var MAX_BAD = 8;      // damaged / too-large entries before the read gives up
  var TEXT_ENTRY = /\.(md|markdown|txt|json)$/i;

  function u16(dv, o) { return dv.getUint16(o, true); }
  function u32(dv, o) { return dv.getUint32(o, true); }

  // CRC-32 (the zip checksum): an entry whose bytes no longer match the
  // checksum in its directory record was damaged in transit -> skipped.
  var CRC_TABLE = null;
  function crc32(bytes) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Uint32Array(256);
      for (var k = 0; k < 256; k++) {
        var c = k;
        for (var b = 0; b < 8; b++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        CRC_TABLE[k] = c >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xFF];
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function TooLarge() { var e = new Error("too large"); e.tooLarge = true; return e; }
  // meter.n is charged with every inflated byte, also when this throws.
  async function inflateRaw(bytes, max, meter) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This browser can't decompress the zip. Re-zip without compression, or use the zip the exporter produced.");
    }
    var ds = new DecompressionStream("deflate-raw");
    var reader = new Blob([bytes]).stream().pipeThrough(ds).getReader();
    var chunks = [], total = 0;
    for (;;) {
      var r = await reader.read();
      if (r.done) break;
      total += r.value.length;
      if (meter) meter.n += r.value.length;
      if (max != null && total > max) { try { reader.cancel(); } catch (e) {} throw TooLarge(); }   // stop early: the entry lied about its size
      chunks.push(r.value);
    }
    var out = new Uint8Array(total), o = 0;
    chunks.forEach(function (c) { out.set(c, o); o += c.length; });
    return out;
  }

  // Text that is really a binary file (image, PDF, Office document) read as text:
  // any NUL, or more than 1% C0 control characters (tab / line breaks / form
  // feed excepted). U+FFFD is not counted: a text file with a few stray
  // replacement characters (or legitimately containing them) is still text.
  function looksBinary(t) {
    t = String(t || "");
    if (t.indexOf("\u0000") !== -1) return true;
    if (!t.length) return false;
    var ctl = (t.match(/[\u0001-\u0008\u000B\u000E-\u001F\u007F]/g) || []).length;
    return ctl > 0 && ctl / t.length > 0.01;
  }

  // File names without flag bit 11 are CP437 (the original IBM PC code page)
  // by the zip spec. TextDecoder has no CP437, so the upper half is mapped here.
  var CP437_HI =
    "\u00C7\u00FC\u00E9\u00E2\u00E4\u00E0\u00E5\u00E7\u00EA\u00EB\u00E8\u00EF\u00EE\u00EC\u00C4\u00C5" +
    "\u00C9\u00E6\u00C6\u00F4\u00F6\u00F2\u00FB\u00F9\u00FF\u00D6\u00DC\u00A2\u00A3\u00A5\u20A7\u0192" +
    "\u00E1\u00ED\u00F3\u00FA\u00F1\u00D1\u00AA\u00BA\u00BF\u2310\u00AC\u00BD\u00BC\u00A1\u00AB\u00BB" +
    "\u2591\u2592\u2593\u2502\u2524\u2561\u2562\u2556\u2555\u2563\u2551\u2557\u255D\u255C\u255B\u2510" +
    "\u2514\u2534\u252C\u251C\u2500\u253C\u255E\u255F\u255A\u2554\u2569\u2566\u2560\u2550\u256C\u2567" +
    "\u2568\u2564\u2565\u2559\u2558\u2552\u2553\u256B\u256A\u2518\u250C\u2588\u2584\u258C\u2590\u2580" +
    "\u03B1\u00DF\u0393\u03C0\u03A3\u03C3\u00B5\u03C4\u03A6\u0398\u03A9\u03B4\u221E\u03C6\u03B5\u2229" +
    "\u2261\u00B1\u2265\u2264\u2320\u2321\u00F7\u2248\u00B0\u2219\u00B7\u221A\u207F\u00B2\u25A0\u00A0";
  function decodeCp437(b) {
    var s = "";
    for (var i = 0; i < b.length; i++) s += b[i] < 0x80 ? String.fromCharCode(b[i]) : CP437_HI.charAt(b[i] - 0x80);
    return s;
  }
  function hasHighByte(b) { for (var i = 0; i < b.length; i++) if (b[i] >= 0x80) return true; return false; }
  function zip64Error() { return new Error("ZIP64 archives aren't supported. Re-zip the files with a standard zip tool (or use the zip the exporter produced) and try again."); }

  // Decode an entry: honour a UTF-8 / UTF-16LE / UTF-16BE byte-order mark; a
  // BOM-less file whose odd (or even) bytes are all NUL is UTF-16 too.
  function decodeText(raw) {
    var enc = "utf-8", start = 0;
    if (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) start = 3;
    else if (raw.length >= 2 && raw[0] === 0xFF && raw[1] === 0xFE) { enc = "utf-16le"; start = 2; }
    else if (raw.length >= 2 && raw[0] === 0xFE && raw[1] === 0xFF) { enc = "utf-16be"; start = 2; }
    else if (raw.length >= 4 && raw.length % 2 === 0) {
      var n = Math.min(raw.length, 512), zOdd = 0, zEven = 0;
      for (var i = 0; i < n; i++) if (raw[i] === 0) { if (i % 2) zOdd++; else zEven++; }
      if (zOdd >= n / 2 * 0.9 && zEven === 0) enc = "utf-16le";
      else if (zEven >= n / 2 * 0.9 && zOdd === 0) enc = "utf-16be";
    }
    var body = raw.subarray(start), txt;
    try { txt = new TextDecoder(enc).decode(body); }
    catch (e) { txt = new TextDecoder("utf-8").decode(body); }
    // Not valid UTF-8 and no NUL bytes: most likely an ANSI (Windows-1252)
    // text file — decode it as that instead of showing replacement characters.
    if (enc === "utf-8" && txt.indexOf("\uFFFD") !== -1 && body.indexOf(0) === -1) {
      try { new TextDecoder("utf-8", { fatal: true }).decode(body); return txt; } catch (e) {}
      try {
        var ansi = new TextDecoder("windows-1252").decode(body);
        var ctl = (ansi.match(/[\u0000-\u0008\u000B\u000E-\u001F\u007F]/g) || []).length;
        if (!(ctl > 0 && ctl / ansi.length > 0.01)) return ansi;
      } catch (e) {}
    }
    return txt;
  }

  // Find the End Of Central Directory record. Scanning backwards, a candidate
  // only counts when it is self-consistent: its comment ends exactly at the end
  // of the file and its directory offset points at a central-directory header
  // (so "PK\x05\x06" bytes inside a zip COMMENT can't hide the real directory).
  function findEocd(dv, n) {
    var sawSig = -1, emptyAt = -1;
    for (var i = n - 22; i >= 0 && i >= n - 22 - 65535; i--) {
      if (u32(dv, i) !== 0x06054b50) continue;
      if (sawSig < 0) sawSig = i;
      var commentLen = u16(dv, i + 20);
      if (i + 22 + commentLen !== n) continue;
      var count = u16(dv, i + 10), cdSize = u32(dv, i + 12), cdOffset = u32(dv, i + 16);
      // ZIP64: the classic record holds sentinels and/or a ZIP64 end-of-central-
      // directory locator sits right before it.
      if (count === 0xFFFF || u16(dv, i + 8) === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF ||
          (i >= 20 && u32(dv, i - 20) === 0x07064b50)) return -4;
      // A valid EMPTY zip: no records, its (empty) directory right before this
      // record. Remembered, but a real directory further back still wins.
      if (count === 0) { if (cdSize === 0 && cdOffset === i && emptyAt < 0) emptyAt = i; continue; }
      if (cdOffset + 46 > i || cdOffset + cdSize > i) continue;
      if (u32(dv, cdOffset) !== 0x02014b50) continue;
      return i;
    }
    if (emptyAt >= 0) return -3;
    // A record that is there but doesn't add up: say "damaged", not "not a zip".
    if (sawSig >= 0) return -2;
    return -1;
  }

  async function parse(arrayBuffer) {
    var bytes = new Uint8Array(arrayBuffer);
    var dv = new DataView(arrayBuffer);
    var n = bytes.length;

    var eocd = n >= 22 ? findEocd(dv, n) : -1;
    if (eocd === -1) throw new Error("Not a valid .zip file (no end-of-central-directory record).");
    if (eocd === -3) throw new Error("This zip is empty — it holds no files. Choose the zip the exporter produced.");
    if (eocd === -4) throw zip64Error();
    if (eocd === -2) throw new Error("The zip looks damaged (its file list points outside the file). Re-export or re-zip it and try again.");

    var count = u16(dv, eocd + 10);
    var cdOffset = u32(dv, eocd + 16);

    var out = [], skipped = [], parsed = 0, seenLocal = {};
    var work = { n: 0 };   // bytes inflated / CRC-checked so far (MAX_TOTAL budget)
    var used = [];         // [start, end) data ranges already read
    var badCount = 0;
    var tooBig = function () { return new Error("This zip is too large to import (over " + (MAX_TOTAL / 1048576) + " MB once unpacked)."); };
    // A damaged / too-large entry is skipped; too many of them end the read.
    var bad = function (name, why) {
      skipped.push({ name: name, why: why });
      if (++badCount >= MAX_BAD) throw new Error("The zip looks damaged — too many of its files couldn't be read. Re-export or re-zip it and try again.");
    };
    var p = cdOffset;
    var nameDec = new TextDecoder("utf-8");   // names with flag bit 11 (UTF-8) set

    for (var e = 0; e < count; e++) {
      if (p + 46 > eocd || u32(dv, p) !== 0x02014b50) break; // central dir header
      if (++parsed > MAX_ENTRIES) throw new Error("This zip holds too many files (over " + MAX_ENTRIES + ") — it isn't a PromptPort export.");
      var flag = u16(dv, p + 8);
      var method = u16(dv, p + 10);
      var crcWant = u32(dv, p + 16);
      var compSize = u32(dv, p + 20);
      var rawSize = u32(dv, p + 24);
      var nameLen = u16(dv, p + 28);
      var extraLen = u16(dv, p + 30);
      var commentLen = u16(dv, p + 32);
      var localOff = u32(dv, p + 42);
      if (compSize === 0xFFFFFFFF || rawSize === 0xFFFFFFFF || localOff === 0xFFFFFFFF) throw zip64Error();
      if (p + 46 + nameLen > n) break;
      if (nameLen > MAX_NAME) {
        skipped.push({ name: nameDec.decode(bytes.subarray(p + 46, p + 46 + 60)) + "\u2026", why: "name too long" });
        p += 46 + nameLen + extraLen + commentLen;
        continue;
      }
      // Flag bit 11 set: UTF-8 name. Clear: CP437 by the spec — but plain ASCII
      // reads the same either way, and many tools (older macOS Archive Utility)
      // write UTF-8 without the flag, so CP437 is used only when the bytes
      // aren't valid UTF-8.
      var nameBytes = bytes.subarray(p + 46, p + 46 + nameLen), name;
      if ((flag & 0x0800) || !hasHighByte(nameBytes)) name = nameDec.decode(nameBytes);
      else {
        try { name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes); }
        catch (x) { name = decodeCp437(nameBytes); }
      }
      // Windows tools (PowerShell Compress-Archive) write "\" as the folder separator.
      name = name.replace(/\\/g, "/");
      p += 46 + nameLen + extraLen + commentLen;

      var base = name.split("/").pop();
      var isDir = /\/$/.test(name);
      var isJunk = /(^|\/)__MACOSX\//.test(name) || /^\./.test(base);
      if (isDir || isJunk) continue;
      if (!TEXT_ENTRY.test(base)) { skipped.push({ name: name, why: "not a prompt file" }); continue; }
      if (seenLocal[localOff]) { skipped.push({ name: name, why: "duplicate entry" }); continue; }
      seenLocal[localOff] = true;
      if (localOff + 30 > n || u32(dv, localOff) !== 0x04034b50) { bad(name, "damaged"); continue; }
      if (flag & 0x0001) { skipped.push({ name: name, why: "encrypted" }); continue; }
      var lNameLen = u16(dv, localOff + 26);
      var lExtraLen = u16(dv, localOff + 28);
      var dataStart = localOff + 30 + lNameLen + lExtraLen;
      if (dataStart + compSize > n) { bad(name, "damaged"); continue; }
      var dataEnd = dataStart + compSize, overlaps = false;
      for (var u = 0; u < used.length; u++) if (dataStart < used[u][1] && used[u][0] < dataEnd) { overlaps = true; break; }
      if (overlaps) { bad(name, "damaged"); continue; }
      if (rawSize > MAX_ENTRY || compSize > MAX_ENTRY) { bad(name, "too large"); continue; }
      used.push([dataStart, dataEnd]);
      var comp = bytes.subarray(dataStart, dataStart + compSize);
      var raw;
      if (method === 0) {
        work.n += comp.length;   // the CRC check reads every stored byte
        if (work.n > MAX_TOTAL) throw tooBig();
        raw = comp;
      }
      else if (method === 8) {
        var room = MAX_TOTAL - work.n;
        try { raw = await inflateRaw(comp, Math.min(MAX_ENTRY, room), work); }
        catch (err) {
          if (err && err.message && /decompress the zip/.test(err.message)) throw err;
          if (err && err.tooLarge && room < MAX_ENTRY) throw tooBig();
          bad(name, err && err.tooLarge ? "too large" : "damaged"); continue;
        }
      }
      else { skipped.push({ name: name, why: "unsupported compression" }); continue; }
      if (crc32(raw) !== crcWant) { bad(name, "damaged"); continue; }
      var text = decodeText(raw);
      if (looksBinary(text)) { skipped.push({ name: name, why: "not a text file" }); continue; }
      out.push({ name: name, text: text });
    }
    if (parsed < count && !out.length && !skipped.length) throw new Error("The zip looks damaged (its file list is broken). Re-export or re-zip it and try again.");
    var real = skipped.filter(function (s) { return s.why !== "not a prompt file"; });
    if (!out.length && real.length) {
      var all = function (w) { return real.every(function (s) { return s.why === w; }); };
      throw new Error(all("unsupported compression")
        ? "This zip uses a compression method the plugin can't read. Re-zip it with standard (Deflate) compression."
        : all("encrypted") ? "This zip is password-protected/encrypted — unzip it first, then import the plain files."
        : all("too large") ? "The files in this zip are too large to import (over 20 MB each)."
        : all("name too long") ? "The file names in this zip are too long to import (over " + MAX_NAME + " bytes)."
        : all("not a text file") ? "The files in this zip aren't text files — choose a PromptPort export or a zip of Markdown (.md) files."
        : "The zip looks damaged — its files couldn't be read. Re-export or re-zip it and try again.");
    }
    out.skipped = skipped;
    return out;
  }

  // One parse per ArrayBuffer: the Magic Port check and the prompt import read
  // the same file — share the result instead of inflating it twice.
  var cache = typeof WeakMap === "function" ? new WeakMap() : null;
  function read(arrayBuffer) {
    if (cache && arrayBuffer && typeof arrayBuffer === "object") {
      var hit = cache.get(arrayBuffer);
      if (hit) return hit;
      var pr = parse(arrayBuffer);
      cache.set(arrayBuffer, pr);
      pr.catch(function () {});
      return pr;
    }
    return parse(arrayBuffer);
  }

  window.PPUnzip = { read: read, looksBinary: looksBinary, decodeText: decodeText };
})();
