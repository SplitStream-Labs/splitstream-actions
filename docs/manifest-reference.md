# Manifest reference

The distribution manifest is the artifact of a cycle: who gets paid, how much,
and the Merkle root those amounts hash to. This repo is the **authoritative
source for this format** — it is produced by `buildManifest()` in
`src/manifest.ts` and consumed by [splitstream-sdk-cli].

The manifest is written to `manifests/cycle-<id>.json` and committed to git
before the relay runs. Treat the committed file, not the chain, as the record of
what was distributed.

The machine-readable JSON Schema for this format is
[`schemas/distribution-manifest.schema.json`](../schemas/distribution-manifest.schema.json)
(JSON Schema draft 2020-12). `buildManifest()` output is validated against it in
`test/manifest.test.ts`, so the schema and the producer cannot drift silently.

## Fields

| Field | Type | Meaning |
|---|---|---|
| `version` | integer (JSON number) | Manifest format version. Currently `1`. Always written by new manifests; consumers must reject unknown versions. See [Format version](#format-version). |
| `cycleId` | integer (JSON number) | Cycle id, taken from the committed audit trail (last cycle + 1) or the `cycle_id` input. Must equal the `<id>` in the filename. |
| `generatedAt` | string, ISO 8601 | `new Date().toISOString()` at build time. This is the next cycle's window start. |
| `poolAmount` | **decimal string** | The `cycle_pool_amount` input in stroops, echoed unchanged. |
| `totalIssuesClosed` | integer (JSON number) | Sum of `entries[].issuesClosed` — the payout denominator. |
| `entries` | array | One entry per contributor with at least one qualifying issue. Contributors with none are absent. |
| `entries[].github` | string | GitHub handle, in the registry's casing. |
| `entries[].stellar` | string | The contributor's `G...` public key. |
| `entries[].issuesClosed` | integer (JSON number) | Distinct issues this contributor closed this cycle. |
| `entries[].amount` | **decimal string** | Payout in stroops, from the floor formula. |
| `entries[].proof` | array of strings, optional | Bottom-up hex-encoded 32-byte Merkle proof siblings for direct claims. Present when the manifest is built with a Merkle tree. |
| `dustRemainder` | **decimal string** | `poolAmount - sum(entries[].amount)`. Always present, including `"0"`. |
| `merkleRoot` | string | 64 hex characters — the 32-byte root over the payout leaves. |

Monetary values are decimal strings, never JSON numbers: a pool or a payout
large enough to exceed `Number.MAX_SAFE_INTEGER` must survive a round trip
through a consumer that parses JSON with floats.

`entries` is sorted by `issuesClosed` descending, then by handle. That is review
order only — it does not affect the root, because the tree pins leaf order
itself.

Two entries may never share a Stellar address. If two contributors resolve to
one wallet, the run fails before the tree is built: two leaves for one payee
would make that payee's claim ambiguous. Addresses are compared
case-insensitively (strkeys are uppercase base32), and only entries actually
being paid are checked — a duplicate in the registry that earns nothing this
cycle is harmless. `buildMerkleRoot()` enforces the same rule on its leaves.

```json
{
  "version": 1,
  "cycleId": 4,
  "generatedAt": "2026-09-10T00:00:00.000Z",
  "poolAmount": "5000000000",
  "totalIssuesClosed": 7,
  "entries": [
    { "github": "alice", "stellar": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "issuesClosed": 3, "amount": "2142857142" },
    { "github": "bob", "stellar": "GC3BLRQMHJGDIBAVHA2WQOY6Q7CBLAZUNZPIR5NYAX6XTQZUSTVRHHPK", "issuesClosed": 2, "amount": "1428571428" },
    { "github": "carol", "stellar": "GCWSW5ZMOHGEBLUFKL7PZGPZKW3OMMDCAT4OMBFKWHXNIUGWGG43HQ7C", "issuesClosed": 2, "amount": "1428571428" }
  ],
  "dustRemainder": "2",
  "merkleRoot": "8b3adf9e99322e6ba79ec199a035e5dbee758160402c4e15ee357b0f445685f2"
}
```

That root is the real root of the three entries above, computed with
`buildMerkleRoot()` — not a placeholder.

## Format version

`version` is the manifest format version: the integer that tells a consumer
which field semantics the JSON uses. The current version is `1`, the initial
versioned manifest format. New manifests written by `buildManifest()` always
include `"version": 1`. Bump the version when the JSON shape or the meaning of
any manifest field changes in a way consumers must distinguish; the Merkle
leaf/tree protocol is separately frozen and any change there is a breaking
protocol change too.

Validation rules:

- `verify:manifest` and `validateManifest()` require `version` and accept only
  the supported value (`1`). Missing or unsupported versions fail validation.
- `readLastManifestWindow()` accepts manifests written before the version field
  existed (missing `version`) as legacy v1 so an existing `manifests/` audit
  trail keeps working. If a committed manifest has a `version` field, it must
  be supported; an unknown version fails the run instead of being guessed.

## Verifying a manifest

`npm run verify:manifest` checks the committed manifests in
`manifests/cycle-<id>.json`. With no argument it verifies every cycle manifest
in the current repository. Pass a cycle id or a file/directory path to narrow
the check:

```bash
npm run verify:manifest          # verify all manifests/cycle-<id>.json
npm run verify:manifest -- 4     # verify manifests/cycle-4.json
npm run verify:manifest -- path/to/cycle-4.json
```

The command loads the JSON, validates the format version and shape, re-derives
the Merkle root from `entries[]` using the same leaf and sorted-pair tree rules
as the contract, and compares that root with the stored `merkleRoot`.

- **Success** prints `OK: verified <path> (cycle <id>); merkleRoot <hex> matches
  re-derived root` and exits `0`. The manifest's entries still hash to the root
  recorded in the file.
- **Failure** prints `FAIL: ...` with the reason and exits non-zero. This happens
  when the manifest directory/file is missing, the JSON is malformed, a field
  is invalid, the version is missing or unsupported, or `merkleRoot` does not
  match the re-derived root. A mismatch means the manifest or its stored root
  was altered or corrupted, or the Merkle implementation drifted; do not relay
  or trust that manifest until it is investigated and fixed.

## Merkle leaf format

The leaf is the one thing the contract and every consumer must agree on
byte-for-byte. A leaf hashes exactly two values — the contributor's Stellar
address and their payout amount:

```
leaf = sha256( xdr_encode(ScVal(Address(stellar_pubkey))) || xdr_encode(ScVal(i128(amount))) )

Address XDR (44 bytes):  u32(SCV_ADDRESS=18) | u32(SC_ADDRESS_TYPE_ACCOUNT=0) | u32(publickey ED25519=0) | ed25519(32)
i128 XDR     (20 bytes): u32(SCV_I128=10) | int64 hi | uint64 lo
```

Both halves are the full ScVal-form XDR that soroban-sdk's `ToXdr` trait
produces — including the ScVal union discriminant, not a bare 32-byte key or a
bare integer. `scvI128()` and `addressScVal()` in `src/merkle.ts` build them;
`test/merkle.test.ts` additionally asserts the i128 encoding against the Rust
SDK's `nativeToScVal` for amounts including `i128::MAX`, `i128::MIN` and
negative values.

The leaf deliberately does **not** use any Merkle library's default leaf
hashing. It also hashes only `(address, amount)` pairs, which is why the
count-based payout rule needed no contract change: the formula never enters the
leaf.

## Tree construction

A sorted-pair Merkle tree:

- Leaves are ordered by **ascending stellar public key bytes** — deterministic
  and independent of handle casing, so the root is reproducible from the
  manifest alone, regardless of `entries` order.
- At each level, children are paired left-to-right and concatenated in ascending
  byte order before hashing, so a pair `(a, b)` hashes the same as `(b, a)`.
- An odd node is promoted to the next level unchanged.
- A single-leaf tree's root is that leaf.

`splitstream-core`'s verifier must use the same leaf order and the same pair
sorting; a tree that concats children in insertion order produces a different
root and rejects every claim.

### Proofs

`buildMerkleProof(entries, stellar, amount?)` in `src/merkle.ts` returns the
proof for one entry: the leaf hash, its index in the ascending-pubkey order, the
sibling path bottom-up (`siblings`), one `'left'`/`'right'` direction per sibling,
and the root. `'left'` means the pair folds as `sha256(sibling || hash)`.
`merkleProofForIndex(tree, index)` returns the same proof from an already-built
tree, and `verifyMerkleProofPath(proof)` folds the path back with the recorded
directions and compares it with the root.

`proof.siblings` is exactly the `Vec<BytesN<32>>` that
`credit_claim(contributor, cycle_id, amount, proof)` takes — the contract sorts
each pair itself, so it does not need the directions. They are there for
consumers that fold without sorting. A promoted odd node has no sibling at its
level, so that level contributes neither a sibling nor a direction; a
single-leaf tree yields an empty proof. The contract-facing helpers are
`getMerkleProof(tree, stellar, amount)` (sibling list only) and
`verifyMerkleProof(stellar, amount, proof, root)` (sorted-pair fold).

The golden fixture `test/fixtures/merkle.golden.json` pins the leaf pre-image
bytes, the leaf hash, and a 3-leaf root (odd-node promotion) plus a 4-leaf root.
`test/fixtures/merkle.i128-boundaries.json` pins leaf pre-images and hashes for
`i128` zero, negatives, minimum, maximum, and both hi-word boundaries; the tests
re-derive those bytes by hand and against the Stellar SDK's `nativeToScVal`.
See the [developer guide](./developer-guide.md#verifying-the-merkle-implementation)
for how to re-verify the golden fixture against splitstream-core's Rust
implementation.

## Validation fixtures

Cross-language validation vectors live in
[`test/fixtures/manifest.validation-vectors.json`](../test/fixtures/manifest.validation-vectors.json).
The fixture contains valid manifests (accepted by the JSON Schema,
`validateManifest()`, and `verifyManifest()`, including proofs and large decimal
amounts) plus invalid manifests paired with the failing field, expected error,
and validation stage (`validate` or `verify` for a stored-root mismatch).
TypeScript tests in `test/manifest-vectors.test.ts` exercise every vector, and
downstream tools can load the same JSON file to pin their own manifest
validators against this repository's behavior.

## Where manifests live, and why the newest one is the source of truth

Committed manifests are `manifests/cycle-<id>.json`. The workflow's
`cycle-close.yml` commits the generated file as the audit trail.

`readLastManifestWindow()` (`src/manifest.ts`) scans that directory for files
matching `^cycle-(\d+)\.json$`, takes the highest id, and returns its
`cycleId` and `generatedAt`. The next cycle starts at that timestamp. This is
the only way to answer "what was the last cycle?" — the deployed contract cannot
enumerate its cycles, it only answers `get_cycle_info(cycle_id)` for an id you
already know.

Two consequences:

- **Dry-run artifacts never count.** Dry runs write
  `cycle-<id>.dry-run.json`, which the regex above does not match, so a dry run
  can never advance the window.
- **Overlapping windows are rejected.** An explicit `since` earlier than the
  newest committed manifest's `generatedAt` fails the run, since it could
  double-count the previous cycle's merged PRs. Manifests themselves are
  written atomically (temp file + rename), so a crash mid-write cannot leave
  a truncated `cycle-<id>.json` in the trail.
- **A corrupt audit trail fails the run rather than guessing.** The scan throws
  on an unreadable directory, malformed JSON, a missing or unparseable
  `generatedAt`, or a filename whose `<id>` disagrees with the file's `cycleId`.
  Each error names the manifest file and failing field, and includes a
  remediation hint explaining how to repair or restore the audit trail (see
  [manifest audit trail and rollback policy](./manifest-audit-and-rollback.md)).
  A missing directory (`ENOENT`) is not an error — it means cycle 0.

Deleting or rewriting a committed manifest silently rewinds or jumps the next
cycle's window. Don't. Follow the [manifest audit trail and rollback policy](./manifest-audit-and-rollback.md).

### Overwrite protection

`writeManifestFile()` (`src/manifest.ts`) is the only writer, and it refuses to
replace an existing `cycle-<id>.json` with different content:

- **New file** — written as `JSON.stringify(manifest, null, 2)` plus a trailing
  newline, and reported as `wrote: true`.
- **Identical content** — a deep-equal rerun is a no-op (`wrote: false`). The
  file is not touched at all, so a retried workflow cannot perturb the audit
  trail. Identical means the whole document, `generatedAt` included.
- **Different content** — throws `ManifestError` and leaves the file
  byte-for-byte intact. This covers changed payouts, a changed root, and a new
  `generatedAt`, which would move the next cycle's window boundary. Use a new
  cycle id instead of rewriting an old manifest.
- **Corrupt or mismatched existing file** — malformed JSON, or a `cycleId` that
  disagrees with the filename, fails the run rather than clobbering it. Same
  rule as `readLastManifestWindow()`.

Dry-run artifacts (`cycle-<id>.dry-run.json`) are not the audit trail and are
overwritten freely; they never affect the committed manifest.

[splitstream-sdk-cli]: https://splitstream.gitbook.io/splitstream-sdk-cli/
