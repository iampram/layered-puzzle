#!/usr/bin/env node
/**
 * Unit tests for the algorithm challenge solver.
 * Uses a tiny hand-crafted dataset — no network calls.
 */
"use strict";

// ── Inline the core logic under test ─────────────────────────────────────────

function rangeCount(sortedArr, lo, hi) {
  let left = 0, right = sortedArr.length;
  while (left < right) {
    const mid = (left + right) >> 1;
    if (sortedArr[mid] < lo) left = mid + 1;
    else right = mid;
  }
  const start = left;
  left = 0; right = sortedArr.length;
  while (left < right) {
    const mid = (left + right) >> 1;
    if (sortedArr[mid] <= hi) left = mid + 1;
    else right = mid;
  }
  return left - start;
}

function buildIndexes(records) {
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
  return { countMap, existsSet, latencies, reqBytes };
}

function answer(idx, q) {
  const { countMap, existsSet, latencies, reqBytes } = idx;
  if (q.op === "count")
    return countMap.get(`${q.user_segment}:${q.status_code}`) || 0;
  if (q.op === "exists")
    return existsSet.has(`${q.endpoint}:${q.method}:${q.status_code}:${q.user_segment}`) ? 1 : 0;
  if (q.op === "range_count") {
    const arr = q.field === "latency_ms" ? latencies : reqBytes;
    return rangeCount(arr, q.min, q.max);
  }
  throw new Error(`Unknown op: ${q.op}`);
}

// ── Test fixtures ─────────────────────────────────────────────────────────────

const RECORDS = [
  { endpoint: "/api/v1/orders", method: "GET",  status_code: 200, user_segment: "trial",      latency_ms: 100, request_bytes: 512  },
  { endpoint: "/api/v1/orders", method: "GET",  status_code: 200, user_segment: "trial",      latency_ms: 200, request_bytes: 1024 },
  { endpoint: "/api/v1/login",  method: "POST", status_code: 401, user_segment: "enterprise", latency_ms: 50,  request_bytes: 256  },
  { endpoint: "/api/v1/login",  method: "POST", status_code: 200, user_segment: "enterprise", latency_ms: 300, request_bytes: 300  },
  { endpoint: "/api/v1/search", method: "GET",  status_code: 500, user_segment: "trial",      latency_ms: 999, request_bytes: 800  },
];

const IDX = buildIndexes(RECORDS);

// ── Test harness ──────────────────────────────────────────────────────────────

let passed = 0, failed = 0;

function assert(label, got, expected) {
  if (got === expected) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}: expected ${expected}, got ${got}`);
    failed++;
  }
}

// ── count tests ───────────────────────────────────────────────────────────────

console.log("\ncount:");
assert("count trial+200",      answer(IDX, { op:"count", user_segment:"trial",      status_code:200 }), 2);
assert("count enterprise+401", answer(IDX, { op:"count", user_segment:"enterprise", status_code:401 }), 1);
assert("count enterprise+200", answer(IDX, { op:"count", user_segment:"enterprise", status_code:200 }), 1);
assert("count trial+500",      answer(IDX, { op:"count", user_segment:"trial",      status_code:500 }), 1);
assert("count trial+404 (0)",  answer(IDX, { op:"count", user_segment:"trial",      status_code:404 }), 0);

// ── exists tests ──────────────────────────────────────────────────────────────

console.log("\nexists:");
assert("exists orders GET 200 trial (1)",       answer(IDX, { op:"exists", endpoint:"/api/v1/orders", method:"GET",  status_code:200, user_segment:"trial" }), 1);
assert("exists login POST 401 enterprise (1)",  answer(IDX, { op:"exists", endpoint:"/api/v1/login",  method:"POST", status_code:401, user_segment:"enterprise" }), 1);
assert("exists login GET 401 enterprise (0)",   answer(IDX, { op:"exists", endpoint:"/api/v1/login",  method:"GET",  status_code:401, user_segment:"enterprise" }), 0);  // wrong method
assert("exists orders POST 200 trial (0)",      answer(IDX, { op:"exists", endpoint:"/api/v1/orders", method:"POST", status_code:200, user_segment:"trial" }), 0);  // wrong method
assert("exists missing endpoint (0)",           answer(IDX, { op:"exists", endpoint:"/api/v1/users",  method:"GET",  status_code:200, user_segment:"trial" }), 0);

// ── range_count tests ─────────────────────────────────────────────────────────

console.log("\nrange_count:");
// latency_ms sorted: [50, 100, 200, 300, 999]
assert("range latency [100,300]",  answer(IDX, { op:"range_count", field:"latency_ms",    min:100, max:300 }), 3);
assert("range latency [50,50]",    answer(IDX, { op:"range_count", field:"latency_ms",    min:50,  max:50  }), 1);
assert("range latency [1000,2000]",answer(IDX, { op:"range_count", field:"latency_ms",    min:1000,max:2000}), 0);
assert("range latency [1,9999]",   answer(IDX, { op:"range_count", field:"latency_ms",    min:1,   max:9999}), 5);
// request_bytes sorted: [256, 300, 512, 800, 1024]
assert("range bytes [256,512]",    answer(IDX, { op:"range_count", field:"request_bytes", min:256, max:512 }), 3);
assert("range bytes [1024,1024]",  answer(IDX, { op:"range_count", field:"request_bytes", min:1024,max:1024}), 1);
assert("range bytes [0,100]",      answer(IDX, { op:"range_count", field:"request_bytes", min:0,   max:100 }), 0);

// ── Summary ───────────────────────────────────────────────────────────────────

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
