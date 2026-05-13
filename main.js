#!/usr/bin/env node
/**
 * SE Assessment — full 4-layer solver
 *
 * Layer 1  content_hash      SHA-256 of raw binary bytes of all 500 encrypted records
 * Layer 2  decrypted_hash    SHA-256 of RSA-PKCS1v1.5 decrypted plaintext strings
 * Layer 3  algorithm_answer  SHA-256 of 10 000 query answers over the 50 000-record jumbo dataset
 * Layer 4  analysis          Dataset statistics (free-form, reviewed by a human)
 *
 * Usage:
 *   node main.js <API_KEY>
 *   node main.js <API_KEY> --dry-run   # compute answers but skip submission
 */
"use strict";

const https  = require("https");
const crypto = require("crypto");

// ── CLI ──────────────────────────────────────────────────────────────────────

const _cliKey = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : null;
const API_KEY = _cliKey || (() => { try { return require("./environment").API_KEY; } catch { return null; } })();
const DRY_RUN = process.argv.includes("--dry-run");

if (!API_KEY) {
  console.error("Usage: node main.js <API_KEY> [--dry-run]");
  process.exit(1);
}

const HOST = "ca-seassessment-api-dev.happywater-190f264d.northcentralus.azurecontainerapps.io";

// ── HTTP client ──────────────────────────────────────────────────────────────

/**
 * Make an HTTPS request.
 * @param {"GET"|"POST"|"OPTIONS"} method
 * @param {string} path   URL path (e.g. "/api/v1/dataset")
 * @param {object|null} body  JSON body (POST only)
 * @param {object} extraHeaders  Additional headers (used to strip Authorization for bulk download)
 * @returns {Promise<{status:number, headers:object, body:string, json:()=>any}>}
 */
function request(method, path, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const bodyBuf = body != null ? Buffer.from(JSON.stringify(body)) : null;

    const headers = {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      ...extraHeaders,
    };
    if (bodyBuf) headers["Content-Length"] = bodyBuf.length;

    const req = https.request({ hostname: HOST, port: 443, path, method, headers }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          status:  res.statusCode,
          headers: res.headers,
          body:    text,
          json:    () => JSON.parse(text),
        });
      });
    });

    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * GET /api/v1/... with Authorization header.
 */
const get = path => request("GET", path);

/**
 * GET a URL on a different host (used for the bulk-download token URL that carries no auth).
 * The token URL is on the same HOST but deliberately requires no Authorization.
 */
function getNoAuth(path) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: HOST, port: 443, path, method: "GET" }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, body: text, json: () => JSON.parse(text) });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * POST /api/v1/... with Authorization header.
 */
const post = (path, body) => request("POST", path, body);

// ── Submit helper ─────────────────────────────────────────────────────────────

/**
 * Submit a layer answer to POST /api/v1/submit.
 * Prints result and returns the parsed response.
 * @param {string} type   e.g. "content_hash"
 * @param {string} value  The answer
 * @param {string} [notes]
 * @returns {Promise<{correct:boolean, layer:number|null, submission_id:string}>}
 */
async function submit(type, value, notes = "") {
  if (DRY_RUN) {
    log(`[dry-run] would submit type=${type} value=${value.slice(0, 64)}…`);
    return { correct: null, layer: null, submission_id: "dry-run" };
  }
  const body = { type, value };
  if (notes) body.notes = notes.slice(0, 8192);
  const res  = await post("/api/v1/submit", body);
  const data = res.json();
  const mark = data.correct ? "✓ CORRECT" : "✗ wrong";
  log(`  submit(${type}) → ${res.status} ${mark}  [sid=${data.submission_id}]`);
  return data;
}

// ── Logging ───────────────────────────────────────────────────────────────────

const sep  = label => console.log(`\n${"─".repeat(60)}\n  ${label}\n${"─".repeat(60)}`);
const log  = msg   => console.log(`  ${msg}`);

// ── SHA-256 shorthand ────────────────────────────────────────────────────────

const sha256 = data => crypto.createHash("sha256").update(data).digest("hex");

// ════════════════════════════════════════════════════════════════════════════
// LAYER 1 — content_hash
// Prove byte-level integrity of the encrypted dataset.
//
// Approach:
//   1. Paginate GET /api/v1/dataset (page_size=100, up to `total` records).
//   2. Base64-decode each record to its raw 256-byte RSA ciphertext.
//   3. Concatenate all raw bytes in page order.
//   4. SHA-256 of the concatenated buffer.
// ════════════════════════════════════════════════════════════════════════════

async function solveLayer1() {
  sep("LAYER 1 — content_hash");

  // Fetch first page to learn the total record count.
  const first = await get("/api/v1/dataset?page=1&page_size=100");
  const { data: firstPage, total } = first.json();
  const pageCount = Math.ceil(total / 100);
  log(`Total records: ${total}  →  ${pageCount} page(s) of 100`);

  // Collect all base64 strings from all pages.
  const allBase64 = [...firstPage];
  for (let pg = 2; pg <= pageCount; pg++) {
    const r = await get(`/api/v1/dataset?page=${pg}&page_size=100`);
    if (r.status !== 200) throw new Error(`Dataset page ${pg} failed: ${r.status}`);
    allBase64.push(...r.json().data);
  }
  log(`Fetched ${allBase64.length} records`);

  // Decode to raw binary and concatenate.
  const buffers = allBase64.map(b64 => Buffer.from(b64, "base64"));
  const totalBytes = buffers.reduce((s, b) => s + b.length, 0);
  log(`Record size: ${buffers[0].length} bytes each  →  ${totalBytes} bytes total`);

  const hash = sha256(Buffer.concat(buffers));
  log(`SHA-256: ${hash}`);

  const res = await submit(
    "content_hash",
    hash,
    `SHA-256 of ${allBase64.length} records × ${buffers[0].length} raw bytes = ${totalBytes} bytes concatenated in page order`,
  );

  return { hash, records: allBase64, correct: res.correct };
}

// ════════════════════════════════════════════════════════════════════════════
// LAYER 2 — decrypted_hash
// Decrypt all 500 RSA-2048/PKCS#1v1.5 ciphertexts and hash the plaintexts.
//
// Approach:
//   1. GET /api/v1/private-key → PKCS#8 PEM (2048-bit RSA).
//   2. Decrypt each 256-byte buffer with RSA_PKCS1_PADDING.
//   3. Concatenate plaintext JSON strings in original encrypted-array order.
//   4. SHA-256 of the concatenated string.
// ════════════════════════════════════════════════════════════════════════════

async function solveLayer2(encryptedRecords) {
  sep("LAYER 2 — decrypted_hash");

  // Fetch private key.
  const keyRes = await get("/api/v1/private-key");
  if (keyRes.status !== 200) throw new Error(`Private key fetch failed: ${keyRes.status}`);
  const privateKey = crypto.createPrivateKey(keyRes.body);
  log(`Private key loaded (${keyRes.body.length} chars)`);

  // Decrypt every record.
  const plaintexts = [];
  let failures = 0;
  for (const b64 of encryptedRecords) {
    const cipherBuf = Buffer.from(b64, "base64");
    try {
      const plain = crypto.privateDecrypt(
        { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
        cipherBuf,
      );
      plaintexts.push(plain.toString("utf8"));
    } catch {
      failures++;
      plaintexts.push("");
    }
  }
  log(`Decrypted: ${plaintexts.filter(Boolean).length}/${encryptedRecords.length}  (${failures} failures)`);

  // Parse a sample to confirm structure.
  const sample = JSON.parse(plaintexts[0]);
  log(`Fields: ${Object.keys(sample).join(", ")}`);
  log(`Sample[0]: endpoint=${sample.endpoint}  status=${sample.status_code}  segment=${sample.user_segment}`);

  // Hash the concatenated plaintext strings.
  const hash = sha256(plaintexts.join(""));
  log(`SHA-256: ${hash}`);

  const res = await submit(
    "decrypted_hash",
    hash,
    "SHA-256 of the 500 RSA-PKCS1v1.5-decrypted plaintext JSON strings concatenated in original encrypted-array order",
  );

  const records = plaintexts.map(t => { try { return JSON.parse(t); } catch { return null; } }).filter(Boolean);
  return { hash, records, correct: res.correct };
}

// ════════════════════════════════════════════════════════════════════════════
// LAYER 3 — algorithm_answer
// Solve 10 000 queries over a 50 000-record jumbo dataset in O(N + K) time.
//
// Query types:
//   count       → HashMap<"segment:status_code", number>         O(1)
//   exists      → HashSet<"endpoint:method:status:segment">      O(1)
//   range_count → sorted number[] + binary search                O(log N)
//
// Approach:
//   1. GET /api/v1/challenges/algorithm/queries  (zero rate-limit cost)
//   2. POST /api/v1/dataset/jumbo/bulk-request   → single-use 60 s token
//   3. GET /api/v1/dataset/jumbo/bulk/{token}    → all 50 000 records, no auth
//   4. O(N) preprocessing pass over jumbo records
//   5. Answer all 10 000 queries in O(K log N)
//   6. SHA-256(",".join(decimal answers))
// ════════════════════════════════════════════════════════════════════════════

/** Binary-search count of values in a sorted array in the inclusive range [lo, hi]. */
function rangeCount(sortedArr, lo, hi) {
  let left = 0, right = sortedArr.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (sortedArr[mid] < lo) left = mid + 1;
    else right = mid;
  }
  const start = left;

  left = 0; right = sortedArr.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (sortedArr[mid] <= hi) left = mid + 1;
    else right = mid;
  }
  return left - start;
}

async function solveLayer3() {
  sep("LAYER 3 — algorithm_answer");

  // 1. Fetch queries (no rate-limit cost).
  const qRes = await get("/api/v1/challenges/algorithm/queries");
  const { queries, count: qCount } = qRes.json();
  const opDist = queries.reduce((m, q) => { m[q.op] = (m[q.op] || 0) + 1; return m; }, {});
  log(`Queries: ${qCount}  ops=${JSON.stringify(opDist)}`);

  // 2. Mint single-use bulk-download token (costs 1 rate-limit token).
  const tokRes = await post("/api/v1/dataset/jumbo/bulk-request", {});
  const { token, url: bulkPath } = tokRes.json();
  log(`Bulk token: ${token}`);

  // 3. Download all 50 000 records in one response (~10 MB, no auth needed).
  const t0 = Date.now();
  const bulkRes = await getNoAuth(bulkPath);
  if (bulkRes.status !== 200) throw new Error(`Bulk download failed: ${bulkRes.status}`);
  const { records } = bulkRes.json();
  log(`Downloaded ${records.length} jumbo records in ${Date.now() - t0} ms`);

  // 4. O(N) preprocessing.
  const t1 = Date.now();
  const countMap  = new Map();   // "user_segment:status_code" → count
  const existsSet = new Set();   // "endpoint:method:status_code:user_segment"
  const latencies = [];
  const reqBytes  = [];

  for (const r of records) {
    const ck = `${r.user_segment}:${r.status_code}`;
    countMap.set(ck, (countMap.get(ck) || 0) + 1);
    existsSet.add(`${r.endpoint}:${r.method}:${r.status_code}:${r.user_segment}`);
    latencies.push(r.latency_ms);
    reqBytes.push(r.request_bytes);
  }
  latencies.sort((a, b) => a - b);
  reqBytes.sort((a, b) => a - b);
  log(`Preprocessing: ${Date.now() - t1} ms  (countMap=${countMap.size}, existsSet=${existsSet.size})`);

  // 5. Answer all queries.
  const t2 = Date.now();
  const answers = queries.map(q => {
    switch (q.op) {
      case "count":
        return countMap.get(`${q.user_segment}:${q.status_code}`) ?? 0;
      case "exists":
        return existsSet.has(`${q.endpoint}:${q.method}:${q.status_code}:${q.user_segment}`) ? 1 : 0;
      case "range_count": {
        const arr = q.field === "latency_ms" ? latencies : reqBytes;
        return rangeCount(arr, q.min, q.max);
      }
      default:
        throw new Error(`Unknown query op: ${q.op}`);
    }
  });
  log(`Query answering: ${Date.now() - t2} ms`);

  // 6. Hash.
  const hash = sha256(answers.map(String).join(","));
  log(`SHA-256: ${hash}`);

  const notes = `O(N+K): hashmap(count), hashset(exists), binary-search sorted arrays(range_count). `
    + `Preprocessing ${Date.now() - t1} ms, queries ${Date.now() - t2} ms, `
    + `bulk fetch ${t1 - t0} ms`;

  const res = await submit("algorithm_answer", hash, notes);
  return { hash, correct: res.correct };
}

// ════════════════════════════════════════════════════════════════════════════
// LAYER 4 — analysis
// Dataset statistics (reviewed by a human — any well-reasoned answer passes).
//
// Data source: GET /api/v1/challenges/ui/dataset (no auth, 500 decrypted records).
// ════════════════════════════════════════════════════════════════════════════

async function solveLayer4() {
  sep("LAYER 4 — analysis");

  const uiRes = await getNoAuth("/api/v1/challenges/ui/dataset");
  const records = uiRes.json().records ?? [];
  log(`UI dataset: ${records.length} records`);

  if (records.length === 0) throw new Error("UI dataset returned 0 records");

  const n      = records.length;
  const fields = Object.keys(records[0]);
  const lines  = [`Dataset: ${n} decrypted records | Fields: ${fields.join(", ")}\n`];

  for (const key of fields) {
    const vals = records.map(r => r[key]);
    const nums = vals.filter(v => typeof v === "number");
    const strs = vals.filter(v => typeof v === "string");

    if (nums.length) {
      const sorted = [...nums].sort((a, b) => a - b);
      const mean   = (nums.reduce((s, v) => s + v, 0) / nums.length).toFixed(1);
      const median = sorted[Math.floor(sorted.length / 2)];
      lines.push(`${key} [numeric n=${nums.length}]: min=${sorted[0]} max=${sorted[sorted.length - 1]} mean=${mean} median=${median}`);
    } else if (strs.length) {
      const uniq = new Set(strs);
      lines.push(`${key} [string n=${strs.length}]: ${uniq.size} unique values`);
      if (uniq.size <= 15) {
        lines.push(`  values: ${[...uniq].sort().join(", ")}`);
      } else {
        const freq = {};
        strs.forEach(s => { freq[s] = (freq[s] || 0) + 1; });
        const top5 = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 5);
        lines.push(`  top-5: ${top5.map(([v, c]) => `${v}(${c})`).join("  ")}`);
      }
    }
  }

  // Distributions.
  const dist = key => records.reduce((m, r) => { m[r[key]] = (m[r[key]] || 0) + 1; return m; }, {});
  lines.push(`\nStatus code distribution: ${JSON.stringify(dist("status_code"))}`);
  lines.push(`Method distribution: ${JSON.stringify(dist("method"))}`);
  lines.push(`User segment distribution: ${JSON.stringify(dist("user_segment"))}`);

  const endpointDist = Object.entries(dist("endpoint")).sort((a, b) => b[1] - a[1]).slice(0, 10);
  lines.push(`Top endpoints: ${endpointDist.map(([e, c]) => `${e}(${c})`).join("  ")}`);

  // Error rate + latency percentiles.
  const errors    = records.filter(r => r.status_code >= 400).length;
  const latSorted = records.map(r => r.latency_ms).sort((a, b) => a - b);
  lines.push(`\nError rate: ${errors}/${n} = ${(errors / n * 100).toFixed(1)}%`);
  lines.push(`Latency p95=${latSorted[Math.floor(n * 0.95)]} ms  p99=${latSorted[Math.floor(n * 0.99)]} ms`);

  const analysisText = lines.join("\n");
  log(analysisText);

  const res = await submit("analysis", analysisText.slice(0, 500), analysisText);
  return { correct: res.correct };
}

// ── Orchestrator ──────────────────────────────────────────────────────────────

async function main() {
  console.log(`\nSE Assessment Solver${DRY_RUN ? " [DRY RUN]" : ""}`);
  console.log(`API key: ${API_KEY.slice(0, 10)}…`);

  try {
    // Layers 1 and 2 share the same encrypted record fetch.
    const l1 = await solveLayer1();
    const l2 = await solveLayer2(l1.records);
    const l3 = await solveLayer3();
    const l4 = await solveLayer4();

    sep("SUMMARY");
    log(`Layer 1  content_hash     ${l1.hash}  ${l1.correct ? "✓" : "?"}`);
    log(`Layer 2  decrypted_hash   ${l2.hash}  ${l2.correct ? "✓" : "?"}`);
    log(`Layer 3  algorithm_answer ${l3.hash}  ${l3.correct ? "✓" : "?"}`);
    log(`Layer 4  analysis         submitted  ${l4.correct ? "✓" : "?"}`);
    console.log();
  } catch (err) {
    console.error(`\nFatal: ${err.message}`);
    if (err.stack) console.error(err.stack);
    process.exit(1);
  }
}

main();
