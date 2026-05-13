#!/usr/bin/env node
/**
 * SE Assessment — full 4-layer solver
 *
 * Solves all 4 layers, submits each answer, and writes results.txt with the
 * full HTTP request/response for every correct submission — all in one run.
 *
 * Usage:
 *   node main.js [API_KEY] [--dry-run] [--out /path/results.txt]
 *   API_KEY falls back to environment.js when omitted.
 */
"use strict";

const https  = require("https");
const crypto = require("crypto");
const fs     = require("fs");
const path   = require("path");

// ── CLI ──────────────────────────────────────────────────────────────────────

const _cliKey = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : null;
const API_KEY = _cliKey || (() => { try { return require("./environment").API_KEY; } catch { return null; } })();
const DRY_RUN = process.argv.includes("--dry-run");
const outFlag = process.argv.indexOf("--out");
const OUT_FILE = outFlag !== -1 ? process.argv[outFlag + 1] : path.join(__dirname, "results.txt");

if (!API_KEY) {
  console.error("Usage: node main.js [API_KEY] [--dry-run] [--out /path/results.txt]");
  process.exit(1);
}

const HOST = "ca-seassessment-api-dev.happywater-190f264d.northcentralus.azurecontainerapps.io";

// ── HTTP client ──────────────────────────────────────────────────────────────

function request(method, reqPath, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const bodyBuf = body != null ? Buffer.from(JSON.stringify(body)) : null;
    const headers = { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json", ...extraHeaders };
    if (bodyBuf) headers["Content-Length"] = bodyBuf.length;

    const req = https.request({ hostname: HOST, port: 443, path: reqPath, method, headers }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({
          status:     res.statusCode,
          statusText: res.statusMessage || "",
          headers:    res.headers,
          body:       text,
          json:       () => JSON.parse(text),
          _req:       { method, url: `https://${HOST}${reqPath}`, headers, bodyStr: bodyBuf ? JSON.stringify(body) : null },
        });
      });
    });

    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

const get  = p        => request("GET",  p);
const post = (p, b)   => request("POST", p, b);

function getNoAuth(p) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: HOST, port: 443, path: p, method: "GET" }, res => {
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

// ── Helpers ──────────────────────────────────────────────────────────────────

const sha256 = data  => crypto.createHash("sha256").update(data).digest("hex");
const sep    = label => console.log(`\n${"─".repeat(60)}\n  ${label}\n${"─".repeat(60)}`);
const log    = msg   => console.log(`  ${msg}`);

// ── Submit ───────────────────────────────────────────────────────────────────

async function submit(type, value, notes = "") {
  if (DRY_RUN) {
    log(`[dry-run] would submit type=${type} value=${value.slice(0, 64)}…`);
    return { correct: null, submission_id: "dry-run", _detail: null };
  }
  const bodyObj = { type, value };
  if (notes) bodyObj.notes = notes.slice(0, 8192);

  const res  = await post("/api/v1/submit", bodyObj);
  const data = res.json();
  log(`  submit(${type}) → ${res.status} ${data.correct ? "✓ CORRECT" : "✗ wrong"}  [sid=${data.submission_id}]`);

  return {
    ...data,
    _detail: {
      req: res._req,
      res: { status: res.status, statusText: res.statusText, headers: res.headers, body: res.body },
    },
  };
}

// ── Results file ─────────────────────────────────────────────────────────────

function formatBlock(n, name, type, detail) {
  const { req, res } = detail;
  const data = JSON.parse(res.body);
  return [
    "═".repeat(80),
    `LAYER ${n} — ${name}`,
    `Submission Type : ${type}`,
    `Timestamp       : ${new Date().toISOString()}`,
    `Correct         : ${data.correct}`,
    `Submission ID   : ${data.submission_id ?? "N/A"}`,
    "═".repeat(80),
    "",
    "── REQUEST ─────────────────────────────────────────────────────────────────",
    `${req.method} ${req.url}`,
    "",
    "Request Headers:",
    ...Object.entries(req.headers).map(([k, v]) => `  ${k}: ${v}`),
    "",
    "Request Body:",
    JSON.stringify(JSON.parse(req.bodyStr), null, 2),
    "",
    "── RESPONSE ────────────────────────────────────────────────────────────────",
    `HTTP ${res.status} ${res.statusText}`,
    "",
    "Response Headers:",
    ...Object.entries(res.headers).map(([k, v]) => `  ${k}: ${v}`),
    "",
    "Response Body:",
    JSON.stringify(data, null, 2),
    "",
  ].join("\n");
}

function writeResults(layers) {
  const correct = layers.filter(l => l.correct && l.detail);
  if (correct.length === 0) return;
  const header = [
    "SE ASSESSMENT — SOLVED LAYER RESULTS",
    `Generated    : ${new Date().toISOString()}`,
    `API Host     : ${HOST}`,
    `Layers saved : ${correct.map(l => l.n).join(", ")}`,
    "",
  ].join("\n");
  const body = correct.map(l => formatBlock(l.n, l.name, l.type, l.detail)).join("\n");
  fs.writeFileSync(OUT_FILE, header + "\n" + body, "utf8");
  log(`Results written to ${OUT_FILE}`);
}

// ════════════════════════════════════════════════════════════════════════════
// LAYER 1 — content_hash
// ════════════════════════════════════════════════════════════════════════════

async function solveLayer1() {
  sep("LAYER 1 — content_hash");

  const first = await get("/api/v1/dataset?page=1&page_size=100");
  const { data: firstPage, total } = first.json();
  const pageCount = Math.ceil(total / 100);
  log(`Total records: ${total}  →  ${pageCount} page(s) of 100`);

  const allBase64 = [...firstPage];
  for (let pg = 2; pg <= pageCount; pg++) {
    const r = await get(`/api/v1/dataset?page=${pg}&page_size=100`);
    if (r.status !== 200) throw new Error(`Dataset page ${pg} failed: ${r.status}`);
    allBase64.push(...r.json().data);
  }
  log(`Fetched ${allBase64.length} records`);

  const buffers    = allBase64.map(b64 => Buffer.from(b64, "base64"));
  const totalBytes = buffers.reduce((s, b) => s + b.length, 0);
  log(`Record size: ${buffers[0].length} bytes each  →  ${totalBytes} bytes total`);

  const hash = sha256(Buffer.concat(buffers));
  log(`SHA-256: ${hash}`);

  const res = await submit(
    "content_hash", hash,
    `SHA-256 of ${allBase64.length} records × ${buffers[0].length} raw bytes = ${totalBytes} bytes concatenated in page order`,
  );
  return { hash, records: allBase64, correct: res.correct, detail: res._detail };
}

// ════════════════════════════════════════════════════════════════════════════
// LAYER 2 — decrypted_hash
// ════════════════════════════════════════════════════════════════════════════

async function solveLayer2(encryptedRecords) {
  sep("LAYER 2 — decrypted_hash");

  const keyRes = await get("/api/v1/private-key");
  if (keyRes.status !== 200) throw new Error(`Private key fetch failed: ${keyRes.status}`);
  const privateKey = crypto.createPrivateKey(keyRes.body);
  log(`Private key loaded (${keyRes.body.length} chars)`);

  const plaintexts = [];
  let failures = 0;
  for (const b64 of encryptedRecords) {
    try {
      plaintexts.push(
        crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(b64, "base64"))
          .toString("utf8"),
      );
    } catch {
      failures++;
      plaintexts.push("");
    }
  }
  log(`Decrypted: ${plaintexts.filter(Boolean).length}/${encryptedRecords.length}  (${failures} failures)`);

  const sample = JSON.parse(plaintexts[0]);
  log(`Fields: ${Object.keys(sample).join(", ")}`);
  log(`Sample[0]: endpoint=${sample.endpoint}  status=${sample.status_code}  segment=${sample.user_segment}`);

  const hash = sha256(plaintexts.join(""));
  log(`SHA-256: ${hash}`);

  const res = await submit(
    "decrypted_hash", hash,
    "SHA-256 of the 500 RSA-PKCS1v1.5-decrypted plaintext JSON strings concatenated in original encrypted-array order",
  );

  const records = plaintexts.map(t => { try { return JSON.parse(t); } catch { return null; } }).filter(Boolean);
  return { hash, records, correct: res.correct, detail: res._detail };
}

// ════════════════════════════════════════════════════════════════════════════
// LAYER 3 — algorithm_answer
// ════════════════════════════════════════════════════════════════════════════

function rangeCount(sortedArr, lo, hi) {
  let left = 0, right = sortedArr.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (sortedArr[mid] < lo) left = mid + 1; else right = mid;
  }
  const start = left;
  left = 0; right = sortedArr.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (sortedArr[mid] <= hi) left = mid + 1; else right = mid;
  }
  return left - start;
}

async function solveLayer3() {
  sep("LAYER 3 — algorithm_answer");

  const qRes = await get("/api/v1/challenges/algorithm/queries");
  const { queries, count: qCount } = qRes.json();
  const opDist = queries.reduce((m, q) => { m[q.op] = (m[q.op] || 0) + 1; return m; }, {});
  log(`Queries: ${qCount}  ops=${JSON.stringify(opDist)}`);

  const tokRes = await post("/api/v1/dataset/jumbo/bulk-request", {});
  const { token, url: bulkPath } = tokRes.json();
  log(`Bulk token: ${token}`);

  const t0 = Date.now();
  const bulkRes = await getNoAuth(bulkPath);
  if (bulkRes.status !== 200) throw new Error(`Bulk download failed: ${bulkRes.status}`);
  const { records } = bulkRes.json();
  log(`Downloaded ${records.length} jumbo records in ${Date.now() - t0} ms`);

  const t1 = Date.now();
  const countMap  = new Map();
  const existsSet = new Set();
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

  const t2 = Date.now();
  const answers = queries.map(q => {
    switch (q.op) {
      case "count":       return countMap.get(`${q.user_segment}:${q.status_code}`) ?? 0;
      case "exists":      return existsSet.has(`${q.endpoint}:${q.method}:${q.status_code}:${q.user_segment}`) ? 1 : 0;
      case "range_count": return rangeCount(q.field === "latency_ms" ? latencies : reqBytes, q.min, q.max);
      default:            throw new Error(`Unknown query op: ${q.op}`);
    }
  });
  log(`Query answering: ${Date.now() - t2} ms`);

  const hash = sha256(answers.map(String).join(","));
  log(`SHA-256: ${hash}`);

  const notes = `O(N+K): hashmap(count), hashset(exists), binary-search sorted arrays(range_count). `
    + `Preprocessing ${Date.now() - t1} ms, queries ${Date.now() - t2} ms, bulk fetch ${t1 - t0} ms`;

  const res = await submit("algorithm_answer", hash, notes);
  return { hash, correct: res.correct, detail: res._detail };
}

// ════════════════════════════════════════════════════════════════════════════
// LAYER 4 — analysis
// ════════════════════════════════════════════════════════════════════════════

async function solveLayer4() {
  sep("LAYER 4 — analysis");

  const uiRes  = await getNoAuth("/api/v1/challenges/ui/dataset");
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
      lines.push(`${key} [numeric n=${nums.length}]: min=${sorted[0]} max=${sorted[sorted.length - 1]} mean=${mean} median=${sorted[Math.floor(sorted.length / 2)]}`);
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

  const dist = key => records.reduce((m, r) => { m[r[key]] = (m[r[key]] || 0) + 1; return m; }, {});
  lines.push(`\nStatus code distribution: ${JSON.stringify(dist("status_code"))}`);
  lines.push(`Method distribution: ${JSON.stringify(dist("method"))}`);
  lines.push(`User segment distribution: ${JSON.stringify(dist("user_segment"))}`);

  const endpointDist = Object.entries(dist("endpoint")).sort((a, b) => b[1] - a[1]).slice(0, 10);
  lines.push(`Top endpoints: ${endpointDist.map(([e, c]) => `${e}(${c})`).join("  ")}`);

  const errors    = records.filter(r => r.status_code >= 400).length;
  const latSorted = records.map(r => r.latency_ms).sort((a, b) => a - b);
  lines.push(`\nError rate: ${errors}/${n} = ${(errors / n * 100).toFixed(1)}%`);
  lines.push(`Latency p95=${latSorted[Math.floor(n * 0.95)]} ms  p99=${latSorted[Math.floor(n * 0.99)]} ms`);

  const analysisText = lines.join("\n");
  log(analysisText);

  const res = await submit("analysis", analysisText.slice(0, 500), analysisText);
  return { correct: res.correct, detail: res._detail };
}

// ── Orchestrator ──────────────────────────────────────────────────────────────

async function main() {
  console.log(`\nSE Assessment Solver${DRY_RUN ? " [DRY RUN]" : ""}`);
  console.log(`API key: ${API_KEY.slice(0, 10)}…`);

  try {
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

    if (!DRY_RUN) {
      writeResults([
        { n: 1, name: "Content Hash",     type: "content_hash",     correct: l1.correct, detail: l1.detail },
        { n: 2, name: "Decrypted Hash",   type: "decrypted_hash",   correct: l2.correct, detail: l2.detail },
        { n: 3, name: "Algorithm Answer", type: "algorithm_answer", correct: l3.correct, detail: l3.detail },
        { n: 4, name: "Analysis",         type: "analysis",         correct: l4.correct, detail: l4.detail },
      ]);
    }
  } catch (err) {
    console.error(`\nFatal: ${err.message}`);
    if (err.stack) console.error(err.stack);
    process.exit(1);
  }
}

main();
