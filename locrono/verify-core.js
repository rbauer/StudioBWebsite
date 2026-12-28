/*
 * Locrono seal verification — the checks themselves, with no page attached.
 *
 * Everything here runs in the visitor's browser. Nothing is uploaded: the manifest and the
 * photographs are read from disk into memory, hashed and checked with the browser's own
 * cryptography (Web Crypto), and discarded when the tab closes.
 *
 * The rules implemented below are the ones printed in every manifest under "algorithm.steps".
 * This file is one implementation of them, not the definition — anyone can write another.
 */
(function (root) {
  'use strict';

  var MAGIC = 'ARPSEAL1';

  // How each field is encoded is fixed by its name, never by how its number happens to be
  // spelled in JSON: a heading of exactly 271 degrees is written as `271`, with no decimal
  // point, and is still a double.
  var BYTE_FIELDS = { sha256: 1, previousDigest: 1, publicKeyX963: 1 };
  var INTEGER_FIELDS = {
    formatVersion: 1, sequenceNumber: 1, byteCount: 1, pixelWidth: 1, pixelHeight: 1,
    capturedAt: 1, signedAt: 1, fixTimestamp: 1, observedAt: 1
  };
  // Only needed to read the three non-finite spellings JSON cannot carry as numbers.
  var NON_FINITE = { 'NaN': NaN, 'Infinity': Infinity, '-Infinity': -Infinity };
  var DOUBLE_FIELDS = {
    latitude: 1, longitude: 1, horizontalAccuracyMeters: 1, altitudeMeters: 1,
    verticalAccuracyMeters: 1, ellipsoidalAltitudeMeters: 1, trueHeadingDegrees: 1,
    magneticHeadingDegrees: 1, headingAccuracyDegrees: 1, stationLatitude: 1,
    stationLongitude: 1, temperatureCelsius: 1, apparentTemperatureCelsius: 1,
    windSpeedMetersPerSecond: 1, windDirectionDegrees: 1, windGustMetersPerSecond: 1,
    precipitationIntensityMillimetersPerHour: 1, humidityFraction: 1, pressureHectopascals: 1
  };
  // Present in each manifest record, but *about* the seal rather than inside it.
  var UNSIGNED_FIELDS = { digestSHA256: 1, signatureDER: 1 };

  var encoder = new TextEncoder();

  // ---- bytes -------------------------------------------------------------------------------

  function hexToBytes(hex) {
    if (typeof hex !== 'string' || hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) {
      throw new Error('not a hex string');
    }
    var out = new Uint8Array(hex.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  function bytesToHex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return out;
  }

  function Writer() { this.chunks = []; this.length = 0; }
  Writer.prototype.push = function (bytes) { this.chunks.push(bytes); this.length += bytes.length; };
  Writer.prototype.u8 = function (v) { this.push(Uint8Array.of(v)); };
  Writer.prototype.u16 = function (v) { var b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v); this.push(b); };
  Writer.prototype.u32 = function (v) { var b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v); this.push(b); };
  Writer.prototype.bytes = function () {
    var out = new Uint8Array(this.length), at = 0;
    for (var i = 0; i < this.chunks.length; i++) { out.set(this.chunks[i], at); at += this.chunks[i].length; }
    return out;
  };

  function compareBytes(a, b) {
    var n = Math.min(a.length, b.length);
    for (var i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
  }

  // ---- canonical encoding ------------------------------------------------------------------

  function encodeValue(key, value, out) {
    if (value === null || value === undefined) { out.u8(0x00); return; }

    if (typeof value === 'string') {
      if (BYTE_FIELDS[key]) {
        var raw = hexToBytes(value);
        out.u8(0x05); out.u32(raw.length); out.push(raw);
        return;
      }
      if (DOUBLE_FIELDS[key] && value in NON_FINITE) { encodeDouble(NON_FINITE[value], out); return; }
      var utf8 = encoder.encode(value.normalize('NFC'));
      out.u8(0x01); out.u32(utf8.length); out.push(utf8);
      return;
    }

    if (typeof value === 'number') {
      if (INTEGER_FIELDS[key]) {
        if (!Number.isSafeInteger(value)) throw new Error(key + ' is not a whole number');
        var b = new Uint8Array(8);
        new DataView(b.buffer).setBigInt64(0, BigInt(value));
        out.u8(0x03); out.push(b);
        return;
      }
      encodeDouble(value, out);
      return;
    }

    if (typeof value === 'boolean') { out.u8(0x04); out.u8(value ? 1 : 0); return; }

    if (Array.isArray(value)) {
      out.u8(0x07); out.u32(value.length);
      for (var i = 0; i < value.length; i++) encodeValue(key, value[i], out);
      return;
    }

    if (typeof value === 'object') { out.u8(0x06); encodeDocument(value, out, false); return; }

    throw new Error('cannot encode ' + key);
  }

  function encodeDouble(value, out) {
    var b = new Uint8Array(8), view = new DataView(b.buffer);
    if (Number.isNaN(value)) view.setBigUint64(0, 0x7FF8000000000000n);   // the canonical quiet NaN
    else view.setFloat64(0, value === 0 ? 0 : value);                     // -0.0 encodes as 0.0
    out.u8(0x02); out.push(b);
  }

  function encodeDocument(object, out, isRoot) {
    var fields = [];
    Object.keys(object).forEach(function (key) {
      if (isRoot && UNSIGNED_FIELDS[key]) return;
      fields.push({ key: key, keyBytes: encoder.encode(key.normalize('NFC')) });
    });
    // By the key's raw UTF-8 bytes — not by any locale's idea of alphabetical order.
    fields.sort(function (a, b) { return compareBytes(a.keyBytes, b.keyBytes); });

    out.u32(fields.length);
    fields.forEach(function (field) {
      out.u16(field.keyBytes.length);
      out.push(field.keyBytes);
      encodeValue(field.key, object[field.key], out);
    });
  }

  /** The exact bytes the device signed, rebuilt from one manifest record. */
  function canonicalBytes(record) {
    var out = new Writer();
    out.push(encoder.encode(MAGIC));
    encodeDocument(record, out, true);
    return out.bytes();
  }

  // ---- signature ---------------------------------------------------------------------------

  /** DER `SEQUENCE { INTEGER r, INTEGER s }` to the fixed 64-byte r‖s form Web Crypto wants. */
  function derToRawSignature(der) {
    var at = 0;
    function length() {
      var first = der[at++];
      if (first < 0x80) return first;
      var count = first & 0x7F, value = 0;
      if (count === 0 || count > 2) throw new Error('bad DER length');
      while (count--) value = (value << 8) | der[at++];
      return value;
    }
    function integer() {
      if (der[at++] !== 0x02) throw new Error('bad DER integer');
      var len = length(), bytes = der.subarray(at, at + len);
      at += len;
      while (bytes.length > 32 && bytes[0] === 0) bytes = bytes.subarray(1);
      if (bytes.length > 32) throw new Error('signature component too long');
      var out = new Uint8Array(32);
      out.set(bytes, 32 - bytes.length);
      return out;
    }
    if (der[at++] !== 0x30) throw new Error('bad DER sequence');
    length();
    var r = integer(), s = integer(), raw = new Uint8Array(64);
    raw.set(r, 0); raw.set(s, 32);
    return raw;
  }

  function subtle() {
    var c = root.crypto || (typeof globalThis !== 'undefined' && globalThis.crypto);
    if (!c || !c.subtle) throw new Error('This browser has no Web Crypto. Open the page over https in a current browser.');
    return c.subtle;
  }

  function sha256Hex(bytes) {
    return subtle().digest('SHA-256', bytes).then(function (d) { return bytesToHex(new Uint8Array(d)); });
  }

  // ---- one record --------------------------------------------------------------------------

  /**
   * Checks one record: that its fields hash to the stated digest, and that the signature over
   * those same bytes verifies under the public key the record names.
   */
  function verifyRecord(record) {
    var result = {
      recordID: record.recordID,
      sequenceNumber: record.sequenceNumber,
      statedDigest: String(record.digestSHA256 || '').toLowerCase(),
      keyKind: record.keyKind,
      publicKey: String(record.publicKeyX963 || '').toLowerCase(),
      digestMatches: false,
      signatureValid: false,
      error: null
    };

    var bytes;
    try { bytes = canonicalBytes(record); }
    catch (e) { result.error = 'The record could not be rebuilt: ' + e.message; return Promise.resolve(result); }

    return sha256Hex(bytes).then(function (computed) {
      result.computedDigest = computed;
      result.digestMatches = computed === result.statedDigest;
      return subtle().importKey(
        'raw', hexToBytes(record.publicKeyX963), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']
      );
    }).then(function (key) {
      return subtle().verify(
        { name: 'ECDSA', hash: 'SHA-256' }, key, derToRawSignature(hexToBytes(record.signatureDER)), bytes
      );
    }).then(function (ok) {
      result.signatureValid = ok === true;
      return result;
    }).catch(function (e) {
      result.error = 'The signature could not be checked: ' + e.message;
      return result;
    });
  }

  // ---- a whole manifest --------------------------------------------------------------------

  function normalizeCode(code) {
    return String(code || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  }

  /**
   * @param manifest  the parsed JSON document exported by the app
   * @param files     [{ name, bytes: Uint8Array }] — photographs to compare, possibly none
   * @param stampCode the code printed on a stamped photo, if the visitor has one
   */
  function verifyManifest(manifest, files, stampCode) {
    if (!manifest || !Array.isArray(manifest.records) || manifest.records.length === 0) {
      return Promise.reject(new Error('This file is not a Locrono verification manifest.'));
    }
    files = files || [];
    var code = normalizeCode(stampCode);

    return Promise.all([
      Promise.all(manifest.records.map(verifyRecord)),
      Promise.all(files.map(function (file) {
        return sha256Hex(file.bytes).then(function (hex) { return { name: file.name, sha256: hex, size: file.bytes.length }; });
      }))
    ]).then(function (both) {
      var results = both[0], hashed = both[1];
      var matchedFiles = {};

      results.forEach(function (result, index) {
        var record = manifest.records[index];
        var wanted = String((record.image || {}).sha256 || '').toLowerCase();
        result.record = record;
        result.imageDigest = wanted;
        result.file = null;
        hashed.forEach(function (file) {
          if (file.sha256 === wanted) { result.file = file; matchedFiles[file.name] = true; }
        });
        // A code is only meaningful when it is long enough not to match by accident.
        result.codeMatches = code.length >= 8 ? result.statedDigest.indexOf(code) === 0 : null;
        result.sealValid = result.digestMatches && result.signatureValid;
      });

      // Chain: each record must name the digest of the one before it.
      var bySequence = {};
      results.forEach(function (r) { bySequence[r.sequenceNumber] = r; });
      results.forEach(function (r) {
        var previous = bySequence[r.sequenceNumber - 1];
        var named = String(r.record.previousDigest || '').toLowerCase();
        if (previous) r.chainLink = named === previous.statedDigest ? 'linked' : 'broken';
        else if (r.sequenceNumber === 1) r.chainLink = /^0{64}$/.test(named) ? 'first' : 'broken';
        else r.chainLink = 'not-in-file';
      });

      var keys = {};
      results.forEach(function (r) { keys[r.publicKey] = true; });

      return {
        application: manifest.application,
        records: results,
        unmatchedFiles: hashed.filter(function (f) { return !matchedFiles[f.name]; }),
        distinctKeys: Object.keys(keys).length,
        codeProvided: code.length >= 8,
        codeMatchedAny: results.some(function (r) { return r.codeMatches === true; })
      };
    });
  }

  // ---- one file: a photo with its seal attached ---------------------------------------------

  var START_MARKER = encoder.encode('\nLOCRONO-SEAL-1\n');
  var END_MARKER = encoder.encode('\nLOCRONO-END--1\n');

  function matchesAt(bytes, offset, marker) {
    if (offset < 0 || offset + marker.length > bytes.length) return false;
    for (var i = 0; i < marker.length; i++) if (bytes[offset + i] !== marker[i]) return false;
    return true;
  }

  function readLength(view, offset, byteCount) {
    // Lengths are big-endian. Eight-byte ones never exceed what a browser can hold in memory,
    // so a non-zero high half means the file is not what it claims to be.
    if (byteCount === 4) return view.getUint32(offset);
    if (view.getUint32(offset) !== 0) throw new Error('length out of range');
    return view.getUint32(offset + 4);
  }

  /**
   * Reads a "verifiable photo": an ordinary image file with a Locrono attachment after its end.
   *
   *   image | start marker | u32 manifest length | manifest JSON
   *         | u64 original length | original bytes | u64 attachment length | end marker
   *
   * Read from the END, so image data that happens to contain the marker cannot confuse it.
   * An original length of 0 means the image itself is the sealed original.
   *
   * @returns null when the file carries no attachment, otherwise
   *          { manifest, original: Uint8Array, originalIsEmbedded, carrier: Uint8Array }
   */
  function readVerifiablePhoto(bytes) {
    var tail = 8 + END_MARKER.length;
    if (bytes.length < tail + START_MARKER.length + 12) return null;
    if (!matchesAt(bytes, bytes.length - END_MARKER.length, END_MARKER)) return null;

    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var lengthAt = bytes.length - tail;
    var attachmentLength = readLength(view, lengthAt, 8);
    var start = bytes.length - attachmentLength;
    if (attachmentLength <= 0 || !matchesAt(bytes, start, START_MARKER)) {
      throw new Error('The seal attached to this photo is damaged.');
    }

    var cursor = start + START_MARKER.length;
    var manifestLength = readLength(view, cursor, 4); cursor += 4;
    if (cursor + manifestLength + 8 > lengthAt) throw new Error('The seal attached to this photo is damaged.');
    var manifest;
    try { manifest = JSON.parse(new TextDecoder().decode(bytes.subarray(cursor, cursor + manifestLength))); }
    catch (e) { throw new Error('The seal attached to this photo is damaged.'); }
    cursor += manifestLength;

    var originalLength = readLength(view, cursor, 8); cursor += 8;
    if (cursor + originalLength !== lengthAt) throw new Error('The seal attached to this photo is damaged.');

    var carrier = bytes.subarray(0, start);
    return {
      manifest: manifest,
      carrier: carrier,
      originalIsEmbedded: originalLength > 0,
      original: originalLength > 0 ? bytes.subarray(cursor, cursor + originalLength) : carrier
    };
  }

  var api = {
    readVerifiablePhoto: readVerifiablePhoto,
    canonicalBytes: canonicalBytes,
    derToRawSignature: derToRawSignature,
    hexToBytes: hexToBytes,
    bytesToHex: bytesToHex,
    sha256Hex: sha256Hex,
    verifyRecord: verifyRecord,
    verifyManifest: verifyManifest,
    normalizeCode: normalizeCode
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LocronoVerify = api;
})(typeof self !== 'undefined' ? self : this);
