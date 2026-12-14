// Fastest Top-10 Word Frequency Sprint in Node.
//
// Single pass over the whole input buffer. Words of up to 11 letters are
// encoded exactly as a base-27 integer (digits 1..26, so the code is
// < 27^11 < 2^53 and every integer in that range is exact in a double).
// That code is the key in a custom open-addressing table, so counting
// short words allocates nothing per occurrence and never confuses two
// different words: the key IS the word. Key and count sit side by side
// in one Float64Array so a probe touches a single cache line, and the
// table starts small enough to stay cache-resident, doubling only when
// the distinct-word count actually demands it.
//
// Words longer than 11 letters go to a second open-addressing table keyed
// by a 32-bit rolling hash, but a hash hit is never trusted: the stored
// exemplar (offset + length into the input buffer) is compared byte for
// byte with the candidate before counts are merged. Hash collisions of
// any kind therefore cannot merge distinct words, and words like
// "constructor" are ordinary keys in both tables. Counts are exact
// integers far beyond 65535. Because the whole file is scanned as one
// buffer (with a zero sentinel byte appended), words straddling any
// chunk boundary are naturally whole and the scan needs no end checks.
//
// The top 10 are selected without sorting every distinct word: first the
// 10th highest count (threshold) is found, then only words above the
// threshold plus the lexicographically smallest words sitting exactly on
// it are materialised. Lexicographic order for short words is obtained
// from the code padded with zero digits to 11 places (zero sorts before
// every letter digit 1..26, which also puts a prefix word first).

const fs = require("node:fs");

// Lexicographic compare of two winner entries.
// kind 0 = short (rank = code padded to 11 base-27 digits)
// kind 1 = long  (rank = code of first 11 letters, off/len into buf)
function cmpLex(a, b, buf) {
  if (a.kind === 0 && b.kind === 0) {
    return a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0;
  }
  if (a.kind === 0) {
    // Equal rank means the short word is an 11-letter prefix of the long
    // word, and a prefix sorts first. A shorter short word can never tie
    // the rank: its padded digits contain zeros where the long word's
    // first 11 letters have real digits.
    return a.rank <= b.rank ? -1 : 1;
  }
  if (b.kind === 0) return a.rank >= b.rank ? 1 : -1;
  const m = a.len < b.len ? a.len : b.len;
  for (let k = 0; k < m; k++) {
    const d = buf[a.off + k] - buf[b.off + k];
    if (d !== 0) return d;
  }
  return a.len - b.len;
}

// Insert entry into `best`, kept sorted ascending by lexicographic order
// and capped at tieNeed entries (the smallest ones win).
function insertBest(best, entry, tieNeed, buf) {
  if (best.length === tieNeed && cmpLex(entry, best[tieNeed - 1], buf) >= 0) return;
  let p = best.length < tieNeed ? best.length : tieNeed - 1;
  while (p > 0 && cmpLex(entry, best[p - 1], buf) < 0) {
    best[p] = best[p - 1];
    p--;
  }
  best[p] = entry;
  if (best.length > tieNeed) best.length = tieNeed;
}

// Offer a count to the running top-10 counts (descending). Returns the
// new number of filled slots.
function offerCount(top, filled, c) {
  if (filled < 10) {
    let p = filled;
    while (p > 0 && top[p - 1] < c) { top[p] = top[p - 1]; p--; }
    top[p] = c;
    return filled + 1;
  }
  if (c > top[9]) {
    let p = 9;
    while (p > 0 && top[p - 1] < c) { top[p] = top[p - 1]; p--; }
    top[p] = c;
  }
  return filled;
}

// ---- locate input / output -------------------------------------------------
// Grading runs `node main.ts` with exactly one file in /input and expects
// /output/<id>.out. argv[2]/argv[3] override both paths for local tests.
let inPath = process.argv[2];
let outPath = process.argv[3];
if (!inPath) {
  const name = fs.readdirSync("/input")[0];
  inPath = "/input/" + name;
  outPath = "/output/" + name.replace(/\.in$/, "") + ".out";
}
const raw = fs.readFileSync(inPath);
const n = raw.length;
// Copy once into a buffer with a zero sentinel at the end so the scan
// loops can test only the byte value, never the position. The copy is a
// single memcpy, far cheaper than a bounds check per byte.
const buf = new Uint8Array(n + 1);
buf.set(raw);

// ---- short-word table (<= 11 letters, exact base-27 code as key) ----------
// table[2*idx] = code (0 = empty), table[2*idx+1] = count.
let cap = 1024;
while (cap < n / 32 && cap < 131072) cap <<= 1;
let shift = 32 - Math.log2(cap); // index = top bits of the mixed hash
let table = new Float64Array(cap * 2);
let lens = new Uint8Array(cap); // word length per slot
let slots = new Int32Array(cap < 65536 ? cap : 65536); // insertion order
let distinct = 0;
let growAt = (cap * 0.65) | 0;

// ---- long-word table (> 11 letters, hash + exact byte verification) -------
let lcap = 4096;
let lshift = 32 - Math.log2(lcap);
let lhash = new Uint32Array(lcap);
let loff = new Int32Array(lcap); // exemplar offset into buf
let llen = new Int32Array(lcap); // 0 = empty slot, otherwise word length
let lcount = new Uint32Array(lcap);
let lcode = new Float64Array(lcap); // base-27 code of first 11 letters
let lslots = new Int32Array(lcap);
let ldistinct = 0;
let lgrowAt = (lcap * 0.65) | 0;

// ---- single scan ------------------------------------------------------------
// Input bytes are only lowercase letters (97..122) and whitespace
// (space 32, tab 9, LF 10, CR 13), so "byte > 32" means "letter". The
// sentinel byte 0 at buf[n] terminates every loop cleanly.
let i = 0;
for (;;) {
  while (buf[i] <= 32) i++;
  if (i >= n) break;
  const start = i;
  let code = 0;
  let len = 0;
  // Accumulate up to 11 letters exactly.
  while (len < 11 && buf[i] > 32) {
    code = code * 27 + (buf[i] - 96);
    len++;
    i++;
  }
  if (buf[i] > 32) {
    // Long word: seed the hash from the exact 11-letter code, then roll
    // over the remaining bytes. The hash only picks a bucket; equality
    // is always decided by comparing the actual bytes.
    let h = Math.imul(code | 0, 2654435761) ^ Math.imul((code / 4294967296) | 0, 40503);
    while (buf[i] > 32) {
      h = Math.imul(h, 31) + buf[i];
      len++;
      i++;
    }
    h = Math.imul(h ^ len, 2654435761) >>> 0;
    if (ldistinct >= lgrowAt) {
      const oHash = lhash, oOff = loff, oLen = llen, oCount = lcount;
      const oCode = lcode, oSlots = lslots;
      lcap <<= 1;
      lshift = 32 - Math.log2(lcap);
      lhash = new Uint32Array(lcap);
      loff = new Int32Array(lcap);
      llen = new Int32Array(lcap);
      lcount = new Uint32Array(lcap);
      lcode = new Float64Array(lcap);
      lslots = new Int32Array(lcap);
      lgrowAt = (lcap * 0.65) | 0;
      const gmask = lcap - 1;
      for (let s = 0; s < ldistinct; s++) {
        const os = oSlots[s];
        let gidx = oHash[os] >>> lshift;
        while (llen[gidx] !== 0) gidx = (gidx + 1) & gmask;
        lhash[gidx] = oHash[os];
        loff[gidx] = oOff[os];
        llen[gidx] = oLen[os];
        lcount[gidx] = oCount[os];
        lcode[gidx] = oCode[os];
        lslots[s] = gidx;
      }
    }
    const mask = lcap - 1;
    let idx = h >>> lshift;
    for (;;) {
      const el = llen[idx];
      if (el === 0) {
        if (ldistinct === lslots.length) {
          const grown = new Int32Array(lslots.length * 2);
          grown.set(lslots);
          lslots = grown;
        }
        lhash[idx] = h;
        loff[idx] = start;
        llen[idx] = len;
        lcount[idx] = 1;
        lcode[idx] = code;
        lslots[ldistinct++] = idx;
        break;
      }
      if (el === len && lhash[idx] === h) {
        const eo = loff[idx];
        let same = true;
        for (let k = 0; k < len; k++) {
          if (buf[eo + k] !== buf[start + k]) { same = false; break; }
        }
        if (same) { lcount[idx]++; break; }
      }
      idx = (idx + 1) & mask;
    }
  } else {
    if (distinct >= growAt) {
      const oTable = table, oLens = lens, oSlots = slots;
      cap <<= 1;
      shift = 32 - Math.log2(cap);
      table = new Float64Array(cap * 2);
      lens = new Uint8Array(cap);
      growAt = (cap * 0.65) | 0;
      const gmask = cap - 1;
      for (let s = 0; s < distinct; s++) {
        const os = oSlots[s];
        const ocode = oTable[os * 2];
        let gidx = Math.imul(ocode | 0, 2654435761) >>> shift;
        while (table[gidx * 2] !== 0) gidx = (gidx + 1) & gmask;
        table[gidx * 2] = ocode;
        table[gidx * 2 + 1] = oTable[os * 2 + 1];
        lens[gidx] = oLens[os];
        slots[s] = gidx;
      }
    }
    const mask = cap - 1;
    let idx = Math.imul(code | 0, 2654435761) >>> shift;
    for (;;) {
      const k = table[idx * 2];
      if (k === 0) {
        if (distinct === slots.length) {
          const grown = new Int32Array(slots.length * 2);
          grown.set(slots);
          slots = grown;
        }
        table[idx * 2] = code;
        table[idx * 2 + 1] = 1;
        lens[idx] = len;
        slots[distinct++] = idx;
        break;
      }
      if (k === code) { table[idx * 2 + 1]++; break; }
      idx = (idx + 1) & mask;
    }
  }
}

// ---- top-10 selection -------------------------------------------------------
// POW27[k] = 27^k. A short word's lexicographic rank key is its code
// padded with zero digits to 11 places: code * 27^(11-len).
const POW27 = [1, 27, 729, 19683, 531441, 14348907, 387420489, 10460353203,
  282429536481, 7625597484987, 205891132094649, 5559060566555523];

const totalDistinct = distinct + ldistinct;
let out = "";

if (totalDistinct > 0) {
  let winners;
  if (totalDistinct <= 10) {
    winners = [];
    for (let s = 0; s < distinct; s++) {
      const idx = slots[s];
      winners.push({ kind: 0, count: table[idx * 2 + 1], code: table[idx * 2], len: lens[idx], rank: table[idx * 2] * POW27[11 - lens[idx]] });
    }
    for (let s = 0; s < ldistinct; s++) {
      const idx = lslots[s];
      winners.push({ kind: 1, count: lcount[idx], off: loff[idx], len: llen[idx], rank: lcode[idx] });
    }
  } else {
    // Threshold = 10th highest count.
    const top = new Uint32Array(10);
    let filled = 0;
    for (let s = 0; s < distinct; s++) filled = offerCount(top, filled, table[slots[s] * 2 + 1]);
    for (let s = 0; s < ldistinct; s++) filled = offerCount(top, filled, lcount[lslots[s]]);
    const threshold = top[9];

    const greater = [];
    for (let s = 0; s < distinct; s++) {
      const idx = slots[s];
      if (table[idx * 2 + 1] > threshold) {
        greater.push({ kind: 0, count: table[idx * 2 + 1], code: table[idx * 2], len: lens[idx], rank: table[idx * 2] * POW27[11 - lens[idx]] });
      }
    }
    for (let s = 0; s < ldistinct; s++) {
      const idx = lslots[s];
      if (lcount[idx] > threshold) {
        greater.push({ kind: 1, count: lcount[idx], off: loff[idx], len: llen[idx], rank: lcode[idx] });
      }
    }
    const tieNeed = 10 - greater.length;

    // Lexicographically smallest `tieNeed` words among count == threshold,
    // kept sorted ascending; most candidates die on one numeric compare
    // against the current largest kept rank.
    const best = [];
    for (let s = 0; s < distinct; s++) {
      const idx = slots[s];
      if (table[idx * 2 + 1] !== threshold) continue;
      const rank = table[idx * 2] * POW27[11 - lens[idx]];
      if (best.length === tieNeed) {
        const last = best[tieNeed - 1];
        if (last.kind === 0 && rank >= last.rank) continue;
        if (last.kind === 1 && rank > last.rank) continue;
      }
      insertBest(best, { kind: 0, count: threshold, code: table[idx * 2], len: lens[idx], rank }, tieNeed, buf);
    }
    for (let s = 0; s < ldistinct; s++) {
      const idx = lslots[s];
      if (lcount[idx] !== threshold) continue;
      if (best.length === tieNeed) {
        const last = best[tieNeed - 1];
        if (last.kind === 0 && lcode[idx] >= last.rank) continue;
      }
      insertBest(best, { kind: 1, count: threshold, off: loff[idx], len: llen[idx], rank: lcode[idx] }, tieNeed, buf);
    }
    winners = greater.concat(best);
  }

  // Materialise the at most ten winning words, then sort by count
  // descending and word ascending (plain string order is byte order for
  // lowercase ASCII, prefix first).
  for (const w of winners) {
    if (w.kind === 0) {
      const chars = new Array(w.len);
      let c = w.code;
      for (let p = w.len - 1; p >= 0; p--) {
        const d = c % 27;
        chars[p] = String.fromCharCode(96 + d);
        c = (c - d) / 27;
      }
      w.word = chars.join("");
    } else {
      w.word = raw.toString("latin1", w.off, w.off + w.len);
    }
  }
  winners.sort((a, b) => (b.count - a.count) || (a.word < b.word ? -1 : 1));
  out = winners.map((w) => w.word + " " + w.count).join("\n") + "\n";
}

fs.writeFileSync(outPath, out);
