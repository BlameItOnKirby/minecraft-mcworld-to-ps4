/*
 * Kirby's Forge Mobile — JSAV transplant engine (pure core, no I/O).
 *
 * Format proven against ~/workspace/gta-tattoos/SARC0002-tattoos-inner.bin
 * (2,588,912 B, SHA-256 528661a4…acf1a2b, the Xeno tattoo export) and the
 * extracts/plans beside it (tattoo-code-extract.md, transplant-script-plan.md,
 * engine-integration.md):
 *
 *   JSAV inner =
 *     header   16 B : "JSAV", u32le version(3), u32le codeCount(38),
 *                     u32le scriptCount(44)
 *     table    (codeCount+scriptCount) x 20 B entries, little-endian:
 *                     u32 sectionHash, u32 type(1), u32 reserved(0),
 *                     u32 offset, u32 length
 *     padding  8 zero bytes
 *     text     {"CodeSaveBlocks":[\r\n
 *                <code section JSON>,\r\n ... <last code section>
 *              ],\r\n"ScriptSaveBlocks":[\r\n
 *                <script section JSON>,\r\n ... <last script section>
 *              ]\r\n}
 *     trailer  zero padding: 2..17 bytes so total length is a multiple
 *              of 16 (jsav_padding), then zero-fill up to the original
 *              inner length on rebuild (featurelib Save.build min_len)
 *
 *   Each section payload is one compact JSON object:
 *     code:   {"$0x7a47cb05":{"$0x<sectionHash>":{ ... }}}
 *     script: {"$0x24d043f2":{"$0x<sectionHash>":{"$0x45a134ec":{ ... }}}}
 *   Table offsets/lengths address the section JSON inside the text region.
 *
 *   PlayerAppearance is code section 9653b39d:
 *     body.$0x32fe6867 = [ characterEntry, characterEntry ]
 *     characterEntry.$key            "0x072b3ff4" Remedy/Jason,
 *                                    "0xd058819f" Andy/Lucia
 *     characterEntry.$0x05d6ce7c     31 look records (map order by $key):
 *       record.$key                  record hash, e.g. worn 9d26590d,
 *                                    second 13cbed55, look 2750d0b2,
 *                                    base look 3db5f65a, saved slots
 *       record.$0xfb5bb20d           kit list:
 *         { $0x65121749:{$data:"0x<kitHash>"},
 *           $0x3eaddcd7:{$data:"0x<stateHash>"} }   (BASE = 44e21c90)
 *       record.$0xce95106e           {$data:"0x<labelHash>"}; non-zero label
 *                                    marks a saved-outfit slot record
 *                                    (Remedy 10 labelled, Andy 6, in the
 *                                    tattoo export — matches 10/10, 6/10)
 *     characterEntry.$0x6a7e136d     active pointer {$data:"0x9d26590d"}
 *     characterEntry.$0x8272bc03     last pointer   {$data:"0x9d26590d"}
 *     characterEntry.$0xcabbe057     render cache list; entry.$0x65121749 is
 *                                    the kit, entry.$0xb53667be its category.
 *                                    Cache POSITION matters: chain 3d959fb4
 *                                    must sit at idx6 (proven base); the Xeno
 *                                    export moved it to idx1. Game resave
 *                                    keeps cache idx0-22, strips idx23+.
 *
 * Core law (transplant-script-plan.md): the Xeno export is a SOURCE ONLY,
 * never the save. This module therefore has no "use source as base" path:
 * transplant() takes a proven base + a source + an explicit kit allowlist,
 * copies only those kits (and their verbatim cache entries) into named
 * target records of the base, then audits the result against the base.
 * Anything not selected is not transplanted. There is no take-everything
 * mode, no invented ownership rows, no invented states/equipped flags.
 *
 * Byte-exactness: sections other than PlayerAppearance are copied as raw
 * bytes and never re-serialized (other sections contain u64 JSON numbers
 * that JS doubles cannot represent). PlayerAppearance is parsed with a
 * lexeme-preserving JSON parser (RawNumber for numbers, JObject for
 * objects — the section contains duplicate keys that a plain JS object
 * would collapse) so floats like 0.0 / 0.000000, large integers, key
 * order, and duplicate keys round-trip exactly. parse+serialize of an
 * untouched inner, and parse+re-serialize of PlayerAppearance alone, are
 * byte-identical; the test suite proves both on the tattoo inner.
 *
 * Runs in WKWebView (classic script, window.KirbysForgeEngine) and Node
 * (CommonJS require). No dependencies. SHA-256 via SubtleCrypto when
 * available, with a pure-JS fallback (also used synchronously).
 */
(function (global) {
  'use strict';

  /* ---------------- constants (hashes are opaque 8-hex strings) -------- */

  var FIELD = {
    characters: '$0x32fe6867',
    records: '$0x05d6ce7c',
    kits: '$0xfb5bb20d',
    kit: '$0x65121749',
    state: '$0x3eaddcd7',
    label: '$0xce95106e',
    activePointer: '$0x6a7e136d',
    lastPointer: '$0x8272bc03',
    cache: '$0xcabbe057',
    category: '$0xb53667be'
  };

  var SECTION = {
    playerAppearance: '9653b39d',
    companion: '20c37cf5'
  };

  var CHARACTER = {
    remedy: '072b3ff4',
    andy: 'd058819f'
  };

  var RECORD = {
    worn: '9d26590d',
    second: '13cbed55',
    look: '2750d0b2',
    base: '3db5f65a'
  };

  var BASE_STATE = '44e21c90';
  var CHAIN_KIT = '3d959fb4';
  var CHAIN_CACHE_INDEX = 6;
  var CACHE_PREFIX_KEEP = 23; // game resave keeps idx0..22, strips idx23+

  // Six keeper tattoo kits, order as appended in the source records
  // (tattoo-code-extract.md). Categories for the three kits that have no
  // cache entry in the tattoo export come from that extract; the other
  // three are also readable from their cache entries. 225c0cbf/f0150f91
  // categories are engine-unlabeled (0586 vs 4152 not provable from the
  // save) — recorded here only so same-category replacement can see them.
  var TATTOO_KEEPERS = [
    '225c0cbf', '598b2a1e', '5f588746', '9eb3dfdb', 'fecb8838', 'f0150f91'
  ];
  var KNOWN_CATEGORY = {
    '225c0cbf': 'f1ba7686',
    '598b2a1e': '0d1f1b4d',
    '5f588746': '089b9d09',
    '9eb3dfdb': '2e3ff261',
    'fecb8838': '69dabb8b',
    'f0150f91': '1f1e163b',
    '3d959fb4': '284f1925' // chain; necklace slot a94cdcc3 in plan notes
  };

  // Hair must never land in Andy's second record (darkening lesson).
  // Category 864b03ae is Remedy's hairstyle 332bb5d4 cache category;
  // kit hashes are the documented Andy hairstyles.
  var HAIR_CATEGORY = '864b03ae';
  var HAIR_KITS = { '332bb5d4': 1, '8224530f': 1, '2f40c786': 1 };

  // Andy pale-baseline identity kits (plan §7.2). Presence is audited in
  // the look/base records; the Xeno export replaced hands/feet and
  // dropped the makeup cache, which this catches.
  var ANDY_PALE = {
    head: '66e4bb62', hands: '0e906361', feet: '322b75c7',
    complexion: '3f39c350', makeup: ['8d8ecee5', '9f50f269'],
    decals: ['080a2493', '37f87109'], overlay: '1b9fbcda'
  };
  var ANDY_CACHE_TAIL = ['bc6fec64', '3f39c350', '8d8ecee5', '9f50f269'];

  /* ---------------- small helpers -------------------------------------- */

  function fail(msg) { throw new Error('[engine] ' + msg); }

  function normHash(h, what) {
    if (typeof h !== 'string') fail((what || 'hash') + ' must be a string');
    var s = h.toLowerCase().replace(/^0x/, '').replace(/^\$0x/, '');
    if (!/^[0-9a-f]{8}$/.test(s)) fail('bad ' + (what || 'hash') + ': ' + h);
    return s;
  }
  function dataHash(node) { // {$data:"0x........"} -> "........" or null
    var data = getField(node, '$data');
    if (typeof data !== 'string') return null;
    var m = /^0x([0-9a-fA-F]{8})$/.exec(data);
    return m ? m[1].toLowerCase() : null;
  }
  function keyHash(node) { // {$key:"0x........"} -> "........" or null
    var key = getField(node, '$key');
    if (typeof key !== 'string') return null;
    var m = /^0x([0-9a-fA-F]{8})$/.exec(key);
    return m ? m[1].toLowerCase() : null;
  }

  function toBytes(input, what) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView && ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    fail((what || 'input') + ' must be Uint8Array/ArrayBuffer');
  }
  function bytesEqual(a, b) {
    a = toBytes(a); b = toBytes(b);
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function firstDiff(a, b) {
    var n = Math.min(a.length, b.length);
    for (var i = 0; i < n; i++) if (a[i] !== b[i]) return i;
    return a.length === b.length ? -1 : n;
  }

  var textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  var textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;
  function encodeText(s) {
    if (textEncoder) return textEncoder.encode(s);
    var out = new Uint8Array(s.length); // save text is ASCII (verified)
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c > 0x7f) fail('non-ASCII text without TextEncoder');
      out[i] = c;
    }
    return out;
  }
  function decodeText(bytes) {
    if (textDecoder) return textDecoder.decode(bytes);
    var s = '';
    for (var i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return s;
  }

  /* ---------------- SHA-256: SubtleCrypto, pure-JS fallback ------------ */

  var SHA_K = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
  ];
  function sha256Pure(bytes) {
    bytes = toBytes(bytes);
    var H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,
             0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    var bitLenHi = Math.floor(bytes.length / 0x20000000);
    var bitLenLo = (bytes.length << 3) >>> 0;
    var padded = new Uint8Array((((bytes.length + 9 + 63) >> 6) << 6));
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    var dv = new DataView(padded.buffer);
    dv.setUint32(padded.length - 8, bitLenHi >>> 0);
    dv.setUint32(padded.length - 4, bitLenLo);
    var w = new Uint32Array(64);
    function rr(x, n) { return (x >>> n) | (x << (32 - n)); }
    for (var off = 0; off < padded.length; off += 64) {
      var t;
      for (t = 0; t < 16; t++) w[t] = dv.getUint32(off + t * 4);
      for (t = 16; t < 64; t++) {
        var s0 = rr(w[t-15],7) ^ rr(w[t-15],18) ^ (w[t-15] >>> 3);
        var s1 = rr(w[t-2],17) ^ rr(w[t-2],19) ^ (w[t-2] >>> 10);
        w[t] = (w[t-16] + s0 + w[t-7] + s1) | 0;
      }
      var a=H[0],b=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],h=H[7];
      for (t = 0; t < 64; t++) {
        var S1 = rr(e,6) ^ rr(e,11) ^ rr(e,25);
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + SHA_K[t] + w[t]) | 0;
        var S0 = rr(a,2) ^ rr(a,13) ^ rr(a,22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) | 0;
        h=g; g=f; f=e; e=(d+t1)|0; d=c; c=b; b=a; a=(t1+t2)|0;
      }
      H[0]=(H[0]+a)|0; H[1]=(H[1]+b)|0; H[2]=(H[2]+c)|0; H[3]=(H[3]+d)|0;
      H[4]=(H[4]+e)|0; H[5]=(H[5]+f)|0; H[6]=(H[6]+g)|0; H[7]=(H[7]+h)|0;
    }
    return H.map(function (x) {
      return ('0000000' + (x >>> 0).toString(16)).slice(-8);
    }).join('');
  }
  function sha256HexSync(bytes) { return sha256Pure(bytes); }
  function sha256Hex(bytes) {
    bytes = toBytes(bytes);
    var subtle = global.crypto && global.crypto.subtle;
    if (subtle && subtle.digest) {
      // Copy into a fresh ArrayBuffer: some WebKit builds reject views
      // over a larger buffer for digest().
      var copy = new Uint8Array(bytes.length);
      copy.set(bytes);
      return subtle.digest('SHA-256', copy.buffer).then(function (buf) {
        return Array.prototype.map.call(new Uint8Array(buf), function (x) {
          return ('0' + x.toString(16)).slice(-2);
        }).join('');
      }, function () { return sha256Pure(bytes); });
    }
    return Promise.resolve(sha256Pure(bytes));
  }

  /* ------------- lexeme-preserving JSON (PlayerAppearance only) -------- */
  // Numbers keep their exact source text: 0.0 stays 0.0, 0.000000 stays
  // 0.000000, u64 integers stay exact. Objects keep insertion order
  // (all save keys are non-numeric strings, so JS ordering is stable).

  function RawNumber(raw) { this.raw = raw; }
  Object.defineProperty(RawNumber.prototype, 'value', {
    get: function () { return Number(this.raw); }
  });

  // PlayerAppearance contains objects with DUPLICATE keys (20 objects in
  // the tattoo export, e.g. repeated $0x063fa3f2 component entries).
  // A plain JS object would collapse them and shrink the section on
  // re-serialize, so parsed objects are JObject: ordered [key, value]
  // entries, duplicates preserved. getField is last-wins, matching
  // JSON.parse semantics for the (unique) fields this engine reads.
  function JObject(entries) { this.entries = entries || []; }
  JObject.prototype.get = function (key) {
    var found;
    for (var i = 0; i < this.entries.length; i++) {
      if (this.entries[i][0] === key) found = this.entries[i][1];
    }
    return found;
  };
  JObject.prototype.set = function (key, value) {
    for (var i = 0; i < this.entries.length; i++) {
      if (this.entries[i][0] === key) { this.entries[i][1] = value; return; }
    }
    this.entries.push([key, value]);
  };
  JObject.prototype.has = function (key) {
    return this.entries.some(function (e) { return e[0] === key; });
  };
  JObject.prototype.keys = function () {
    return this.entries.map(function (e) { return e[0]; });
  };
  function getField(node, key) {
    if (!node || typeof node !== 'object') return undefined;
    return node instanceof JObject ? node.get(key) : node[key];
  }
  function setField(node, key, value) {
    if (node instanceof JObject) node.set(key, value);
    else node[key] = value;
  }

  function parseJsonPreserving(text) {
    var i = 0, n = text.length;
    function err(msg) { fail('JSON parse at ' + i + ': ' + msg); }
    function ws() {
      while (i < n) {
        var c = text.charCodeAt(i);
        if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
        else break;
      }
    }
    function parseValue() {
      ws();
      if (i >= n) err('unexpected end');
      var c = text[i];
      if (c === '{') return parseObject();
      if (c === '[') return parseArray();
      if (c === '"') return parseString();
      if (c === 't') { expect('true'); return true; }
      if (c === 'f') { expect('false'); return false; }
      if (c === 'n') { expect('null'); return null; }
      return parseNumber();
    }
    function expect(lit) {
      if (text.substr(i, lit.length) !== lit) err('expected ' + lit);
      i += lit.length;
    }
    function parseObject() {
      var obj = new JObject();
      i++; ws();
      if (text[i] === '}') { i++; return obj; }
      for (;;) {
        ws();
        if (text[i] !== '"') err('expected object key');
        var k = parseString();
        ws();
        if (text[i] !== ':') err('expected :');
        i++;
        obj.entries.push([k, parseValue()]);
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return obj; }
        err('expected , or }');
      }
    }
    function parseArray() {
      var arr = [];
      i++; ws();
      if (text[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(parseValue());
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return arr; }
        err('expected , or ]');
      }
    }
    function parseString() {
      var start = i;
      i++;
      while (i < n) {
        var c = text[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '"') {
          i++;
          return JSON.parse(text.slice(start, i));
        }
        i++;
      }
      err('unterminated string');
    }
    function parseNumber() {
      var start = i;
      if (text[i] === '-') i++;
      while (i < n && '0123456789.eE+-'.indexOf(text[i]) >= 0) i++;
      var raw = text.slice(start, i);
      if (!/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(raw)) {
        err('bad number ' + raw);
      }
      return new RawNumber(raw);
    }
    var v = parseValue();
    ws();
    if (i !== n) err('trailing data');
    return v;
  }

  function stringifyPreserving(v) {
    if (v === null) return 'null';
    if (v instanceof RawNumber) return v.raw;
    var t = typeof v;
    if (t === 'string') return JSON.stringify(v);
    if (t === 'boolean') return v ? 'true' : 'false';
    if (t === 'number') {
      if (!isFinite(v)) fail('cannot serialize non-finite number');
      return String(v);
    }
    if (Array.isArray(v)) {
      return '[' + v.map(stringifyPreserving).join(',') + ']';
    }
    if (v instanceof JObject) {
      return '{' + v.entries.map(function (e) {
        return JSON.stringify(e[0]) + ':' + stringifyPreserving(e[1]);
      }).join(',') + '}';
    }
    if (t === 'object') {
      var parts = [];
      for (var k in v) {
        if (Object.prototype.hasOwnProperty.call(v, k)) {
          parts.push(JSON.stringify(k) + ':' + stringifyPreserving(v[k]));
        }
      }
      return '{' + parts.join(',') + '}';
    }
    fail('cannot serialize ' + t);
  }
  function cloneJson(v) { return parseJsonPreserving(stringifyPreserving(v)); }
  function jsonEqual(a, b) { return stringifyPreserving(a) === stringifyPreserving(b); }

  /* ---------------- JSAV container ------------------------------------- */

  var CODE_PREFIX = '{"CodeSaveBlocks":[\r\n';
  var SCRIPT_SEP = '],\r\n"ScriptSaveBlocks":[\r\n';
  var TEXT_SUFFIX = ']\r\n}';
  var SEP = ',\r\n';

  function parseInner(input) {
    var bytes = toBytes(input, 'inner');
    if (bytes.length < 16) fail('inner too small (' + bytes.length + ' B)');
    if (decodeText(bytes.subarray(0, 4)) !== 'JSAV') {
      fail('not a JSAV inner (magic ' +
        JSON.stringify(decodeText(bytes.subarray(0, 4))) + ')');
    }
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var version = dv.getUint32(4, true);
    var codeCount = dv.getUint32(8, true);
    var scriptCount = dv.getUint32(12, true);
    var count = codeCount + scriptCount;
    if (count === 0 || count > 4096) fail('implausible section count ' + count);
    var tableEnd = 16 + count * 20;
    if (tableEnd + 8 > bytes.length) fail('section table overruns file');

    var sections = [];
    for (var idx = 0; idx < count; idx++) {
      var o = 16 + idx * 20;
      var hash = ('0000000' + dv.getUint32(o, true).toString(16)).slice(-8);
      sections.push({
        index: idx,
        hash: hash,
        kind: idx < codeCount ? 'code' : 'script',
        type: dv.getUint32(o + 4, true),
        reserved: dv.getUint32(o + 8, true),
        offset: dv.getUint32(o + 12, true),
        length: dv.getUint32(o + 16, true),
        bytes: null
      });
    }
    for (var p = 0; p < 8; p++) {
      if (bytes[tableEnd + p] !== 0) fail('non-zero padding after section table');
    }
    // Validate the canonical text layout exactly; refuse anything else
    // rather than guess (a layout we do not understand is not rebuilt).
    var pos = tableEnd + 8;
    function expectText(s, what) {
      var enc = encodeText(s);
      if (!bytesEqual(bytes.subarray(pos, pos + enc.length), enc)) {
        fail('unexpected bytes at ' + pos + ' (expected ' + what + ')');
      }
      pos += enc.length;
    }
    expectText(CODE_PREFIX, 'CodeSaveBlocks prefix');
    sections.forEach(function (sec, i) {
      if (i === codeCount) expectText(SCRIPT_SEP, 'ScriptSaveBlocks separator');
      else if (i > 0) expectText(SEP, 'section separator');
      if (sec.offset !== pos) {
        fail('section ' + sec.hash + ' table offset ' + sec.offset +
             ' != layout offset ' + pos);
      }
      if (pos + sec.length > bytes.length) {
        fail('section ' + sec.hash + ' overruns file');
      }
      sec.bytes = bytes.slice(pos, pos + sec.length); // copy, never alias
      pos += sec.length;
    });
    expectText(TEXT_SUFFIX, 'text suffix');
    if (bytes.length - pos < 2 || bytes.length % 16 !== 0) {
      fail('trailer is ' + (bytes.length - pos) + ' B and total length ' +
           bytes.length + ' is not 16-aligned zero padding');
    }
    for (var q = pos; q < bytes.length; q++) {
      if (bytes[q] !== 0) fail('non-zero trailer byte at ' + q);
    }
    var seen = {};
    sections.forEach(function (sec) {
      if (seen[sec.hash]) fail('duplicate section hash ' + sec.hash);
      seen[sec.hash] = sec;
    });
    return {
      version: version,
      codeCount: codeCount,
      scriptCount: scriptCount,
      sections: sections,
      byteLength: bytes.length
    };
  }

  function serializeInner(save) {
    var sections = save.sections;
    var codeCount = sections.filter(function (s) { return s.kind === 'code'; }).length;
    var scriptCount = sections.length - codeCount;
    // Kinds must stay grouped code-then-script, as in every real inner.
    sections.forEach(function (s, i) {
      var want = i < codeCount ? 'code' : 'script';
      if (s.kind !== want) fail('section kinds out of order at index ' + i);
    });
    var headerLen = 16 + sections.length * 20 + 8;
    var offsets = [], pos = headerLen + CODE_PREFIX.length;
    sections.forEach(function (sec, i) {
      if (i === codeCount) pos += SCRIPT_SEP.length;
      else if (i > 0) pos += SEP.length;
      offsets.push(pos);
      pos += sec.bytes.length;
    });
    var bodyEnd = pos + TEXT_SUFFIX.length;
    // jsav_padding: 2..17 zero bytes, total a multiple of 16; then
    // zero-fill up to the original length (Save.build min_len), so a
    // transplant that shrinks PlayerAppearance never shrinks the inner.
    var padding = 2 + ((-(bodyEnd + 2)) % 16 + 16) % 16;
    var total = Math.max(bodyEnd + padding, save.byteLength || 0);
    var out = new Uint8Array(total);
    var dv = new DataView(out.buffer);
    out.set(encodeText('JSAV'), 0);
    dv.setUint32(4, save.version, true);
    dv.setUint32(8, codeCount, true);
    dv.setUint32(12, scriptCount, true);
    sections.forEach(function (sec, i) {
      var o = 16 + i * 20;
      dv.setUint32(o, parseInt(sec.hash, 16) >>> 0, true);
      dv.setUint32(o + 4, sec.type, true);
      dv.setUint32(o + 8, sec.reserved, true);
      dv.setUint32(o + 12, offsets[i], true);
      dv.setUint32(o + 16, sec.bytes.length, true);
    });
    var p = headerLen;
    function putText(s) { var e = encodeText(s); out.set(e, p); p += e.length; }
    putText(CODE_PREFIX);
    sections.forEach(function (sec, i) {
      if (i === codeCount) putText(SCRIPT_SEP);
      else if (i > 0) putText(SEP);
      out.set(sec.bytes, p);
      p += sec.bytes.length;
    });
    putText(TEXT_SUFFIX);
    // trailing padding/fill bytes already zero
    return out;
  }

  function getSection(save, hash) {
    hash = normHash(hash, 'section hash');
    for (var i = 0; i < save.sections.length; i++) {
      if (save.sections[i].hash === hash) return save.sections[i];
    }
    return null;
  }
  function cloneSave(save) {
    return {
      version: save.version,
      codeCount: save.codeCount,
      scriptCount: save.scriptCount,
      byteLength: save.byteLength,
      sections: save.sections.map(function (s) {
        return {
          index: s.index, hash: s.hash, kind: s.kind, type: s.type,
          reserved: s.reserved, offset: s.offset, length: s.length,
          bytes: s.bytes.slice()
        };
      })
    };
  }

  /* ---------------- PlayerAppearance model ----------------------------- */

  function parsePlayerAppearance(save) {
    var sec = getSection(save, SECTION.playerAppearance);
    if (!sec) fail('PlayerAppearance section ' + SECTION.playerAppearance + ' missing');
    var root = parseJsonPreserving(decodeText(sec.bytes));
    var wrapperKeys = root.keys();
    if (wrapperKeys.length !== 1) fail('PlayerAppearance wrapper malformed');
    var inner = getField(root, wrapperKeys[0]);
    var body = inner && getField(inner, '$0x' + SECTION.playerAppearance);
    if (!body || !Array.isArray(getField(body, FIELD.characters))) {
      fail('PlayerAppearance body / character list missing');
    }
    return { root: root, wrapperKey: wrapperKeys[0], body: body, section: sec };
  }
  function setPlayerAppearance(save, pa) {
    var sec = getSection(save, SECTION.playerAppearance);
    if (!sec) fail('PlayerAppearance section missing');
    sec.bytes = encodeText(stringifyPreserving(pa.root));
    sec.length = sec.bytes.length;
  }

  function characterHash(nameOrHash) {
    if (CHARACTER[nameOrHash]) return CHARACTER[nameOrHash];
    return normHash(nameOrHash, 'character');
  }
  function characterName(hash) {
    for (var k in CHARACTER) if (CHARACTER[k] === hash) return k;
    return hash;
  }
  function getCharacter(pa, nameOrHash) {
    var hash = characterHash(nameOrHash);
    var list = getField(pa.body, FIELD.characters);
    for (var i = 0; i < list.length; i++) {
      if (keyHash(list[i]) === hash) return list[i];
    }
    fail('character entry ' + hash + ' not found');
  }
  function recordsOf(character) {
    var recs = getField(character, FIELD.records);
    if (!Array.isArray(recs)) fail('character record list missing');
    return recs;
  }
  function getRecord(character, recordHash) {
    recordHash = normHash(recordHash, 'record hash');
    var recs = recordsOf(character);
    for (var i = 0; i < recs.length; i++) {
      if (keyHash(recs[i]) === recordHash) return recs[i];
    }
    return null;
  }
  function kitList(record) {
    return (getField(record, FIELD.kits) || []).map(function (entry, i) {
      return {
        index: i,
        kit: dataHash(getField(entry, FIELD.kit)),
        state: dataHash(getField(entry, FIELD.state)),
        entry: entry
      };
    });
  }
  function cacheList(character) {
    return (getField(character, FIELD.cache) || []).map(function (entry, i) {
      return {
        index: i,
        kit: dataHash(getField(entry, FIELD.kit)),
        category: dataHash(getField(entry, FIELD.category)),
        entry: entry
      };
    });
  }
  // Saved-outfit slots = records carrying a non-zero label. NOTE: this is
  // the labelled-record set in record order; the game's slot NUMBERING
  // (outfits.read order in the Python engine, incl. the hidden slot) is
  // not derivable from this section alone, so slots are addressed by
  // record hash, never by an invented number.
  function savedSlots(character) {
    return recordsOf(character)
      .filter(function (r) {
        var label = dataHash(getField(r, FIELD.label));
        return label && label !== '00000000';
      })
      .map(function (r) {
        return {
          record: keyHash(r),
          label: dataHash(getField(r, FIELD.label)),
          kits: kitList(r).map(function (k) { return k.kit; })
        };
      });
  }
  function pointers(character) {
    return {
      active: dataHash(getField(character, FIELD.activePointer)),
      last: dataHash(getField(character, FIELD.lastPointer))
    };
  }
  function categoryMap(paList, overrides) {
    var map = {};
    Object.keys(KNOWN_CATEGORY).forEach(function (k) { map[k] = KNOWN_CATEGORY[k]; });
    paList.forEach(function (pa) {
      getField(pa.body, FIELD.characters).forEach(function (ch) {
        cacheList(ch).forEach(function (c) {
          if (!c.kit || !c.category || c.kit === '00000000') return;
          if (map[c.kit] && map[c.kit] !== c.category) {
            fail('conflicting categories for kit ' + c.kit + ': ' +
                 map[c.kit] + ' vs ' + c.category);
          }
          map[c.kit] = c.category;
        });
      });
    });
    if (overrides) {
      Object.keys(overrides).forEach(function (k) {
        map[normHash(k, 'kit')] = normHash(overrides[k], 'category');
      });
    }
    return map;
  }

  /* ---------------- audit ---------------------------------------------- */

  function check(id, status, detail) {
    return { id: id, status: status, detail: detail };
  }
  function summarize(checks) {
    var s = { pass: 0, warn: 0, fail: 0 };
    checks.forEach(function (c) { s[c.status]++; });
    return s;
  }

  // Standalone audit of one inner against the proven invariants. This is
  // deliberately strict: the Xeno tattoo export FAILS it (chain idx1,
  // Andy pale identity gone, makeup cache tail broken), which is exactly
  // why that file must never be uploaded whole.
  function auditInner(input, opts) {
    opts = opts || {};
    var save = input && input.sections ? input : parseInner(input);
    var checks = [];
    var total = save.sections.length;
    checks.push(check('sections', total === 82 ? 'pass' : 'warn',
      total + ' sections (' + save.codeCount + ' code + ' +
      save.scriptCount + ' script)' +
      (total === 82 ? '' : '; current saves have 82')));
    var paSec = getSection(save, SECTION.playerAppearance);
    checks.push(check('player-appearance', paSec ? 'pass' : 'fail',
      paSec ? 'section 9653b39d at index ' + paSec.index + ', ' +
              paSec.bytes.length + ' B'
            : 'section 9653b39d missing'));
    if (!paSec) return { ok: false, checks: checks, summary: summarize(checks) };

    var pa = parsePlayerAppearance(save);
    var chars = getField(pa.body, FIELD.characters);
    checks.push(check('characters', chars.length === 2 ? 'pass' : 'fail',
      chars.map(function (c) { return keyHash(c); }).join(', ')));

    var cat = categoryMap([pa], opts.categoryByKit);
    chars.forEach(function (ch) {
      var name = characterName(keyHash(ch));
      var recs = recordsOf(ch);
      checks.push(check(name + '-records', recs.length === 31 ? 'pass' : 'warn',
        recs.length + ' records'));
      var ptr = pointers(ch);
      checks.push(check(name + '-pointer',
        ptr.active === RECORD.worn ? 'pass' : 'warn',
        'active ' + ptr.active + ', last ' + ptr.last +
        (ptr.active === RECORD.worn ? ' (worn)' :
          ' (not worn 9d26590d — game resave can do this; a transplant must not)')));
      // duplicate kit / duplicate known category inside any record
      var dupProblems = [];
      recs.forEach(function (r) {
        var kits = kitList(r), seenKit = {}, seenCat = {};
        kits.forEach(function (k) {
          if (seenKit[k.kit]) dupProblems.push(keyHash(r) + ' kit ' + k.kit + ' x2');
          seenKit[k.kit] = 1;
          var c = cat[k.kit];
          if (c) {
            if (seenCat[c]) {
              dupProblems.push(keyHash(r) + ' category ' + c +
                ' (' + seenCat[c] + ' + ' + k.kit + ')');
            }
            seenCat[c] = k.kit;
          }
        });
      });
      checks.push(check(name + '-no-duplicate-slot',
        dupProblems.length ? 'fail' : 'pass',
        dupProblems.length ? dupProblems.join('; ')
                           : 'no duplicate kit/category in any record'));
      // cache budget + zero terminator
      var cache = cacheList(ch);
      var over = cache.filter(function (c) { return c.index >= CACHE_PREFIX_KEEP; });
      checks.push(check(name + '-cache-budget',
        over.length ? 'warn' : 'pass',
        cache.length + ' cache entries; idx' + CACHE_PREFIX_KEEP + '+ stripped ' +
        'on game resave: ' +
        (over.length ? over.map(function (c) {
          return 'idx' + c.index + ' ' + c.kit;
        }).join(', ') : 'none')));
      var zeros = cache.filter(function (c) { return c.kit === '00000000'; });
      if (name === 'andy') {
        checks.push(check('andy-cache-no-zero',
          zeros.length ? 'warn' : 'pass',
          zeros.length ? 'zero cache entry at idx' + zeros[0].index +
                         ' (pale baseline has none)'
                       : 'no zero cache entry'));
      } else if (zeros.length) {
        var zeroOk = zeros.length === 1 &&
                     zeros[0].index === cache.length - 1;
        checks.push(check(name + '-cache-zero-last', zeroOk ? 'pass' : 'fail',
          zeros.length + ' zero entr' + (zeros.length === 1 ? 'y' : 'ies') +
          ' at idx' + zeros.map(function (z) { return z.index; }).join(',') +
          ' of ' + cache.length));
      }
    });

    // Chain cache position (Remedy).
    var remedy = getCharacter(pa, 'remedy');
    var chainIdx = -1;
    cacheList(remedy).forEach(function (c) {
      if (c.kit === CHAIN_KIT) chainIdx = c.index;
    });
    checks.push(check('chain-cache-idx6',
      chainIdx === CHAIN_CACHE_INDEX ? 'pass' : 'fail',
      chainIdx < 0 ? 'chain ' + CHAIN_KIT + ' not in Remedy render cache'
                   : 'chain ' + CHAIN_KIT + ' at cache idx' + chainIdx +
                     (chainIdx === CHAIN_CACHE_INDEX ? '' : ', must be idx6')));

    // Andy pale identity + cache tail.
    var andy = getCharacter(pa, 'andy');
    function kitsIn(ch, recordHash) {
      var r = getRecord(ch, recordHash);
      return r ? kitList(r).map(function (k) { return k.kit; }) : [];
    }
    var andyLook = kitsIn(andy, RECORD.look).concat(kitsIn(andy, RECORD.base));
    var paleWant = [ANDY_PALE.head, ANDY_PALE.hands, ANDY_PALE.feet,
                    ANDY_PALE.complexion, ANDY_PALE.overlay]
      .concat(ANDY_PALE.makeup, ANDY_PALE.decals);
    var paleMissing = paleWant.filter(function (k) {
      return andyLook.indexOf(k) < 0;
    });
    checks.push(check('andy-pale-identity',
      paleMissing.length ? 'fail' : 'pass',
      paleMissing.length
        ? 'missing from look/base records: ' + paleMissing.join(', ')
        : 'head/hands/feet/complexion/double-makeup/decals/overlay present'));
    var andyCacheKits = cacheList(andy).map(function (c) { return c.kit; });
    var tailAt = -1;
    for (var i = 0; i + ANDY_CACHE_TAIL.length <= andyCacheKits.length; i++) {
      if (ANDY_CACHE_TAIL.every(function (k, j) {
        return andyCacheKits[i + j] === k;
      })) tailAt = i;
    }
    checks.push(check('andy-cache-tail-adjacency',
      tailAt >= 0 ? 'pass' : 'fail',
      tailAt >= 0
        ? 'bc6fec64->3f39c350->8d8ecee5->9f50f269 at idx' + tailAt +
          '..' + (tailAt + 3)
        : 'bc6fec64->complexion->makeup->makeup adjacency not found ' +
          '(cache tail: ' + andyCacheKits.slice(-5).join(', ') + ')'));

    var summary = summarize(checks);
    return { ok: summary.fail === 0, checks: checks, summary: summary };
  }

  /* ---------------- transplant ----------------------------------------- */

  function resolveTargets(character, targets) {
    if (!targets || !targets.length) targets = ['worn', 'second'];
    var saved = {};
    savedSlots(character).forEach(function (s) { saved[s.record] = s; });
    return targets.map(function (t) {
      if (t === 'worn' || t === 'second' || t === 'look' || t === 'base') {
        return { name: t, record: RECORD[t] };
      }
      var m = /^saved:([0-9a-fA-F]{8})$/.exec(t) ||
              /^record:([0-9a-fA-F]{8})$/.exec(t);
      if (m) {
        var hash = m[1].toLowerCase();
        if (hash === RECORD.worn) return { name: 'worn', record: hash };
        if (hash === RECORD.second) return { name: 'second', record: hash };
        if (hash === RECORD.look) return { name: 'look', record: hash };
        if (hash === RECORD.base) return { name: 'base', record: hash };
        if (saved[hash]) return { name: 'saved:' + hash, record: hash };
        fail('target record ' + hash + ' is not worn/second/look/base ' +
             'or a labelled saved slot in the base — refusing to widen targets');
      }
      fail('unknown target ' + JSON.stringify(t) +
           ' (use worn, second, look, base, saved:<recordHash>)');
    });
  }

  function findSourceKit(sourceChar, kit, preferredRecord, wantedState) {
    // Exact kit object (kit+state) cloned from the source. Prefer the
    // same record the kit is landing in; require an explicit state if
    // the source carries the kit in more than one state.
    var found = [];
    recordsOf(sourceChar).forEach(function (r) {
      kitList(r).forEach(function (k) {
        if (k.kit === kit) {
          found.push({ record: keyHash(r), state: k.state, entry: k.entry });
        }
      });
    });
    if (!found.length) return null;
    if (wantedState) {
      found = found.filter(function (f) { return f.state === wantedState; });
      if (!found.length) {
        fail('kit ' + kit + ' not in source with state ' + wantedState);
      }
    } else {
      var states = {};
      found.forEach(function (f) { states[f.state] = 1; });
      if (Object.keys(states).length > 1) {
        fail('kit ' + kit + ' has multiple states in source (' +
             Object.keys(states).join(', ') +
             '); name one via kitStates');
      }
    }
    var pick = found.filter(function (f) {
      return f.record === preferredRecord;
    })[0] || found[0];
    return { entry: cloneJson(pick.entry), state: pick.state, fromRecord: pick.record };
  }

  /*
   * transplant(baseBytes, sourceBytes, selection)
   * selection = {
   *   character: 'remedy'|'andy'|<entryHash>   (required, no default)
   *   kits: [kitHash, ...]                    (required allowlist)
   *   kitStates: {kitHash: stateHash}         (only if source is ambiguous)
   *   targets: ['worn','second','look','base','saved:<recordHash>']
   *                                           (default worn+second)
   *   removeKits: [kitHash, ...]              (explicit removals, targets only)
   *   cache: 'auto'|'none'|'require'          (default 'auto')
   *   allowCacheOverflow: bool  (typed ack: new cache entries at idx23+)
   *   allowWornOnly: [kitHash]  (per-kit exception to worn=>second)
   *   allowChainNotIdx6: bool   (explicit; default refuses a Remedy base
   *                              whose chain cache is not already idx6)
   *   categoryByKit: {kitHash: categoryHash}  (data-bundle overrides)
   *   expectedBaseSha256: hex   (pinned proven base; mismatch aborts)
   * }
   * Returns { bytes, report }. Throws (no bytes) on any safeguard or
   * audit failure. Source is only ever read.
   */
  function transplant(baseInput, sourceInput, selection) {
    selection = selection || {};
    if (!selection.character) {
      fail('selection.character is required (no default, no accidental both)');
    }
    var charHash = characterHash(selection.character);
    var charName = characterName(charHash);
    var kits = (selection.kits || []).map(function (k) {
      return normHash(k, 'kit');
    });
    if (!kits.length) fail('selection.kits allowlist is empty — nothing selected');
    if (new Set(kits).size !== kits.length) fail('duplicate kit in allowlist');
    var removeKits = (selection.removeKits || []).map(function (k) {
      return normHash(k, 'remove kit');
    });
    removeKits.forEach(function (k) {
      if (kits.indexOf(k) >= 0) fail('kit ' + k + ' both selected and removed');
    });
    var cacheMode = selection.cache || 'auto';
    if (['auto', 'none', 'require'].indexOf(cacheMode) < 0) {
      fail('cache mode must be auto|none|require');
    }

    var baseBytes = toBytes(baseInput, 'base');
    var sourceBytes = toBytes(sourceInput, 'source');
    var baseSha = sha256HexSync(baseBytes);
    var sourceSha = sha256HexSync(sourceBytes);
    if (baseSha === sourceSha) {
      fail('source equals base (sha256 ' + baseSha +
           ') — nothing to extract; did you download the export?');
    }
    if (selection.expectedBaseSha256 &&
        selection.expectedBaseSha256.toLowerCase() !== baseSha) {
      fail('base hash mismatch: expected pinned ' +
           selection.expectedBaseSha256.toLowerCase() + ', got ' + baseSha);
    }

    var baseSave = parseInner(baseBytes);
    var sourceSave = parseInner(sourceBytes);
    if (baseSave.sections.length !== sourceSave.sections.length) {
      fail('section count differs base ' + baseSave.sections.length +
           ' vs source ' + sourceSave.sections.length);
    }
    var outSave = cloneSave(baseSave);
    var basePa = parsePlayerAppearance(baseSave);
    var sourcePa = parsePlayerAppearance(sourceSave);
    var outPa = parsePlayerAppearance(outSave);
    var baseChar = getCharacter(basePa, charHash);
    var sourceChar = getCharacter(sourcePa, charHash);
    var outChar = getCharacter(outPa, charHash);
    var cat = categoryMap([basePa, sourcePa], selection.categoryByKit);

    var targets = resolveTargets(baseChar, selection.targets);
    var targetNames = targets.map(function (t) { return t.name; });
    var allowWornOnly = {};
    (selection.allowWornOnly || []).forEach(function (k) {
      allowWornOnly[normHash(k, 'kit')] = 1;
    });
    if (targetNames.indexOf('worn') >= 0 &&
        targetNames.indexOf('second') < 0) {
      var uncovered = kits.filter(function (k) { return !allowWornOnly[k]; });
      if (uncovered.length) {
        fail('worn target without second record for kits ' +
             uncovered.join(', ') +
             ' (every worn piece must also land in second 13cbed55)');
      }
    }
    // Andy: no hair in second record, ever. No override exists.
    if (charName === 'andy' && targetNames.indexOf('second') >= 0) {
      kits.forEach(function (k) {
        if (HAIR_KITS[k] || cat[k] === HAIR_CATEGORY) {
          fail('hair kit ' + k + ' into Andy second record is forbidden');
        }
      });
    }
    // Chain guard on the base itself: never build on a base whose chain
    // cache position is already wrong (the Xeno export is such a file).
    var report = {
      character: charName, characterHash: charHash,
      baseSha256: baseSha, sourceSha256: sourceSha,
      baseBytes: baseBytes.length, sourceBytes: sourceBytes.length,
      targets: targetNames, kits: kits.slice(),
      actions: [], cacheActions: [], warnings: []
    };
    if (charName === 'remedy') {
      var chainIdx = -1;
      cacheList(baseChar).forEach(function (c) {
        if (c.kit === CHAIN_KIT) chainIdx = c.index;
      });
      if (chainIdx !== CHAIN_CACHE_INDEX) {
        if (!selection.allowChainNotIdx6) {
          fail('base chain cache idx is ' +
               (chainIdx < 0 ? 'absent' : chainIdx) +
               ', must be idx6 — refusing to build on this base ' +
               '(is the Xeno export being used as base?)');
        }
        report.warnings.push('chain cache idx' + chainIdx +
          ' in base (allowChainNotIdx6 set); transplant will not move it');
      }
    }

    // --- kit transplant, replace-at-position, never append same-slot ---
    targets.forEach(function (target) {
      var outRecord = getRecord(outChar, target.record);
      if (!outRecord) fail('target record ' + target.record + ' missing in base');
      var list = getField(outRecord, FIELD.kits);
      removeKits.forEach(function (kit) {
        var at = kitList(outRecord).findIndex(function (k) { return k.kit === kit; });
        if (at >= 0) {
          list.splice(at, 1);
          report.actions.push({ target: target.name, record: target.record,
            kit: kit, action: 'removed', index: at });
        } else {
          report.actions.push({ target: target.name, record: target.record,
            kit: kit, action: 'remove-absent' });
        }
      });
      kits.forEach(function (kit) {
        var wantedState = selection.kitStates &&
          selection.kitStates[kit] &&
          normHash(selection.kitStates[kit], 'state');
        var src = findSourceKit(sourceChar, kit, target.record, wantedState);
        if (!src) {
          fail('selected kit ' + kit + ' not found in source character ' +
               charName + ' records');
        }
        var current = kitList(outRecord);
        var sameAt = current.findIndex(function (k) { return k.kit === kit; });
        if (sameAt >= 0) {
          if (current[sameAt].state === src.state) {
            report.actions.push({ target: target.name, record: target.record,
              kit: kit, state: src.state, action: 'already-present',
              index: sameAt });
          } else {
            list[sameAt] = src.entry;
            report.actions.push({ target: target.name, record: target.record,
              kit: kit, state: src.state, action: 'state-replaced',
              index: sameAt, replacedState: current[sameAt].state });
          }
          return;
        }
        var category = cat[kit];
        if (category) {
          var clash = current.filter(function (k) {
            return cat[k.kit] === category;
          });
          if (clash.length > 1) {
            fail('record ' + target.record + ' already has ' + clash.length +
                 ' kits in category ' + category + '; refusing to guess');
          }
          if (clash.length === 1) {
            list[clash[0].index] = src.entry;
            report.actions.push({ target: target.name, record: target.record,
              kit: kit, state: src.state, category: category,
              action: 'replaced-at-position', index: clash[0].index,
              replacedKit: clash[0].kit });
            return;
          }
        } else {
          report.warnings.push('kit ' + kit + ' category unknown (no cache ' +
            'entry in base/source, no data override); appended to ' +
            target.name + ' without same-slot check');
        }
        list.push(src.entry);
        report.actions.push({ target: target.name, record: target.record,
          kit: kit, state: src.state, category: category || null,
          action: 'appended', index: list.length - 1 });
      });
    });

    // --- render cache: verbatim from source, append-only ----------------
    if (cacheMode !== 'none') {
      var outCache = getField(outChar, FIELD.cache);
      var baseCacheKits = {};
      cacheList(baseChar).forEach(function (c) { baseCacheKits[c.kit] = c.index; });
      var sourceCache = {};
      cacheList(sourceChar).forEach(function (c) { sourceCache[c.kit] = c; });
      kits.forEach(function (kit) {
        if (kit === '00000000') fail('zero kit cannot be transplanted');
        if (baseCacheKits[kit] !== undefined) {
          report.cacheActions.push({ kit: kit, action: 'already-present',
            index: baseCacheKits[kit] });
          return;
        }
        var srcEntry = sourceCache[kit];
        if (!srcEntry) {
          if (cacheMode === 'require') {
            fail('kit ' + kit + ' has no cache entry in source and ' +
                 'cache=require');
          }
          report.cacheActions.push({ kit: kit, action: 'record-only' });
          report.warnings.push('kit ' + kit + ' is record-only (no cache ' +
            'entry in source); record-only garments cannot draw from a ' +
            'saved slot, tattoos/decals may');
          return;
        }
        // Append only; insert before a terminal zero entry so the zero
        // stays unique and LAST. Never reorder/remove/edit existing.
        var insertAt = outCache.length;
        var lastKit = outCache.length
          ? dataHash(getField(outCache[outCache.length - 1], FIELD.kit)) : null;
        if (lastKit === '00000000') insertAt = outCache.length - 1;
        if (insertAt >= CACHE_PREFIX_KEEP && !selection.allowCacheOverflow) {
          fail('new cache entry for kit ' + kit + ' would land at idx' +
               insertAt + ' (>= idx' + CACHE_PREFIX_KEEP +
               ', stripped on game resave); set allowCacheOverflow only ' +
               'after acknowledging the kits at risk');
        }
        if (insertAt >= CACHE_PREFIX_KEEP) {
          report.warnings.push('cache entry for kit ' + kit + ' at idx' +
            insertAt + ' will be stripped on game resave (acknowledged)');
        }
        outCache.splice(insertAt, 0, cloneJson(srcEntry.entry));
        report.cacheActions.push({ kit: kit, action: 'appended',
          index: insertAt, fromSourceIndex: srcEntry.index });
      });
    } else {
      kits.forEach(function (kit) {
        report.cacheActions.push({ kit: kit, action: 'skipped-cache-none' });
      });
    }

    setPlayerAppearance(outSave, outPa);
    var outBytes = serializeInner(outSave);

    // --- audit gate: output vs base, master allowlist check -------------
    var audit = auditTransplant(baseBytes, outBytes, {
      character: charName, kits: kits, removeKits: removeKits,
      targets: targets, categoryByKit: selection.categoryByKit
    });
    report.audit = audit;
    report.outputBytes = outBytes.length;
    report.outputSha256 = sha256HexSync(outBytes);
    if (!audit.ok) {
      var failed = audit.checks.filter(function (c) {
        return c.status === 'fail';
      }).map(function (c) { return c.id + ': ' + c.detail; }).join('; ');
      var e = new Error('[engine] transplant audit FAILED, no output: ' + failed);
      e.report = report;
      throw e;
    }
    return { bytes: outBytes, report: report };
  }

  // Dry-run plan: same computation, bytes withheld.
  function planTransplant(baseBytes, sourceBytes, selection) {
    var result = transplant(baseBytes, sourceBytes, selection);
    var report = result.report;
    report.dryRun = true;
    return report;
  }

  function auditTransplant(baseInput, outInput, sel) {
    var checks = [];
    var baseSave = parseInner(toBytes(baseInput, 'base'));
    var outSave = parseInner(toBytes(outInput, 'output'));
    var charHash = characterHash(sel.character);
    var charName = characterName(charHash);
    var otherName = charName === 'andy' ? 'remedy' : 'andy';

    // Only PlayerAppearance may differ; every other section byte-identical.
    var sectionDiffs = [];
    baseSave.sections.forEach(function (sec, i) {
      var o = outSave.sections[i];
      if (!o || o.hash !== sec.hash || !bytesEqual(o.bytes, sec.bytes)) {
        sectionDiffs.push(sec.hash);
      }
    });
    var badSections = sectionDiffs.filter(function (h) {
      return h !== SECTION.playerAppearance;
    });
    checks.push(check('only-player-appearance-differs',
      badSections.length ? 'fail' : 'pass',
      'differing sections: ' + (sectionDiffs.join(', ') || 'none')));

    var basePa = parsePlayerAppearance(baseSave);
    var outPa = parsePlayerAppearance(outSave);
    var cat = categoryMap([basePa, outPa], sel.categoryByKit);

    // Non-target character byte-identical (serialized entry comparison;
    // kit-list equality is NOT accepted as proof — Andy lesson).
    var baseOther = stringifyPreserving(getCharacter(basePa, otherName));
    var outOther = stringifyPreserving(getCharacter(outPa, otherName));
    checks.push(check(otherName + '-byte-identical',
      baseOther === outOther ? 'pass' : 'fail',
      baseOther === outOther
        ? otherName + ' entry identical to base (' + baseOther.length + ' chars)'
        : otherName + ' entry CHANGED vs base'));

    var baseChar = getCharacter(basePa, charHash);
    var outChar = getCharacter(outPa, charHash);

    // Pointers never move.
    var bp = pointers(baseChar), op = pointers(outChar);
    checks.push(check('pointer-unchanged',
      bp.active === op.active && bp.last === op.last ? 'pass' : 'fail',
      'active ' + bp.active + '->' + op.active +
      ', last ' + bp.last + '->' + op.last));

    // Records: non-targets identical; targets differ only by allowlist.
    var targetRecords = {};
    (sel.targets || []).forEach(function (t) { targetRecords[t.record] = t.name; });
    var allowed = {};
    (sel.kits || []).forEach(function (k) { allowed[k] = 1; });
    (sel.removeKits || []).forEach(function (k) { allowed[k] = 1; });
    var unexplained = [];
    recordsOf(baseChar).forEach(function (baseRec) {
      var hash = keyHash(baseRec);
      var outRec = getRecord(outChar, hash);
      if (!outRec) { unexplained.push('record ' + hash + ' vanished'); return; }
      if (!targetRecords[hash]) {
        if (!jsonEqual(baseRec, outRec)) {
          unexplained.push('non-target record ' + hash + ' changed');
        }
        return;
      }
      var before = kitList(baseRec), after = kitList(outRec);
      var beforeSet = {}, afterSet = {};
      before.forEach(function (k) { beforeSet[k.kit + ':' + k.state] = k; });
      after.forEach(function (k) { afterSet[k.kit + ':' + k.state] = k; });
      after.forEach(function (k) {
        if (!beforeSet[k.kit + ':' + k.state] && !allowed[k.kit]) {
          unexplained.push(targetRecords[hash] + ' gained unselected kit ' + k.kit);
        }
      });
      before.forEach(function (k) {
        if (!afterSet[k.kit + ':' + k.state] && !allowed[k.kit]) {
          // A same-category replacement removes the replaced kit; that is
          // explained only if a selected kit of the same category landed.
          var explained = after.some(function (a) {
            return allowed[a.kit] && cat[a.kit] && cat[a.kit] === cat[k.kit];
          });
          if (!explained) {
            unexplained.push(targetRecords[hash] + ' lost unselected kit ' + k.kit);
          }
        }
      });
      // duplicate kit/category in target after transplant
      var seenKit = {}, seenCat = {};
      after.forEach(function (k) {
        if (seenKit[k.kit]) {
          unexplained.push(targetRecords[hash] + ' duplicate kit ' + k.kit);
        }
        seenKit[k.kit] = 1;
        if (cat[k.kit]) {
          if (seenCat[cat[k.kit]]) {
            unexplained.push(targetRecords[hash] + ' duplicate category ' +
              cat[k.kit] + ' (' + seenCat[cat[k.kit]] + ' + ' + k.kit + ')');
          }
          seenCat[cat[k.kit]] = k.kit;
        }
      });
      // record metadata (label etc.) untouched
      ['label'].forEach(function () {
        if (dataHash(getField(baseRec, FIELD.label)) !== dataHash(getField(outRec, FIELD.label))) {
          unexplained.push(targetRecords[hash] + ' label changed');
        }
      });
    });
    checks.push(check('only-allowlisted-diff',
      unexplained.length ? 'fail' : 'pass',
      unexplained.length ? unexplained.join('; ')
                         : 'every record diff is in the selected set'));

    // Worn-selected kits also in second.
    var targetNames = (sel.targets || []).map(function (t) { return t.name; });
    if (targetNames.indexOf('worn') >= 0) {
      var secondKits = kitList(getRecord(outChar, RECORD.second))
        .map(function (k) { return k.kit; });
      var missing = (sel.kits || []).filter(function (k) {
        return secondKits.indexOf(k) < 0;
      });
      checks.push(check('worn-kits-in-second',
        missing.length ? 'fail' : 'pass',
        missing.length ? 'selected worn kits missing from second: ' +
                         missing.join(', ')
                       : 'all selected kits present in second record'));
    }

    // Cache: existing entries keep exact order/bytes/indices (a terminal
    // zero may shift by the number of appended entries, staying last);
    // new entries only for selected kits.
    var baseCache = cacheList(baseChar), outCache = cacheList(outChar);
    var cacheProblems = [];
    var outByKit = {};
    outCache.forEach(function (c) { outByKit[c.kit] = c; });
    baseCache.forEach(function (c) {
      var o = outByKit[c.kit];
      if (!o) { cacheProblems.push('cache entry ' + c.kit + ' removed'); return; }
      if (!jsonEqual(c.entry, o.entry)) {
        cacheProblems.push('cache entry ' + c.kit + ' edited');
      }
      var isTerminalZero = c.kit === '00000000' &&
                           c.index === baseCache.length - 1;
      if (!isTerminalZero && o.index !== c.index) {
        cacheProblems.push('cache entry ' + c.kit + ' moved idx' +
                           c.index + '->' + o.index);
      }
      if (isTerminalZero && o.index !== outCache.length - 1) {
        cacheProblems.push('zero cache entry no longer last');
      }
    });
    outCache.forEach(function (c) {
      var existed = baseCache.some(function (b) { return b.kit === c.kit; });
      if (!existed && !allowed[c.kit]) {
        cacheProblems.push('unselected cache entry added: ' + c.kit);
      }
    });
    checks.push(check('cache-append-only',
      cacheProblems.length ? 'fail' : 'pass',
      cacheProblems.length ? cacheProblems.join('; ')
        : 'existing cache order/bytes preserved, ' +
          baseCache.length + '->' + outCache.length + ' entries'));

    // Chain position preserved; idx6 required if base had it at idx6.
    if (charName === 'remedy') {
      function chainIndex(ch) {
        var at = -1;
        cacheList(ch).forEach(function (c) {
          if (c.kit === CHAIN_KIT) at = c.index;
        });
        return at;
      }
      var bIdx = chainIndex(baseChar), oIdx = chainIndex(outChar);
      checks.push(check('chain-cache-idx6',
        bIdx === oIdx && (bIdx !== CHAIN_CACHE_INDEX || oIdx === CHAIN_CACHE_INDEX)
          ? (bIdx === CHAIN_CACHE_INDEX ? 'pass' : 'warn') : 'fail',
        'chain cache idx' + bIdx + '->' + oIdx +
        (bIdx === CHAIN_CACHE_INDEX ? '' : ' (base was not idx6)')));
    }
    // Andy tail adjacency preserved when Andy is the target.
    if (charName === 'andy') {
      var tail = function (ch) {
        return cacheList(ch).map(function (c) { return c.kit; }).join(',');
      };
      var baseTailAt = tail(baseChar).indexOf(ANDY_CACHE_TAIL.join(','));
      var outTailAt = tail(outChar).indexOf(ANDY_CACHE_TAIL.join(','));
      checks.push(check('andy-cache-tail-preserved',
        baseTailAt < 0 || outTailAt >= 0 ? 'pass' : 'fail',
        baseTailAt < 0 ? 'tail adjacency absent in base already'
                       : 'tail adjacency ' + (outTailAt >= 0 ? 'preserved' : 'BROKEN')));
    }

    var summary = summarize(checks);
    return { ok: summary.fail === 0, checks: checks, summary: summary };
  }

  /* ---------------- exports -------------------------------------------- */

  var api = {
    FIELD: FIELD, SECTION: SECTION, CHARACTER: CHARACTER, RECORD: RECORD,
    BASE_STATE: BASE_STATE, CHAIN_KIT: CHAIN_KIT,
    CHAIN_CACHE_INDEX: CHAIN_CACHE_INDEX,
    CACHE_PREFIX_KEEP: CACHE_PREFIX_KEEP,
    TATTOO_KEEPERS: TATTOO_KEEPERS, KNOWN_CATEGORY: KNOWN_CATEGORY,
    RawNumber: RawNumber, JObject: JObject,
    getField: getField, setField: setField,
    parseInner: parseInner,
    serializeInner: serializeInner,
    cloneSave: cloneSave,
    getSection: getSection,
    parsePlayerAppearance: parsePlayerAppearance,
    setPlayerAppearance: setPlayerAppearance,
    getCharacter: getCharacter,
    recordsOf: recordsOf,
    getRecord: getRecord,
    kitList: kitList,
    cacheList: cacheList,
    savedSlots: savedSlots,
    pointers: pointers,
    categoryMap: categoryMap,
    parseJsonPreserving: parseJsonPreserving,
    stringifyPreserving: stringifyPreserving,
    cloneJson: cloneJson,
    auditInner: auditInner,
    auditTransplant: auditTransplant,
    planTransplant: planTransplant,
    transplant: transplant,
    sha256Hex: sha256Hex,
    sha256HexSync: sha256HexSync,
    bytesEqual: bytesEqual,
    firstDiff: firstDiff,
    _sha256Pure: sha256Pure
  };

  global.KirbysForgeEngine = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
