#!/usr/bin/env node
/**
 * Capture solved-layer results.
 *
 * Re-submits each known-correct answer, captures the full HTTP request +
 * response, and writes results.txt.  Only entries where the server returns
 * "correct": true are saved.
 *
 * Usage:
 *   node capture_results.js <API_KEY> [--out /path/to/results.txt]
 */
"use strict";

const https  = require("https");
const crypto = require("crypto");
const fs     = require("fs");
const path   = require("path");

// ── CLI ───────────────────────────────────────────────────────────────────────

const API_KEY  = process.argv[2] || (() => { try { return require("./environment").API_KEY; } catch { return null; } })();
const outFlag  = process.argv.indexOf("--out");
const OUT_FILE = outFlag !== -1 ? process.argv[outFlag + 1]
                                : path.join(__dirname, "results.txt");
const HOST     = "ca-seassessment-api-dev.happywater-190f264d.northcentralus.azurecontainerapps.io";

if (!API_KEY) {
  console.error("Usage: node capture_results.js <API_KEY> [--out /path/results.txt]");
  process.exit(1);
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function request(method, path, bodyObj = null, noAuth = false) {
  const bodyStr = bodyObj != null ? JSON.stringify(bodyObj) : null;
  const bodyBuf = bodyStr ? Buffer.from(bodyStr) : null;

  const reqHeaders = { "Content-Type": "application/json" };
  if (!noAuth) reqHeaders["Authorization"] = `Bearer ${API_KEY}`;
  if (bodyBuf)  reqHeaders["Content-Length"] = bodyBuf.length;

  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: HOST, port: 443, path, method, headers: reqHeaders }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const resBody = Buffer.concat(chunks).toString("utf8");
        let parsed;
        try { parsed = JSON.parse(resBody); } catch { parsed = resBody; }
        resolve({
          req:  { method, url: `https://${HOST}${path}`, headers: reqHeaders, body: bodyStr },
          res:  { status: res.statusCode, statusText: res.statusMessage || "", headers: res.headers, body: resBody },
          data: parsed,
        });
      });
    });
    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

const get     = p           => request("GET",  p);
const getNA   = p           => request("GET",  p, null, true);
const post    = (p, b)      => request("POST", p, b);
const sha256  = d           => crypto.createHash("sha256").update(d).digest("hex");

// ── Compute Layer 1 hash ──────────────────────────────────────────────────────

async function computeLayer1() {
  const first    = await get("/api/v1/dataset?page=1&page_size=100");
  const { data: page1, total } = first.data;
  const pages    = Math.ceil(total / 100);
  const allB64   = [...page1];

  for (let pg = 2; pg <= pages; pg++) {
    const r = await get(`/api/v1/dataset?page=${pg}&page_size=100`);
    allB64.push(...r.data.data);
  }

  const buffers = allB64.map(b => Buffer.from(b, "base64"));
  return { hash: sha256(Buffer.concat(buffers)), notes: `SHA-256 of ${allB64.length} records × ${buffers[0].length} raw bytes = ${allB64.length * buffers[0].length} bytes concatenated in page order` };
}

// ── Compute Layer 2 hash ──────────────────────────────────────────────────────

async function computeLayer2(encryptedB64) {
  const keyRes    = await get("/api/v1/private-key");
  const privateKey = crypto.createPrivateKey(keyRes.data);   // raw PEM string returned
  // Note: keyRes.data is the parsed JSON — but /api/v1/private-key returns raw PEM text.
  const privateKeyPem = keyRes.res.body;
  const pk = crypto.createPrivateKey(privateKeyPem);

  const plaintexts = encryptedB64.map(b64 => {
    try {
      return crypto.privateDecrypt(
        { key: pk, padding: crypto.constants.RSA_PKCS1_PADDING },
        Buffer.from(b64, "base64"),
      ).toString("utf8");
    } catch {
      return "";
    }
  });

  return { hash: sha256(plaintexts.join("")), notes: "SHA-256 of RSA-PKCS1v1.5 decrypted plaintext strings concatenated in original encrypted-array order" };
}

// ── Compute Layer 3 hash ──────────────────────────────────────────────────────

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

async function computeLayer3() {
  const qRes    = await get("/api/v1/challenges/algorithm/queries");
  const queries = qRes.data.queries;

  const tokRes   = await post("/api/v1/dataset/jumbo/bulk-request", {});
  const bulkPath = tokRes.data.url;

  const bulkRes = await getNA(bulkPath);
  const records = bulkRes.data.records;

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

  const answers = queries.map(q => {
    switch (q.op) {
      case "count":       return countMap.get(`${q.user_segment}:${q.status_code}`) ?? 0;
      case "exists":      return existsSet.has(`${q.endpoint}:${q.method}:${q.status_code}:${q.user_segment}`) ? 1 : 0;
      case "range_count": return rangeCount(q.field === "latency_ms" ? latencies : reqBytes, q.min, q.max);
      default:            throw new Error(`Unknown op: ${q.op}`);
    }
  });

  return { hash: sha256(answers.map(String).join(",")), notes: `O(N+K) solver: HashMap(count), HashSet(exists), sorted-array binary-search(range_count) over ${records.length} jumbo records and ${queries.length} queries` };
}

// ── Compute Layer 4 analysis text ────────────────────────────────────────────

async function computeLayer4() {
  const uiRes  = await getNA("/api/v1/challenges/ui/dataset");
  const recs   = uiRes.data.records ?? [];
  const n      = recs.length;
  const fields = Object.keys(recs[0]);
  const lines  = [`Dataset: ${n} decrypted records | Fields: ${fields.join(", ")}\n`];

  for (const key of fields) {
    const vals = recs.map(r => r[key]);
    const nums = vals.filter(v => typeof v === "number");
    const strs = vals.filter(v => typeof v === "string");
    if (nums.length) {
      const s = [...nums].sort((a, b) => a - b);
      const mean = (nums.reduce((acc, v) => acc + v, 0) / nums.length).toFixed(1);
      lines.push(`${key} [numeric n=${nums.length}]: min=${s[0]} max=${s[s.length - 1]} mean=${mean} median=${s[Math.floor(s.length / 2)]}`);
    } else if (strs.length) {
      const uniq = new Set(strs);
      lines.push(`${key} [string n=${strs.length}]: ${uniq.size} unique values`);
      if (uniq.size <= 15) lines.push(`  values: ${[...uniq].sort().join(", ")}`);
      else {
        const freq = {};
        strs.forEach(s => { freq[s] = (freq[s] || 0) + 1; });
        const top5 = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 5);
        lines.push(`  top-5: ${top5.map(([v, c]) => `${v}(${c})`).join("  ")}`);
      }
    }
  }
  const dist = key => recs.reduce((m, r) => { m[r[key]] = (m[r[key]] || 0) + 1; return m; }, {});
  lines.push(`\nStatus code distribution: ${JSON.stringify(dist("status_code"))}`);
  lines.push(`Method distribution: ${JSON.stringify(dist("method"))}`);
  lines.push(`User segment distribution: ${JSON.stringify(dist("user_segment"))}`);

  const epDist = Object.entries(dist("endpoint")).sort((a, b) => b[1] - a[1]).slice(0, 10);
  lines.push(`Top endpoints: ${epDist.map(([e, c]) => `${e}(${c})`).join("  ")}`);

  const errs      = recs.filter(r => r.status_code >= 400).length;
  const latSorted = recs.map(r => r.latency_ms).sort((a, b) => a - b);
  lines.push(`\nError rate: ${errs}/${n} = ${(errs / n * 100).toFixed(1)}%`);
  lines.push(`Latency p95=${latSorted[Math.floor(n * 0.95)]} ms  p99=${latSorted[Math.floor(n * 0.99)]} ms`);

  const text = lines.join("\n");
  return { value: text.slice(0, 500), notes: text };
}

// ── Format one layer block ────────────────────────────────────────────────────

function formatBlock(layerNum, layerName, submitType, detail) {
  const { req, res } = detail;
  const data = JSON.parse(res.body);
  return [
    "═".repeat(80),
    `LAYER ${layerNum} — ${layerName}`,
    `Submission Type : ${submitType}`,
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
    JSON.stringify(JSON.parse(req.body), null, 2),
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

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log("Computing layer answers from live API...\n");

  // Fetch Layer 1 data (reused by Layer 2).
  const first    = await get("/api/v1/dataset?page=1&page_size=100");
  const { data: page1, total } = first.data;
  const pages    = Math.ceil(total / 100);
  const allB64   = [...page1];
  for (let pg = 2; pg <= pages; pg++) {
    const r = await get(`/api/v1/dataset?page=${pg}&page_size=100`);
    allB64.push(...r.data.data);
  }
  const buffers  = allB64.map(b => Buffer.from(b, "base64"));
  const L1_HASH  = sha256(Buffer.concat(buffers));
  const L1_NOTES = `SHA-256 of ${allB64.length} records × ${buffers[0].length} raw bytes = ${allB64.length * buffers[0].length} bytes concatenated in page order`;
  console.log(`Layer 1 hash: ${L1_HASH}`);

  // Layer 2.
  const keyPem    = (await get("/api/v1/private-key")).res.body;
  const pk        = crypto.createPrivateKey(keyPem);
  const plaintexts = allB64.map(b64 => {
    try { return crypto.privateDecrypt({ key: pk, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(b64, "base64")).toString("utf8"); }
    catch { return ""; }
  });
  const L2_HASH  = sha256(plaintexts.join(""));
  const L2_NOTES = "SHA-256 of RSA-PKCS1v1.5 decrypted plaintext strings concatenated in original encrypted-array order";
  console.log(`Layer 2 hash: ${L2_HASH}`);

  // Layer 3.
  const l3 = await computeLayer3();
  const L3_HASH  = l3.hash;
  const L3_NOTES = l3.notes;
  console.log(`Layer 3 hash: ${L3_HASH}`);

  // Layer 4.
  const l4 = await computeLayer4();
  console.log(`Layer 4 analysis: ${l4.value.slice(0, 80)}…`);

  // Submit each layer and collect correct-only results.
  const layers = [
    { n: 1, name: "Content Hash",    type: "content_hash",    value: L1_HASH,  notes: L1_NOTES },
    { n: 2, name: "Decrypted Hash",  type: "decrypted_hash",  value: L2_HASH,  notes: L2_NOTES },
    { n: 3, name: "Algorithm Answer",type: "algorithm_answer",value: L3_HASH,  notes: L3_NOTES },
    { n: 4, name: "Analysis",        type: "analysis",        value: l4.value, notes: l4.notes },
  ];

  console.log("\nSubmitting...");
  const results = [];
  for (const layer of layers) {
    const detail = await post("/api/v1/submit", { type: layer.type, value: layer.value, notes: layer.notes });
    const correct = detail.data.correct;
    console.log(`  Layer ${layer.n} (${layer.type}) → correct=${correct}  sid=${detail.data.submission_id}`);
    if (correct) results.push({ ...layer, detail });
  }

  if (results.length === 0) {
    console.error("\nNo correct submissions — results.txt not written.");
    process.exit(1);
  }

  // Write file.
  const header = [
    "SE ASSESSMENT — SOLVED LAYER RESULTS",
    `Generated    : ${new Date().toISOString()}`,
    `API Host     : ${HOST}`,
    `Layers saved : ${results.map(r => r.n).join(", ")}`,
    "",
  ].join("\n");

  const body = results.map(r => formatBlock(r.n, r.name, r.type, r.detail)).join("\n");
  fs.writeFileSync(OUT_FILE, header + "\n" + body, "utf8");

  console.log(`\n✓ Wrote ${results.length} layer(s) to ${OUT_FILE}`);
}

main().catch(err => { console.error(err); process.exit(1); });
