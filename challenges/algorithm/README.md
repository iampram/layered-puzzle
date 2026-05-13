# Algorithm Challenge

Solve 10,000 queries against a 50,000-record API log dataset in O(N + K) time.

## Running

```bash
node solver.js <YOUR_API_KEY>
```

Requires Node.js ≥ 14 (uses only built-in `https` and `crypto` modules).

## What it does

1. Fetches 10,000 queries from `/api/v1/challenges/algorithm/queries`
2. Downloads all 50,000 jumbo records in one bulk HTTP call
3. Preprocesses in O(N): builds a hashmap (count), hashset (exists), and two sorted arrays (range_count)
4. Answers all 10,000 queries in O(K log N)
5. Submits `SHA-256(comma-joined decimal answers)` as `algorithm_answer`

See [RATIONALE.md](RATIONALE.md) for benchmark numbers and design tradeoffs.
