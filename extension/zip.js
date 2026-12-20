/*
 * zip.js  (ISOLATED world)
 *
 * Tiny, dependency-free ZIP writer. Uses the STORE method (no compression),
 * which keeps the code small and needs no external library. Good enough for a
 * handful of small markdown files. Exposes window.PPZip.make(files) where
 * files = [{ name: "objective.md", content: "..." }] and returns a Blob.
 */
(function () {
  "use strict";

  // CRC32 -------------------------------------------------------------------
  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) {
      crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xFF];
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function strBytes(str) {
    return new TextEncoder().encode(str);
  }

  // MS-DOS time/date of every entry. 0/0 is an invalid date (month 0, day 0)
  // that some unzip tools reject or show as garbage — use 1980-01-01 00:00,
  // the earliest valid DOS date (date word 0x0021), so archives stay
  // byte-identical for the same files.
  var DOS_TIME = 0x0000;
  var DOS_DATE = ((1980 - 1980) << 9) | (1 << 5) | 1;   // = 0x0021

  function u16(n) { return [n & 0xFF, (n >>> 8) & 0xFF]; }
  function u32(n) { return [n & 0xFF, (n >>> 8) & 0xFF, (n >>> 16) & 0xFF, (n >>> 24) & 0xFF]; }

  // Classic (non-ZIP64) limits: 16-bit entry count, 32-bit sizes and offsets.
  var MAX_ENTRIES = 0xFFFF;
  var MAX_U32 = 0xFFFFFFFF;
  function tooBig(what) { return new Error("Can't build the zip: " + what + " (ZIP64 isn't supported)."); }

  // Bytes of the archive make() is building for toDataUrl() — set only while
  // toDataUrl() asks for them, and cleared again straight after.
  var wantBytes = false, lastBytes = null;

  function make(files) {
    if (files.length > MAX_ENTRIES) throw tooBig("more than " + MAX_ENTRIES + " files");
    var chunks = [];        // array of Uint8Array/number[] to concat
    var central = [];
    var offset = 0;

    function push(arr) {
      chunks.push(arr);
      offset += arr.length;
    }

    files.forEach(function (f) {
      var nameBytes = strBytes(f.name);
      var dataBytes = strBytes(f.content == null ? "" : String(f.content));
      var crc = crc32(dataBytes);
      var localOffset = offset;
      if (dataBytes.length > MAX_U32 || localOffset > MAX_U32) throw tooBig("over 4 GB");

      // Local file header
      var local = [].concat(
        u32(0x04034b50),   // signature
        u16(20),           // version needed
        u16(0x0800),       // flags (bit 11 = UTF-8 filenames)
        u16(0),            // method = store
        u16(DOS_TIME), u16(DOS_DATE), // mod time, mod date
        u32(crc),
        u32(dataBytes.length), // compressed size
        u32(dataBytes.length), // uncompressed size
        u16(nameBytes.length),
        u16(0)             // extra len
      );
      push(new Uint8Array(local));
      push(nameBytes);
      push(dataBytes);

      // Central directory record (kept for the end)
      var cd = [].concat(
        u32(0x02014b50),
        u16(20),           // version made by
        u16(20),           // version needed
        u16(0x0800),       // flags (bit 11 = UTF-8 filenames)
        u16(0),            // method
        u16(DOS_TIME), u16(DOS_DATE), // time, date
        u32(crc),
        u32(dataBytes.length),
        u32(dataBytes.length),
        u16(nameBytes.length),
        u16(0),            // extra len
        u16(0),            // comment len
        u16(0),            // disk number
        u16(0),            // internal attrs
        u32(0),            // external attrs
        u32(localOffset)
      );
      central.push({ head: new Uint8Array(cd), name: nameBytes });
    });

    var cdStart = offset;
    var cdSize = 0;
    central.forEach(function (c) {
      push(c.head);
      push(c.name);
      cdSize += c.head.length + c.name.length;
    });

    if (cdStart > MAX_U32 || cdSize > MAX_U32 || cdStart + cdSize > MAX_U32) throw tooBig("over 4 GB");

    // End of central directory
    var end = [].concat(
      u32(0x06054b50),
      u16(0), u16(0),
      u16(files.length),
      u16(files.length),
      u32(cdSize),
      u32(cdStart),
      u16(0)
    );
    push(new Uint8Array(end));

    // Concatenate everything into a single Blob
    var total = 0;
    chunks.forEach(function (c) { total += c.length; });
    var out = new Uint8Array(total);
    var pos = 0;
    chunks.forEach(function (c) { out.set(c, pos); pos += c.length; });
    if (wantBytes) lastBytes = out;
    return new Blob([out], { type: "application/zip" });
  }

  // Same archive as a data: URL. Used for downloads because Chrome ignores the
  // <a download="name"> attribute on blob: URLs minted inside a content script
  // (the file would save as "download"); a data: URL keeps the real filename.
  // make() still returns a Blob for every other caller.
  function bytesOf(build, files) {
    wantBytes = true; lastBytes = null;
    try { build(files); return lastBytes; }
    finally { wantBytes = false; lastBytes = null; }
  }
  function toDataUrl(files) {
    // Via the public name so test spies see it; the real make() if a spy
    // didn't build anything.
    var bytes = bytesOf(window.PPZip.make, files) || bytesOf(make, files);
    var bin = "", CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return "data:application/zip;base64," + btoa(bin);
  }

  window.PPZip = { make: make, crc32: crc32, toDataUrl: toDataUrl };
})();
