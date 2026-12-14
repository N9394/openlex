# pack_ingest parquet fixtures

`chunks-string.parquet` — 4 rows, all-string columns
(`chunk_id`, `content`, `source_name`, `source_type`, `jurisdiction`),
written uncompressed by pyarrow. Note: uncompressed on purpose, so this
fixture does **not** exercise the zstd decompression real packs use
(`readParquetRows` in `sidecar/src/pack_ingest.js`); it only exercises the
reader path and the unconditional `hyparquet-compressors` import.
Regenerate with:

```python
import pyarrow as pa, pyarrow.parquet as pq
cols = {
    "chunk_id": ["42", "0123456789ABCDEF0123456789ABCDEF", "chunk-alpha-1",
                 "123e4567-e89b-12d3-a456-426614174000"],
    "content": ["alpha text", "bravo text", "charlie text", "delta text"],
    "source_name": ["src-a", "src-b", "src-c", "src-d"],
    "source_type": ["caselaw", "statute", "caselaw", "statute"],
    "jurisdiction": ["DE", "AT", "DE", "FR"],
}
pq.write_table(pa.table(cols), "chunks-string.parquet", compression=None)
```

Row order matters: `pack_ingest.test.js` pins the upserted points in row
order. The per-row jurisdictions differ from the manifest jurisdiction so
payload provenance (row vs manifest) is observable.

`chunks-many.parquet` — 70 rows for the >64-row batch-boundary test:
`chunk_id` = `chunk-{i}`, `content` = `text {i}`,
`source_name` = `src-{i % 3}`, `source_type` = `caselaw`,
`jurisdiction` = `DE`, same columns and uncompressed writing as above.

An int64 `chunk_id` variant was probed during development: hyparquet
returns BigInt, which reaches `JSON.stringify` in the upsert body — that
path currently throws, so it is deliberately not pinned here. Byte-exact
regeneration is not required: `stagePack` hashes the actual fixture bytes
at runtime, and pyarrow version differences only change the `created_by`
string.
