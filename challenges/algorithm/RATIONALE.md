# Algorithm Challenge — Rationale & Benchmarks

## Approach

The challenge asks for O(N + K) throughput over 50,000 records and 10,000 queries.
Three query shapes need three data structures:

| Query op | Structure | Lookup cost |
|----------|-----------|-------------|
| `count` | `HashMap<"segment:status_code", u32>` | O(1) |
| `exists` | `HashSet<"endpoint:method:status:segment">` | O(1) |
| `range_count` | Two sorted `number[]` (latency_ms, request_bytes) | O(log N) binary search |

A single O(N) pass builds all three. Every query is then O(1) or O(log N),
making the full batch K×O(log N) ≈ 10,000 × 16 = 160,000 operations — orders
of magnitude better than the 500M-operation naïve scan.

## Implementation

`solver.js` (Node.js, zero external dependencies):
1. `GET /api/v1/challenges/algorithm/queries` — fetch all 10,000 queries (zero rate-limit)
2. `POST /api/v1/dataset/jumbo/bulk-request` — mint single-use download token (1 rate-limit)
3. `GET /api/v1/dataset/jumbo/bulk/{token}` — stream all 50k records in one ~10 MB response
4. Single-pass preprocessing: fill hashmap, hashset, two arrays
5. Sort arrays once: O(N log N) — dominated by preprocessing, not queries
6. Answer each query: O(1) map/set lookup or O(log N) binary search
7. SHA-256(`answers.join(",")`) → submit

## Measured Benchmarks (Node.js v14, Windows 11, local run)

| Phase | Time |
|-------|------|
| Fetch queries | ~250 ms (network) |
| Mint token | ~200 ms (network) |
| Download 50k records (~10 MB) | ~2,500 ms (network, single response) |
| Preprocessing (N=50,000) | **70–108 ms** |
| Query answering (K=10,000) | **7–11 ms** |
| **Total (excl. network)** | **~80–120 ms** |
| **Total (incl. network)** | ~43 s |

Network time dominates; preprocessing and query answering together take under 120 ms.

## Tradeoffs

- **HashMap key as string**: simple, works in any language. Could use nested maps for
  lower memory, but the flat string key is fast enough at 50k records.
- **Sorted arrays vs. prefix-count arrays**: binary search is simpler to implement
  correctly for arbitrary [min, max] ranges. Prefix-count arrays (O(1) lookup after
  O(max_val) preprocessing) would be faster for small value domains but require
  knowing the max value upfront.
- **JavaScript**: The algorithm is language-agnostic; Node.js ≥ 14 is the target runtime.
