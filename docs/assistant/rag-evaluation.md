# RAG retrieval evaluation

## Reproducible inputs

`apps/api/src/rag/fixtures/inventory.json` contains four synthetic boxes and 24 items. `queries.json` contains 26 labelled requests: 20 expected to find a source (including two location-filtered box requests) and 6 expected to abstain. Expected IDs are deterministic because the fixture is loaded into a fresh in-memory SQLite database in file order.

Run the retrieval sweep with:

```sh
node --env-file=.env apps/api/scripts/eval-rag.ts
```

The script builds a fresh index with `LLM_EMBEDDING_MODEL`, caches one query embedding per text, sweeps semantic cosine thresholds `0.10`, `0.18`, `0.25`, `0.32`, and `0.40`, and reports recall@10 plus negative queries that returned hits. It recommends the highest threshold at the best recall that has zero negative hits; it exits unsuccessfully if none reaches 90% recall. Re-run this evaluation whenever the embedding model changes.

## Current configuration

The implementation default is a semantic cosine threshold of `0.32`. Retrieval combines FTS5 lexical rank and semantic rank with reciprocal rank fusion (`k = 60`), puts direct name/article matches first, and returns at most 20 hydrated sources. When a request includes an alphanumeric article/model identifier, a candidate must contain that exact identifier after normalization; a nearby model number cannot stand in for it. SQLite's FTS5 module is optional; literal substring search uses a parameterized, wildcard-escaped `LIKE` query when FTS5 is unavailable or the query has no searchable terms.

## Measurements

The provider-backed eval completed with `text-embedding-3-small`; the model name was passed for this run because `.env` does not define `LLM_EMBEDDING_MODEL`. All 28 documents indexed successfully. Results:

| Cosine threshold | Positive recall@10 | Negative queries with hits |
| ---: | ---: | ---: |
| 0.10 | 100% (20/20) | 0/6 |
| 0.18 | 100% (20/20) | 0/6 |
| 0.25 | 100% (20/20) | 0/6 |
| 0.32 | 100% (20/20) | 0/6 |
| 0.40 | 90% (18/20) | 0/6 |

The configured value is `0.32`, the strictest tested threshold that retained 100% recall. The six negative cases all included unsupported model/article identifiers; the exact-identifier gate prevents semantic similarity from substituting a nearby model. This is a small synthetic benchmark, not a guarantee for user phrasing or other catalogs; add representative real inventory queries before relying on it in production.

Run the local synthetic benchmark with:

```sh
node apps/api/scripts/bench-rag.ts
```

It records p50/p95 local search, p95 concurrent legacy Store reads, process RSS, and event-loop lag for 1,000 and 10,000 synthetic items plus their box documents. A local run on Node 24.21.0 / Darwin arm64 measured:

| Documents | Search p50 | Search p95 | Legacy Store read p95 | Concurrent Store read p95 | Read delta p95 | Event-loop lag p95 | RSS |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,001 | 3.69 ms | 5.05 ms | 1.41 ms | 1.78 ms | 0.37 ms | 11.76 ms | 151.3 MiB |
| 10,001 | 114.02 ms | 135.22 ms | 1.48 ms | 7.92 ms | 6.44 ms | 13.57 ms | 542.6 MiB |

This local run is below the 500 ms search budget and 100 ms read-delta budget, but memory use grows materially and these results do not replace measurements on the target VPS. Consider a worker thread only if the target VPS misses either latency budget.
