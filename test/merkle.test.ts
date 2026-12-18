import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addressScVal,
  buildMerkleProof,
  buildMerkleRoot,
  leafHash,
  leafPayload,
  MerkleError,
  merkleProofForIndex,
  scvI128,
  verifyMerkleProof,
} from '../src/merkle.js';
import { nativeToScVal } from '@stellar/stellar-sdk';

interface GoldenFixture {
  leaf: { stellar: string; amount: string; leafPayloadHex: string; leafHex: string };
  tree3: { leaves: Array<{ stellar: string; amount: string }>; rootHex: string };
  tree4: { leaves: Array<{ stellar: string; amount: string }>; rootHex: string };
}

interface I128BoundaryFixture {
  stellar: string;
  cases: Array<{ label: string; amount: string; payloadHex: string; leafHex: string }>;
}

const GOLDEN = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'merkle.golden.json'), 'utf8'),
) as GoldenFixture;

const I128_BOUNDARIES = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'merkle.i128-boundaries.json'), 'utf8'),
) as I128BoundaryFixture;

/** A valid G... key that is absent from every fixture. */
const UNKNOWN_STELLAR = 'GA3G24QDJMIOPYFK4Q6VKEEB7QJZHK4WZJPAVB77VUKQQ6ZI4QXCUW2Y';

function entriesOf(leaves: Array<{ stellar: string; amount: string }>) {
  return leaves.map((leaf) => ({ stellar: leaf.stellar, amount: BigInt(leaf.amount) }));
}

function sha256Concat(parts: Buffer[]): Buffer {
  return createHash('sha256').update(Buffer.concat(parts)).digest();
}

/** Contract-style fold: ignore directions, concatenate every pair in ascending byte order. */
function foldSortedPairs(leaf: Buffer, siblings: Buffer[]): Buffer {
  return siblings.reduce(
    (hash, sibling) =>
      Buffer.compare(hash, sibling) <= 0
        ? sha256Concat([hash, sibling])
        : sha256Concat([sibling, hash]),
    leaf,
  );
}

describe('leaf hashing (cross-language golden)', () => {
  it('produces the exact pre-image bytes pinned in the golden fixture', () => {
    const payload = leafPayload(GOLDEN.leaf.stellar, BigInt(GOLDEN.leaf.amount));
    expect(payload.toString('hex')).toBe(GOLDEN.leaf.leafPayloadHex);
  });

  it('matches the golden leaf hash for the pinned (address, amount) pair', () => {
    const hash = leafHash(GOLDEN.leaf.stellar, BigInt(GOLDEN.leaf.amount));
    expect(hash.toString('hex')).toBe(GOLDEN.leaf.leafHex);
  });

  it('matches soroban-sdk nativeToScVal byte-for-byte for i128 (incl. negatives)', () => {
    for (const amount of [0n, 1n, 1052631578n, 2n ** 63n, 2n ** 127n - 1n, -1n, -(2n ** 127n)]) {
      expect(Buffer.from(scvI128(amount).toXDR()).equals(Buffer.from(nativeToScVal(amount, { type: 'i128' }).toXDR()))).toBe(true);
    }
  });

  it('encodes an address as the full ScVal XDR (44 bytes, ed25519 arm)', () => {
    const xdrBytes = Buffer.from(addressScVal(GOLDEN.leaf.stellar).toXDR());
    expect(xdrBytes.length).toBe(44);
    expect(xdrBytes.subarray(0, 8).toString('hex')).toBe('0000001200000000'); // SCV_ADDRESS | SC_ADDRESS_TYPE_ACCOUNT
  });

  it('rejects an invalid stellar pubkey', () => {
    expect(() => leafHash('not-a-key', 1n)).toThrow(MerkleError);
  });

  it('rejects amounts outside the i128 range', () => {
    expect(() => scvI128(2n ** 127n)).toThrow(MerkleError);
    expect(() => scvI128(-(2n ** 127n) - 1n)).toThrow(MerkleError);
  });
});

describe('sorted-pair tree', () => {
  it('matches the golden root for the 3-leaf fixture (odd node promoted)', () => {
    const tree = buildMerkleRoot(
      GOLDEN.tree3.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) })),
    );
    expect(tree.root.toString('hex')).toBe(GOLDEN.tree3.rootHex);
  });

  it('matches the golden root for the 4-leaf fixture', () => {
    const tree = buildMerkleRoot(
      GOLDEN.tree4.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) })),
    );
    expect(tree.root.toString('hex')).toBe(GOLDEN.tree4.rootHex);
  });

  it('is deterministic regardless of input order (leaf order pinned by pubkey bytes)', () => {
    const leaves = GOLDEN.tree4.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) }));
    const a = buildMerkleRoot(leaves).root;
    const b = buildMerkleRoot([...leaves].reverse()).root;
    const c = buildMerkleRoot([leaves[2]!, leaves[0]!, leaves[3]!, leaves[1]!]).root;
    expect(a.equals(b)).toBe(true);
    expect(a.equals(c)).toBe(true);
  });

  it('pairs children in ascending byte order at every level', () => {
    // Two leaves: the root must be sha256(sorted(leafA, leafB)), which differs
    // from sha256(unsorted(leafA, leafB)) — proving we sort, not concat in order.
    const leafA = leafHash(GOLDEN.tree4.leaves[0]!.stellar, BigInt(GOLDEN.tree4.leaves[0]!.amount));
    const leafB = leafHash(GOLDEN.tree4.leaves[1]!.stellar, BigInt(GOLDEN.tree4.leaves[1]!.amount));
    const { root } = buildMerkleRoot([
      { stellar: GOLDEN.tree4.leaves[0]!.stellar, amount: BigInt(GOLDEN.tree4.leaves[0]!.amount) },
      { stellar: GOLDEN.tree4.leaves[1]!.stellar, amount: BigInt(GOLDEN.tree4.leaves[1]!.amount) },
    ]);
    const sorted = Buffer.compare(leafA, leafB) <= 0 ? [leafA, leafB] : [leafB, leafA];
    const unsorted = Buffer.compare(leafA, leafB) <= 0 ? [leafB, leafA] : [leafA, leafB];
    const expectedSorted = createHash('sha256').update(Buffer.concat(sorted)).digest();
    const expectedUnsorted = createHash('sha256').update(Buffer.concat(unsorted)).digest();
    expect(root.equals(expectedSorted)).toBe(true);
    expect(root.equals(expectedUnsorted)).toBe(false);
  });

  it('handles a single leaf (root == leaf)', () => {
    const { root, leaves } = buildMerkleRoot([
      { stellar: GOLDEN.leaf.stellar, amount: BigInt(GOLDEN.leaf.amount) },
    ]);
    expect(root.equals(leaves[0]!)).toBe(true);
    expect(root.toString('hex')).toBe(GOLDEN.leaf.leafHex);
  });

  it('rejects an empty leaf set', () => {
    expect(() => buildMerkleRoot([])).toThrow(MerkleError);
  });
});

describe('i128 leaf encoding at the boundaries (#111)', () => {
  /** Independent ScVal XDR layout: u32(SCV_I128=10) | int64 hi | uint64 lo. */
  function handBuiltI128Xdr(amount: bigint): Buffer {
    const bytes = Buffer.alloc(20);
    bytes.writeUInt32BE(10, 0);
    bytes.writeBigInt64BE(BigInt.asIntN(64, amount >> 64n), 4);
    bytes.writeBigUInt64BE(amount & 0xffffffffffffffffn, 12);
    return bytes;
  }

  /** Independent Address ScVal XDR for the all-zero ed25519 key of GAAAA...WHF. */
  const addressXdr = Buffer.concat([
    Buffer.from('00000012', 'hex'), // SCV_ADDRESS
    Buffer.from('00000000', 'hex'), // SC_ADDRESS_TYPE_ACCOUNT
    Buffer.from('00000000', 'hex'), // PUBLIC_KEY_TYPE_ED25519
    Buffer.alloc(32),
  ]);

  it('covers i128 min, max, negatives, zero, and both hi-word boundaries', () => {
    expect(I128_BOUNDARIES.cases.map((testCase) => testCase.label)).toEqual([
      'zero',
      'negative-one',
      'negative-amount',
      'i128-min',
      'i128-max',
      'hi-word-boundary',
      'negative-hi-word-boundary',
    ]);
    expect(I128_BOUNDARIES.cases.map((testCase) => BigInt(testCase.amount))).toEqual([
      0n,
      -1n,
      -1052631578n,
      -(2n ** 127n),
      2n ** 127n - 1n,
      2n ** 64n,
      -(2n ** 64n),
    ]);
  });

  it('pins the leaf pre-image and leaf hash for every boundary amount', () => {
    for (const testCase of I128_BOUNDARIES.cases) {
      const amount = BigInt(testCase.amount);
      expect(leafPayload(I128_BOUNDARIES.stellar, amount).toString('hex'), testCase.label).toBe(
        testCase.payloadHex,
      );
      expect(leafHash(I128_BOUNDARIES.stellar, amount).toString('hex'), testCase.label).toBe(
        testCase.leafHex,
      );
    }
  });

  it('re-derives the same 64-byte pre-image without using scvI128', () => {
    expect(Buffer.from(addressScVal(I128_BOUNDARIES.stellar).toXDR()).toString('hex')).toBe(
      addressXdr.toString('hex'),
    );
    for (const testCase of I128_BOUNDARIES.cases) {
      const payload = leafPayload(I128_BOUNDARIES.stellar, BigInt(testCase.amount));
      expect(payload.length, testCase.label).toBe(64);
      expect(payload.subarray(44, 48).toString('hex'), testCase.label).toBe('0000000a');
      expect(
        payload.equals(Buffer.concat([addressXdr, handBuiltI128Xdr(BigInt(testCase.amount))])),
        testCase.label,
      ).toBe(true);
    }
  });

  it('matches nativeToScVal byte-for-byte at every boundary', () => {
    for (const testCase of I128_BOUNDARIES.cases) {
      const amount = BigInt(testCase.amount);
      expect(
        Buffer.from(scvI128(amount).toXDR()).equals(
          Buffer.from(nativeToScVal(amount, { type: 'i128' }).toXDR()),
        ),
        testCase.label,
      ).toBe(true);
    }
  });

  it('gives every boundary amount a distinct leaf and rejects out-of-range values', () => {
    const leafHashes = new Set(I128_BOUNDARIES.cases.map((testCase) => testCase.leafHex));
    expect(leafHashes.size).toBe(I128_BOUNDARIES.cases.length);
    expect(() => leafHash(I128_BOUNDARIES.stellar, 2n ** 127n)).toThrow(MerkleError);
    expect(() => leafHash(I128_BOUNDARIES.stellar, -(2n ** 127n) - 1n)).toThrow(MerkleError);
  });
});

describe('Merkle proof generation (#107)', () => {
  it('returns a sibling path for every leaf of the 4-leaf tree that folds to the golden root', () => {
    const tree = buildMerkleRoot(entriesOf(GOLDEN.tree4.leaves));
    expect(tree.root.toString('hex')).toBe(GOLDEN.tree4.rootHex);

    for (let index = 0; index < tree.leaves.length; index += 1) {
      const proof = merkleProofForIndex(tree, index);
      expect(proof.leafIndex).toBe(index);
      expect(proof.leaf.equals(tree.leaves[index]!)).toBe(true);
      expect(proof.root.equals(tree.root)).toBe(true);
      expect(proof.siblings.length).toBe(2); // 4 leaves -> log2(4) levels
      expect(proof.directions.length).toBe(proof.siblings.length);
      expect(verifyMerkleProof(proof)).toBe(true);
      expect(foldSortedPairs(proof.leaf, proof.siblings).equals(tree.root)).toBe(true);
    }
  });

  it('records each direction as the sibling\'s byte-order side of the running hash', () => {
    const tree = buildMerkleRoot(entriesOf(GOLDEN.tree4.leaves));
    for (let index = 0; index < tree.leaves.length; index += 1) {
      const proof = merkleProofForIndex(tree, index);
      let hash = proof.leaf;
      for (const [level, sibling] of proof.siblings.entries()) {
        const expected = Buffer.compare(sibling, hash) <= 0 ? 'left' : 'right';
        expect(proof.directions[level], `leaf ${index} level ${level}`).toBe(expected);
        hash = sha256Concat(
          proof.directions[level] === 'left' ? [sibling, hash] : [hash, sibling],
        );
      }
      expect(hash.equals(tree.root)).toBe(true);
    }
  });

  it('omits the missing sibling for the promoted odd node of the 3-leaf tree', () => {
    const tree = buildMerkleRoot(entriesOf(GOLDEN.tree3.leaves));
    expect(tree.root.toString('hex')).toBe(GOLDEN.tree3.rootHex);

    const proofs = tree.leaves.map((_, index) => merkleProofForIndex(tree, index));
    expect(proofs.map((proof) => proof.siblings.length)).toEqual([2, 2, 1]);
    for (const proof of proofs) {
      expect(verifyMerkleProof(proof)).toBe(true);
      expect(foldSortedPairs(proof.leaf, proof.siblings).equals(tree.root)).toBe(true);
    }
    // The promoted leaf's only sibling is its level-1 counterpart.
    expect(proofs[2]!.siblings[0]!.equals(tree.levels[1]![0]!)).toBe(true);
  });

  it('returns an empty proof for a single-leaf tree', () => {
    const entries = [{ stellar: GOLDEN.leaf.stellar, amount: BigInt(GOLDEN.leaf.amount) }];
    const tree = buildMerkleRoot(entries);
    const proof = buildMerkleProof(entries, GOLDEN.leaf.stellar, BigInt(GOLDEN.leaf.amount));
    expect(proof.siblings).toEqual([]);
    expect(proof.directions).toEqual([]);
    expect(proof.leafIndex).toBe(0);
    expect(proof.leaf.equals(tree.root)).toBe(true);
    expect(verifyMerkleProof(proof)).toBe(true);
  });

  it('looks a proof up by address, and by address + amount', () => {
    const entries = entriesOf(GOLDEN.tree4.leaves);
    const tree = buildMerkleRoot(entries);
    const target = GOLDEN.tree4.leaves[2]!;

    const byAddress = buildMerkleProof(entries, target.stellar);
    const byPair = buildMerkleProof(entries, target.stellar, BigInt(target.amount));
    const expected = merkleProofForIndex(
      tree,
      tree.leaves.findIndex((node) =>
        node.equals(leafHash(target.stellar, BigInt(target.amount))),
      ),
    );

    expect(byAddress.leaf.equals(expected.leaf)).toBe(true);
    expect(byAddress.siblings.map((node) => node.toString('hex'))).toEqual(
      expected.siblings.map((node) => node.toString('hex')),
    );
    expect(byAddress.directions).toEqual(expected.directions);
    expect(byPair.leafIndex).toBe(byAddress.leafIndex);
    expect(verifyMerkleProof(byPair)).toBe(true);
  });

  it('rejects unknown addresses, wrong amounts, and out-of-range indices', () => {
    const entries = entriesOf(GOLDEN.tree4.leaves);
    expect(() => buildMerkleProof(entries, UNKNOWN_STELLAR)).toThrow(MerkleError);
    expect(() =>
      buildMerkleProof(entries, GOLDEN.tree4.leaves[0]!.stellar, BigInt(GOLDEN.tree4.leaves[0]!.amount) + 1n),
    ).toThrow(MerkleError);

    const tree = buildMerkleRoot(entries);
    expect(() => merkleProofForIndex(tree, -1)).toThrow(MerkleError);
    expect(() => merkleProofForIndex(tree, tree.leaves.length)).toThrow(MerkleError);
    expect(() => merkleProofForIndex(tree, 1.5)).toThrow(MerkleError);
  });

  it('rejects tampered leaves, flipped directions, and wrong roots', () => {
    const entries = entriesOf(GOLDEN.tree4.leaves);
    const proof = buildMerkleProof(entries, GOLDEN.tree4.leaves[0]!.stellar);

    expect(verifyMerkleProof(proof)).toBe(true);
    expect(
      verifyMerkleProof({
        ...proof,
        leaf: leafHash(GOLDEN.tree4.leaves[0]!.stellar, BigInt(GOLDEN.tree4.leaves[0]!.amount) + 1n),
      }),
    ).toBe(false);
    expect(
      verifyMerkleProof({
        ...proof,
        directions: [
          proof.directions[0] === 'left' ? 'right' : 'left',
          ...proof.directions.slice(1),
        ],
      }),
    ).toBe(false);
    expect(verifyMerkleProof({ ...proof, directions: proof.directions.slice(1) })).toBe(false);
    expect(verifyMerkleProof(proof, Buffer.alloc(32))).toBe(false);
  });
});

describe('duplicate payout addresses (#108)', () => {
  it('rejects two leaves for the same address, whatever the amounts', () => {
    const stellar = GOLDEN.tree4.leaves[0]!.stellar;
    expect(() =>
      buildMerkleRoot([
        { stellar, amount: 1n },
        { stellar, amount: 2n },
      ]),
    ).toThrow(/duplicate stellar address/);
    expect(() =>
      buildMerkleRoot([
        { stellar, amount: 1n },
        { stellar, amount: 1n },
      ]),
    ).toThrow(MerkleError);
  });

  it('still builds the tree for distinct addresses', () => {
    const tree = buildMerkleRoot(entriesOf(GOLDEN.tree4.leaves));
    expect(tree.leaves).toHaveLength(4);
    expect(tree.root.toString('hex')).toBe(GOLDEN.tree4.rootHex);
  });
});