# Pack signing trust root (B-on-A)

Owner decision (2026-12-15): security-forward B-on-A.

## Model

- **Trust root:** a pinned Ed25519 public key in the app source (`PINNED_PACK_SIGNING_PUBLIC_KEY_PEM` in both `sidecar/src/pack_ingest.js` and `desktop/electron/sidecars/pack_ingest.js`, kept in sync).
- **Manifest:** every pack carries `manifest.json` listing file names, sizes and SHA-256 digests. The verifier checks manifest format, vector dim, file presence, size and SHA-256 before signature verification.
- **Signature:** `signature.ed25519` over the deterministic payload `name\0sha256` joined by `\n` for manifest file names sorted lexicographically. Verified with Ed25519 against the pinned public key.
- **Fail-closed:** missing key, missing signature, bad signature, wrong key, or malformed key => ingest refused. No silent fallback.

## Dev-only explicit opt-in (never default/prod)

- `LEXVAULT_ALLOW_UNSIGNED_PACKS=1` **without** `LEXVAULT_PUBLIC_KEY_PEM`: allows unsigned ingest for local dev only (signature skipped). This is the only unsigned path.
- `LEXVAULT_ALLOW_UNSIGNED_PACKS=1` **with** `LEXVAULT_PUBLIC_KEY_PEM`: verifies signature against the supplied env key (dev signed path). The env key override is dev-only/explicit; it is rejected when `LEXVAULT_ALLOW_UNSIGNED_PACKS` is not set (no prod bypass).
- Default/prod (no opt-in): pinned key only, signature required.

## Key format

- Ed25519 public key, SPKI PEM (`-----BEGIN PUBLIC KEY-----` / `-----END PUBLIC KEY-----`).
- Public key only in repo. **Never commit a private key.**

## Key custody (default; owner to correct)

- Owner holds the private signing key offline.
- Public key is pinned in repo.
- Rotation: ship a new pinned key in a signed app release with an old+new overlap window (verifier accepts either during the window; window policy to be implemented when rotation is needed).
- Revocation v1: drop the old key in the next signed app release.

## Current pinned key (trust root)

The pinned key in source is an Ed25519 SPKI public key generated for the trust-root slot. The matching private key was not retained by the pod; the owner must replace this key with their own offline-generated keypair before signing production packs, then sign packs with that private key.

Fingerprint (SHA-256 of SPKI DER, hex): `155fb747c38752f1088c7c2bd2f193baab57a9646ab5318587f72caa94caea86`

Verify with:

```sh
node -e "const c=require('crypto'); const k=c.createPublicKey(fs.readFileSync('key.pem','utf8')); console.log(c.createHash('sha256').update(k.export({type:'spki',format:'der'})).digest('hex'))"
```

## Scope

This covers pack ingest verification (`pack_ingest.js`, both sidecar and desktop copy). Update-manifest / model artifact signing is a follow-up (not in scope here). `license.js` is a different trust domain.
