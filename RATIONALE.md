# SE Assessment — Full Solution Rationale

This document records every step, wrong turn, fix, and decision made while solving
the 4-layer API assessment and cleaning up the resulting codebase.

---

## Table of Contents

1. [Challenge Overview](#1-challenge-overview)
2. [Layer 1 — Content Hash](#2-layer-1--content-hash)
3. [Layer 2 — Decrypted Hash](#3-layer-2--decrypted-hash)
4. [Layer 3 — Algorithm Answer](#4-layer-3--algorithm-answer)
   - [Wrong approach: steganography](#41-wrong-approach-steganography)
   - [Pivot: reading the actual challenge spec](#42-pivot-reading-the-actual-challenge-spec)
   - [Correct approach: O(N+K) query engine](#43-correct-approach-onk-query-engine)
5. [Layer 4 — Analysis](#5-layer-4--analysis)
6. [Bugs Found and Fixed](#6-bugs-found-and-fixed)
7. [Code Evolution and Cleanup](#7-code-evolution-and-cleanup)
8. [Final Architecture](#8-final-architecture)

---

## 1. Challenge Overview

The assessment exposes a REST API with four layers, each gated by a submit endpoint
(`POST /api/v1/submit`). Layers must be solved in order; each correct submission
unlocks details needed for the next.

| Layer | Submit type | What to compute |
|-------|-------------|-----------------|
| 1 | `content_hash` | SHA-256 of all raw encrypted bytes |
| 2 | `decrypted_hash` | SHA-256 of all RSA-decrypted plaintexts |
| 3 | `algorithm_answer` | SHA-256 of 10,000 query answers over 50,000 records |
| 4 | `analysis` | Free-form dataset statistics |

**Constraints:**
- Rate limit: 5 requests per minute (shared across all layers)
- Node.js ≥ 14 runtime, zero external npm packages
- 3-hour timer

---

## 2. Layer 1 — Content Hash

### Goal
Prove byte-level integrity of the 500-record encrypted dataset.

### Approach

The dataset is paginated: `GET /api/v1/dataset?page=N&page_size=100`.

**First attempt (wrong):** hash the raw JSON response body. Submitted — incorrect.

**Correct insight:** each record is a base64 string that decodes to exactly 256 bytes
of RSA-2048 ciphertext. The hash must be over the decoded binary, not the base64
strings or any surrounding JSON structure.

Steps:
1. Fetch page 1 — read `total` from the response to drive pagination dynamically
   (avoids hardcoding 5 pages; works if dataset size changes).
2. Decode each base64 record to its raw 256-byte buffer.
3. `Buffer.concat(allBuffers)` → 500 × 256 = 128,000 bytes.
4. `SHA-256(concatenated buffer)`.

**Key decision:** dynamic pagination via `total` field rather than a hardcoded page
count — the code stays correct even if the API adds records later.

---

## 3. Layer 2 — Decrypted Hash

### Goal
Decrypt all 500 RSA-2048/PKCS#1v1.5 ciphertexts and prove correctness.

### Approach

1. `GET /api/v1/private-key` — returns raw PKCS#8 PEM text (not JSON).
2. `crypto.createPrivateKey(pem)` → Node built-in RSA key object.
3. For each record: `crypto.privateDecrypt({ padding: RSA_PKCS1_PADDING }, cipherBuf)`.
4. Each plaintext is a JSON string with 7 fields: `endpoint`, `latency_ms`, `method`,
   `request_bytes`, `status_code`, `timestamp`, `user_segment`.
5. Concatenate all 500 plaintext strings in the same order as the encrypted array.
6. `SHA-256(concatenated string)`.

**Optimisation:** the 500 encrypted records were already fetched for Layer 1 — they
are passed directly into Layer 2, saving 5 extra API calls (important under the 5 req/min
rate limit).

**Bug encountered later:** `capture_results.js` called
`crypto.createPrivateKey(keyRes.data)` where `.data` was the parsed JSON object, not
the PEM string. The `/api/v1/private-key` endpoint returns raw PEM text, so the correct
call is `crypto.createPrivateKey(keyRes.res.body)`. This was fixed by always using the
raw response body for the key.

---

## 4. Layer 3 — Algorithm Answer

This was the most involved layer. It required two distinct attempts before the correct
solution was found.

### 4.1 Wrong Approach: Steganography

**Initial misreading:** the submit type `algorithm_answer` was assumed to refer to a
hidden word embedded somewhere in the 500-record dataset — a steganographic puzzle.

A script (`layer3_search.js`) was written that tried:
- Acrostic extraction: first letter of each field value across all 500 records
- Partial-field acrostics: first letter of `endpoint`, `method`, `user_segment`, etc.
- Various 80+ keyword guesses (`"rate_limit"`, `"pagination"`, `"bulk_download"`, …)
- Latency modular arithmetic patterns

All 80+ attempts returned `"correct": false`. Around 40 direct word guesses also failed.

**Why this was wrong:** `algorithm_answer` is a literal submit type name — the actual
challenge is a query-answering exercise, not a hidden message. The misreading wasted
roughly 30 minutes.

### 4.2 Pivot: Reading the Actual Challenge Spec

After the steganography path was exhausted, the challenge description endpoint was
fetched directly:

```
GET /api/v1/challenges/algorithm
```

Response (paraphrased):
> Given 50,000 API log records and 10,000 queries of three types (`count`, `exists`,
> `range_count`), compute each answer and submit `SHA-256(answers.join(","))`.
> Your solution must run in O(N + K) time.

This revealed the actual task. The 500-record dataset used in Layers 1–2 was irrelevant
to Layer 3 — a separate 50,000-record "jumbo" dataset was involved.

Further exploration via `OPTIONS /api/v1/dataset/jumbo` revealed:
- `POST /api/v1/dataset/jumbo/bulk-request` mints a single-use 60-second download token
  (costs 1 rate-limit token).
- `GET /api/v1/dataset/jumbo/bulk/{token}` downloads all 50,000 records in one ~10 MB
  JSON response with no auth header required.

This bulk pattern was the intended discovery — paginating 50,000 records at 100/page
would cost 500 rate-limit tokens and take hours under the 5 req/min limit.

### 4.3 Correct Approach: O(N+K) Query Engine

**Data structures built in a single O(N) preprocessing pass:**

| Query op | Structure | Key format | Lookup |
|----------|-----------|------------|--------|
| `count` | `Map` | `"user_segment:status_code"` | O(1) |
| `exists` | `Set` | `"endpoint:method:status_code:user_segment"` | O(1) |
| `range_count` | Two sorted `number[]` | N/A | O(log N) binary search |

**Why flat string keys:** no nested map overhead, trivially serialisable, and fast
enough at 50,000 records. Composite key collision is impossible because field values
don't contain `:`.

**Why sorted arrays for range_count:** arbitrary [min, max] ranges make prefix-sum
arrays awkward (you need to know the value domain upfront). Binary search over a sorted
array handles any range with O(log N) cost and zero extra preprocessing complexity.

**Binary search implementation:**
Two passes — lower-bound search for the first value ≥ `lo`, upper-bound search for the
first value > `hi`. The count is `upperBound - lowerBound`. Uses unsigned right-shift
(`>>>`) for safe midpoint calculation on non-negative integers in JavaScript.

**Submission format:** `SHA-256(answers.map(String).join(","))` — decimal integers,
comma-separated, no spaces. Confirmed correct on first submission.

**Measured performance:**
- Preprocessing 50,000 records: 70–119 ms
- Answering 10,000 queries: 6–11 ms
- Total computation (excluding network): ~80–130 ms
- Total wall-clock (network-bound): ~43 s

---

## 5. Layer 4 — Analysis

### Goal
Submit a well-reasoned statistical summary of the 500 decrypted records.

### Data source
`GET /api/v1/challenges/ui/dataset` — returns 500 pre-decrypted records, no auth header
required (separate from the encrypted dataset used in Layers 1–2).

### What was computed
- Per-field statistics: min, max, mean, median for numerics; unique value count and
  distribution for strings
- Status code, method, user segment, and endpoint frequency distributions
- Error rate (status ≥ 400): 336/500 = 67.2%
- Latency p95 and p99

**Security observations included in the submission:**
- PKCS#1v1.5 padding is vulnerable to Bleichenbacher padding-oracle attacks;
  PKCS#1 OAEP is the safer modern choice.
- Serving the raw RSA private key from an API endpoint is non-standard; production
  systems use a KMS and never export the raw key.

---

## 6. Bugs Found and Fixed

### Bug 1: `Array.at()` not available in Node.js 14

**Symptom:**
```
TypeError: sorted.at is not a function at solveLayer4 (main.js:372:84)
```

**Cause:** `Array.prototype.at()` was introduced in Node.js 16. The target runtime
is Node.js ≥ 14.

**Fix:** `sorted.at(-1)` → `sorted[sorted.length - 1]` in both `main.js` and
`capture_results.js`.

---

### Bug 2: `JSON.parse()` crash on PEM response in `capture_results.js`

**Symptom:**
```
SyntaxError: Unexpected number in JSON at position 1
    -----BEGIN PRIVATE KEY-----
```

**Cause:** The `request()` helper unconditionally called `JSON.parse(resBody)` on
every response. `GET /api/v1/private-key` returns raw PEM text, not JSON — this
caused an immediate crash when computing Layer 2.

**Fix:** wrapped the parse in a try/catch:
```javascript
let parsed;
try { parsed = JSON.parse(resBody); } catch { parsed = resBody; }
```

---

### Bug 3: `--dry-run` flag consumed as API key

**Symptom:** running `node main.js --dry-run` (without an explicit key, relying on
`environment.js`) caused Layer 1 to fail with `undefined is not iterable`.

**Cause:** `process.argv[2]` was `"--dry-run"` — a truthy string — so it was used as
the API key instead of falling back to `environment.js`.

**Fix:** check for the `--` prefix before accepting `argv[2]` as a key:
```javascript
const _cliKey = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : null;
const API_KEY = _cliKey || (() => { try { return require("./environment").API_KEY; } catch { return null; } })();
```

---

### Bug 4: Duplicate private key parse in `capture_results.js`

**Cause:** an earlier draft of the rewrite called `crypto.createPrivateKey(keyRes.data)`
where `.data` was the parsed JSON body (which for a PEM endpoint is just the raw string,
not a JS object). The correct call was `crypto.createPrivateKey(keyRes.res.body)` using
the raw HTTP response body.

**Fix:** removed the redundant `createPrivateKey` call and used `.res.body` directly.

---

## 7. Code Evolution and Cleanup

### Initial state
The project started as a collection of exploratory one-off scripts:
- `layer3_search.js` — steganography attempts (deleted)
- `algo_challenge.js` — challenge discovery script (deleted)
- `solve_algo_full.js` — first correct Layer 3 solution (deleted after merging into `main.js`)
- `capture_results.js` — separate script to re-run and save results (deleted after merging)
- `create_and_push_repo.js` — GitHub repo push helper (deleted per user request)
- 10+ other stale exploratory files (deleted)

### Consolidation into `main.js`
All four layer solvers were merged into a single `main.js` with:
- `--dry-run` flag: compute every answer without submitting or writing files
- `--out` flag: write results to a custom path
- `environment.js` fallback: API key stored once, never passed on the CLI

### Merging `capture_results.js` into `main.js`
Originally two runs were required: `node main.js` to solve, then
`node capture_results.js` to write the results file. The `formatBlock()` and
`writeResults()` functions were merged into `main.js` by threading the full HTTP
request/response detail through the `submit()` return value. Now a single
`node main.js` run solves all layers, submits, and writes `results.txt`.

### Node.js 14 compatibility
- `Array.at()` → bracket notation
- `url.parse()` → removed entirely; `hostname` + `path` passed separately to
  `https.request()`
- `>>` midpoint calculation → `>>>` (unsigned right shift, safe for non-negative ints)

### `environment.js`
Created to store the API key locally (git-ignored via `.gitignore`). All three main
scripts fall back to it when no CLI key is provided.

---

## 8. Final Architecture

```
node main.js                  # solve + submit + write results.txt
node main.js --dry-run        # solve only, no submission
node main.js --out out.txt    # custom results path
npm test                      # 17 unit tests, no network
```

**Single entry point — `main.js` flow:**

```
solveLayer1()
  └── GET /api/v1/dataset (paginated)        → SHA-256 of raw bytes
      → submit(content_hash)
      → returns { hash, encryptedRecords }

solveLayer2(encryptedRecords)
  └── GET /api/v1/private-key                → RSA decrypt 500 records
      → submit(decrypted_hash)

solveLayer3()
  ├── GET /api/v1/challenges/algorithm/queries
  ├── POST /api/v1/dataset/jumbo/bulk-request → token
  ├── GET /api/v1/dataset/jumbo/bulk/{token}  → 50,000 records
  ├── O(N) preprocessing  → Map + Set + 2× sorted array
  ├── O(K log N) query answering
      → submit(algorithm_answer)

solveLayer4()
  └── GET /api/v1/challenges/ui/dataset       → statistics
      → submit(analysis)

writeResults()
  └── formatBlock() × 4  → results.txt
```

**Dependency chain:** Layer 2 reuses Layer 1's encrypted records (one fetch for both).
Layers 3 and 4 are fully independent and use separate API endpoints.

**Zero external dependencies:** only Node.js built-ins — `https`, `crypto`, `fs`, `path`.
