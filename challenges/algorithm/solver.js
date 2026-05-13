#!/usr/bin/env node
/**
 * Algorithm Challenge Solver — standalone (Layer 3)
 *
 * Solves 10,000 queries against a 50,000-record jumbo dataset in O(N + K) time.
 *
 * Data structures built in one O(N) preprocessing pass:
 *   countMap  Map<"segment:status_code", number>        O(1) count lookup
 *   existsSet Set<"endpoint:method:status:segment">     O(1) membership test
 *   latencies number[] (sorted)                         O(log N) range_count
 *   reqBytes  number[] (sorted)                         O(log N) range_count
 *
 * Usage: node solver.js <API_KEY>
 */
"use strict";

const https  = require("https");
const crypto = require("crypto");

const API_KEY = process.argv[2];
const HOST    = "ca-seassessment-api-dev.happywater-190f264d.northcentralus.azurecontainerapps.io";

if (!API_KEY) {
  console.error("Usage: node solver.js <API_KEY>");
  process.exit(1);
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function get(path, auth = true) {
  return new Promise((resolve, reject) => {
    const headers = auth ? { Authorization: `Bearer ${API_KEY}` } : {};
    const req = https.request({ hostname: HOST, port: 443, path, method: "GET", headers }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, text, json: () => JSON.parse(text) });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

function post(path, body) {
  const buf = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: HOST, port: 443, path, method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json", "Content-Length": buf.length },
    }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, text, json: () => JSON.parse(text) });
      });
    });
    req.on("error", reject);
    req.write(buf);
    req.end();
  });
}

// ── Binary search: count of values in [lo, hi] inclusive ────────────────────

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

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const t0 = Date.now();

  // 1. Queries — zero rate-limit cost, deterministic per candidate.
  console.log("Fetching queries...");
  const { queries } = (await get("/api/v1/challenges/algorithm/queries")).json();
  console.log(`  ${queries.length} queries`);

  // 2. Mint single-use bulk-download token (costs 1 rate-limit token).
  console.log("Minting bulk-download token...");
  const { url: bulkPath } = (await post("/api/v1/dataset/jumbo/bulk-request", {})).json();

  // 3. Download all 50,000 records in one response (~10 MB). No auth required.
  console.log("Downloading 50,000-record jumbo dataset...");
  const t1 = Date.now();
  const { records } = (await get(bulkPath, false)).json();
  console.log(`  ${records.length} records in ${Date.now() - t1} ms`);

  // 4. O(N) preprocessing pass.
  console.log("Preprocessing...");
  const t2 = Date.now();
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
  console.log(`  Done in ${Date.now() - t2} ms`);

  // 5. Answer all queries.
  console.log("Answering queries...");
  const t3 = Date.now();
  const answers = queries.map(q => {
    switch (q.op) {
      case "count":
        return countMap.get(`${q.user_segment}:${q.status_code}`) ?? 0;
      case "exists":
        return existsSet.has(`${q.endpoint}:${q.method}:${q.status_code}:${q.user_segment}`) ? 1 : 0;
      case "range_count":
        return rangeCount(q.field === "latency_ms" ? latencies : reqBytes, q.min, q.max);
      default:
        throw new Error(`Unknown op: ${q.op}`);
    }
  });
  console.log(`  ${answers.length} queries answered in ${Date.now() - t3} ms`);

  // 6. SHA-256 of comma-joined decimal answers.
  const digest = crypto.createHash("sha256").update(answers.map(String).join(",")).digest("hex");
  console.log(`  SHA-256: ${digest}`);

  // 7. Submit.
  console.log("Submitting...");
  const notes = `O(N+K): hashmap(count), hashset(exists), binary-search(range_count). `
    + `Preprocessing ${Date.now() - t2} ms, queries ${Date.now() - t3} ms, total ${Date.now() - t0} ms`;
  const sub = (await post("/api/v1/submit", { type: "algorithm_answer", value: digest, notes })).json();

  if (sub.correct) {
    console.log(`\n✓ CORRECT  [sid=${sub.submission_id}]  total=${Date.now() - t0} ms`);
  } else {
    console.log(`\n✗ Wrong: ${JSON.stringify(sub)}`);
    process.exit(1);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
