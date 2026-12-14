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

`chunks-int64.parquet` — 3 rows with an int64 `chunk_id` column
(`42`, `0`, `9007199254740993`), otherwise the same string columns as
above, uncompressed. hyparquet returns int64 columns as BigInt; the
regression test pins that `ingestPack` normalises them to decimal strings
at the read boundary so the Qdrant upsert body stays JSON-safe. Regenerate
with:

```python
import pyarrow as pa, pyarrow.parquet as pq
cols = {
    "chunk_id": pa.array([42, 0, 9007199254740993], type=pa.int64()),
    "content": ["alpha int64", "bravo int64", "charlie int64"],
    "source_name": ["src-a", "src-b", "src-c"],
    "source_type": ["caselaw", "statute", "caselaw"],
    "jurisdiction": ["DE", "AT", "DE"],
}
pq.write_table(pa.table(cols), "chunks-int64.parquet", compression=None)
```

Byte-exact regeneration is not required: `stagePack` hashes the actual
fixture bytes at runtime, and pyarrow version differences only change the
`created_by` string.
