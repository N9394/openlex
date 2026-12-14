# pack_ingest parquet fixtures

`chunks-int64-desktop.parquet` — 3 rows with an int64 `chunk_id` column
(`42`, `0`, `9007199254740993`), otherwise string columns
(`content`, `source_name`, `source_type`, `jurisdiction`), written
uncompressed by pyarrow. Used by
`sidecar/test/pack_ingest_desktop_bigint.test.js`, which stages a fresh
copy of `desktop/electron/sidecars/pack_ingest.js` under `sidecar/test/`
and pins that int64 chunk ids (hyparquet returns BigInt) are normalised
to decimal strings at the read boundary so the Qdrant upsert body stays
JSON-safe. Regenerate with:

```python
import pyarrow as pa, pyarrow.parquet as pq
cols = {
    "chunk_id": pa.array([42, 0, 9007199254740993], type=pa.int64()),
    "content": ["alpha int64", "bravo int64", "charlie int64"],
    "source_name": ["src-a", "src-b", "src-c"],
    "source_type": ["caselaw", "statute", "caselaw"],
    "jurisdiction": ["DE", "AT", "DE"],
}
pq.write_table(pa.table(cols), "chunks-int64-desktop.parquet", compression=None)
```

Byte-exact regeneration is not required: the test's `stagePack` hashes
the actual fixture bytes at runtime, and pyarrow version differences only
change the `created_by` string.
