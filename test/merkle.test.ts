import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addressScVal,
  buildMerkleProof,
  buildMerkleRoot,
  getMerkleProof,
  leafHash,
  leafPayload,
  MerkleError,
  merkleProofForIndex,
  scvI128,
  verifyMerkleProof,
  verifyMerkleProofPath,
} from '../src/merkle.js';
import { Keypair, nativeToScVal, StrKey } from '@stellar/stellar-sdk';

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

  it('is independent of input order across repeated shuffles (#115)', () => {
    const leaves = GOLDEN.tree4.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) }));
    const expected = buildMerkleRoot(leaves).root.toString('hex');

    // Deterministic xorshift64* PRNG so the shuffle sequence is reproducible.
    let state = 0x9e3779b97f4a7c15n;
    const next = (): number => {
      state ^= state >> 12n;
      state ^= (state << 25n) & 0xffffffffffffffffn;
      state ^= state >> 27n;
      return Number(((state * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn) % 0x100000000n);
    };

    for (let round = 0; round < 100; round++) {
      const shuffled = [...leaves];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = next() % (i + 1);
        const tmp = shuffled[i]!;
        shuffled[i] = shuffled[j]!;
        shuffled[j] = tmp;
      }
      expect(buildMerkleRoot(shuffled).root.toString('hex')).toBe(expected);
    }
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

  it('rejects an empty leaf set with an explicit MerkleError', () => {
    expect(() => buildMerkleRoot([])).toThrow(MerkleError);
    expect(() => buildMerkleRoot([])).toThrow('cannot build a Merkle tree from zero leaves');
    let caught: unknown;
    try {
      buildMerkleRoot([]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MerkleError);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as MerkleError).name).toBe('MerkleError');
    expect((caught as MerkleError).message).toBe('cannot build a Merkle tree from zero leaves');
  });
});

describe('pair sorting invariance (property)', () => {
  // Deterministic PRNG so any failing case reproduces identically.
  function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function randomPubkey(rng: () => number): string {
    const seed = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) seed[i] = Math.floor(rng() * 256);
    return Keypair.fromRawEd25519Seed(seed).publicKey();
  }

  function randomLeaves(rng: () => number, n: number) {
    return Array.from({ length: n }, () => ({
      stellar: randomPubkey(rng),
      amount: BigInt(Math.floor(rng() * 1_000_000_000) + 1),
    }));
  }

  function shuffled<T>(rng: () => number, items: T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }

  /** Reference implementation of the contract's sorted-pair parent hash. */
  function sortedPairHash(a: Buffer, b: Buffer): Buffer {
    const [lo, hi] = Buffer.compare(a, b) <= 0 ? [a, b] : [b, a];
    return createHash('sha256').update(Buffer.concat([lo, hi])).digest();
  }

  it('produces the same root and leaf order for every permutation of a leaf set', () => {
    const rng = mulberry32(0x5eed);
    for (let trial = 0; trial < 30; trial++) {
      const size = 1 + Math.floor(rng() * 7); // 1..7 leaves
      const leaves = randomLeaves(rng, size);
      const expected = buildMerkleRoot(leaves);
      const expectedLeafHex = expected.leaves.map((leaf) => leaf.toString('hex'));
      for (let permutation = 0; permutation < 6; permutation++) {
        const tree = buildMerkleRoot(shuffled(rng, leaves));
        expect(tree.root.equals(expected.root)).toBe(true);
        expect(tree.leaves.map((leaf) => leaf.toString('hex'))).toEqual(expectedLeafHex);
      }
    }
  });

  it('orders each leaf pair by hash bytes, whichever side the smaller hash lands on', () => {
    const rng = mulberry32(0xc0ffee);
    let sawSortedAlready = false;
    let sawFlipped = false;
    // Each orientation has ~1/2 probability per draw; 200 trials is far beyond need.
    for (let trial = 0; trial < 200 && !(sawSortedAlready && sawFlipped); trial++) {
      const tree = buildMerkleRoot(randomLeaves(rng, 2));
      const [left, right] = tree.leaves as [Buffer, Buffer];
      const order = Buffer.compare(left, right);
      if (order === 0) continue; // identical leaves — degenerate, skip
      expect(tree.root.equals(sortedPairHash(left, right))).toBe(true);
      if (order < 0) {
        sawSortedAlready = true;
      } else {
        sawFlipped = true;
        // An order-preserving concat (what a non-sorting impl would produce) must differ.
        const unsorted = createHash('sha256').update(Buffer.concat([left, right])).digest();
        expect(tree.root.equals(unsorted)).toBe(false);
      }
    }
    expect(sawSortedAlready).toBe(true);
    expect(sawFlipped).toBe(true);
  });

  it('sorts pairs by hash at every level, not just the leaves', () => {
    const rng = mulberry32(0xbeef);
    let sawInternalFlip = false;
    for (let trial = 0; trial < 200 && !sawInternalFlip; trial++) {
      const tree = buildMerkleRoot(randomLeaves(rng, 4));
      // The two real level-1 parents, in position order.
      const [p01, p23] = tree.levels[1] as [Buffer, Buffer];
      expect(tree.root.equals(sortedPairHash(p01, p23))).toBe(true);
      if (Buffer.compare(p01, p23) > 0) {
        sawInternalFlip = true;
        // If the upper-level pair were concatenated in position order, the root would differ.
        const unsorted = createHash('sha256').update(Buffer.concat([p01, p23])).digest();
        expect(tree.root.equals(unsorted)).toBe(false);
      }
    }
    expect(sawInternalFlip).toBe(true);
  });

  it('generates verifiable proofs for every leaf across 1-, 3-, and 4-leaf trees (#91)', () => {
    const sets = [
      [{ stellar: GOLDEN.leaf.stellar, amount: BigInt(GOLDEN.leaf.amount) }],
      GOLDEN.tree3.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) })),
      GOLDEN.tree4.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) })),
    ];
    for (const leaves of sets) {
      const tree = buildMerkleRoot(leaves);
      for (const leaf of leaves) {
        const proof = getMerkleProof(tree, leaf.stellar, leaf.amount);
        expect(verifyMerkleProof(leaf.stellar, leaf.amount, proof, tree.root)).toBe(true);
        expect(verifyMerkleProof(leaf.stellar, leaf.amount + 1n, proof, tree.root)).toBe(false);
      }
    }
  });

  it('throws MerkleError when requesting a proof for a leaf not in the tree (#91)', () => {
    const tree = buildMerkleRoot([
      { stellar: GOLDEN.leaf.stellar, amount: BigInt(GOLDEN.leaf.amount) },
    ]);
    expect(() => getMerkleProof(tree, GOLDEN.leaf.stellar, BigInt(GOLDEN.leaf.amount) + 1n)).toThrow(
      MerkleError,
    );
  });
});

describe('proof verification API (#110)', () => {
  function flipFirstBit(hash: Buffer): Buffer {
    const copy = Buffer.from(hash);
    copy[0] = copy[0]! ^ 0x01;
    return copy;
  }

  const tree4Leaves = GOLDEN.tree4.leaves.map((l) => ({
    stellar: l.stellar,
    amount: BigInt(l.amount),
  }));

  it('accepts valid proofs and rejects a tampered sibling at every position', () => {
    for (const leaves of [
      GOLDEN.tree3.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) })),
      tree4Leaves,
    ]) {
      const tree = buildMerkleRoot(leaves);
      for (const leaf of leaves) {
        const proof = getMerkleProof(tree, leaf.stellar, leaf.amount);
        expect(verifyMerkleProof(leaf.stellar, leaf.amount, proof, tree.root)).toBe(true);
        proof.forEach((sibling, index) => {
          const tampered = [...proof];
          tampered[index] = flipFirstBit(sibling);
          expect(
            verifyMerkleProof(leaf.stellar, leaf.amount, tampered, tree.root),
            `tampered sibling at index ${index}`,
          ).toBe(false);
        });
      }
    }
  });

  it('rejects a tampered root, wrong amount, and truncated or extended proofs', () => {
    const tree = buildMerkleRoot(tree4Leaves);
    const leaf = tree4Leaves[0]!;
    const proof = getMerkleProof(tree, leaf.stellar, leaf.amount);

    expect(verifyMerkleProof(leaf.stellar, leaf.amount, proof, flipFirstBit(tree.root))).toBe(false);
    expect(verifyMerkleProof(leaf.stellar, leaf.amount + 1n, proof, tree.root)).toBe(false);
    expect(verifyMerkleProof(leaf.stellar, leaf.amount, proof.slice(0, -1), tree.root)).toBe(false);
    expect(verifyMerkleProof(leaf.stellar, leaf.amount, [...proof, Buffer.alloc(32)], tree.root)).toBe(
      false,
    );

    const singleTree = buildMerkleRoot([leaf]);
    expect(verifyMerkleProof(leaf.stellar, leaf.amount, [], singleTree.root)).toBe(true);
    expect(verifyMerkleProof(leaf.stellar, leaf.amount, [Buffer.alloc(32)], singleTree.root)).toBe(
      false,
    );
  });

  it('accepts hex-encoded proofs and roots and rejects tampered hex siblings', () => {
    const tree = buildMerkleRoot(tree4Leaves);
    const leaf = tree4Leaves[0]!;
    const proofHex = getMerkleProof(tree, leaf.stellar, leaf.amount).map((sibling) =>
      sibling.toString('hex'),
    );
    const rootHex = tree.root.toString('hex');

    expect(verifyMerkleProof(leaf.stellar, leaf.amount, proofHex, rootHex)).toBe(true);
    expect(verifyMerkleProof(leaf.stellar, leaf.amount, proofHex, rootHex.toUpperCase())).toBe(true);

    const tamperedHex = [...proofHex];
    tamperedHex[0] = flipFirstBit(Buffer.from(proofHex[0]!, 'hex')).toString('hex');
    expect(verifyMerkleProof(leaf.stellar, leaf.amount, tamperedHex, rootHex)).toBe(false);
  });

  it('throws MerkleError for malformed proofs, roots, and leaves', () => {
    const tree = buildMerkleRoot(tree4Leaves);
    const leaf = tree4Leaves[0]!;
    const proof = getMerkleProof(tree, leaf.stellar, leaf.amount);
    const rootHex = tree.root.toString('hex');

    expect(() => verifyMerkleProof(leaf.stellar, leaf.amount, [Buffer.alloc(31)], tree.root)).toThrow(
      MerkleError,
    );
    expect(() =>
      verifyMerkleProof(leaf.stellar, leaf.amount, [Buffer.alloc(31)], tree.root),
    ).toThrow('proof[0] must be a 32-byte hash');
    expect(() => verifyMerkleProof(leaf.stellar, leaf.amount, proof, Buffer.alloc(33))).toThrow(
      MerkleError,
    );
    expect(() => verifyMerkleProof(leaf.stellar, leaf.amount, ['not-a-hash'], rootHex)).toThrow(
      MerkleError,
    );
    expect(() => verifyMerkleProof(leaf.stellar, leaf.amount, ['00'.repeat(33)], rootHex)).toThrow(
      MerkleError,
    );
    expect(() => verifyMerkleProof(leaf.stellar, leaf.amount, proof, 'not-a-root')).toThrow(
      MerkleError,
    );
    expect(() => verifyMerkleProof('not-a-key', leaf.amount, proof, tree.root)).toThrow(MerkleError);
    expect(() =>
      verifyMerkleProof(
        leaf.stellar,
        leaf.amount,
        [new Uint8Array(32) as unknown as Buffer],
        tree.root,
      ),
    ).toThrow(MerkleError);
    expect(() =>
      verifyMerkleProof(
        leaf.stellar,
        leaf.amount,
        null as unknown as Buffer[],
        tree.root,
      ),
    ).toThrow(MerkleError);
  });
});

describe('leafPayload fuzzing (#113)', () => {
  // Deterministic xorshift64* PRNG so fuzz runs are reproducible across CI runs.
  function nextU64(state: { value: bigint }): bigint {
    let x = state.value;
    x ^= x >> 12n;
    x ^= (x << 25n) & 0xffffffffffffffffn;
    x ^= x >> 27n;
    state.value = x;
    return (x * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn;
  }

  it('never throws and always produces a 64-byte payload for random valid Stellar keys and i128 amounts', () => {
    const rng = { value: 0x123456789abcdef1n };
    const boundaryAmounts = [
      0n,
      1n,
      -1n,
      2n ** 63n - 1n,
      2n ** 63n,
      -(2n ** 63n),
      2n ** 64n - 1n,
      2n ** 64n,
      2n ** 127n - 1n,
      -(2n ** 127n),
    ];

    for (let i = 0; i < 200; i++) {
      const pubkey = Keypair.random().publicKey();
      let amount: bigint;
      if (i < boundaryAmounts.length) {
        amount = boundaryAmounts[i]!;
      } else {
        const hi = BigInt.asIntN(64, nextU64(rng));
        const lo = nextU64(rng);
        amount = (hi << 64n) | lo;
      }

      const payload = leafPayload(pubkey, amount);
      expect(payload.length).toBe(64);
      // 44-byte Address XDR: SCV_ADDRESS(18) | SC_ADDRESS_TYPE_ACCOUNT(0) | PUBLIC_KEY_TYPE_ED25519(0) | 32-byte key
      expect(payload.subarray(0, 12).toString('hex')).toBe('000000120000000000000000');
      expect(payload.subarray(12, 44).equals(StrKey.decodeEd25519PublicKey(pubkey))).toBe(true);
      // 20-byte i128 XDR: matches stellar-sdk nativeToScVal(amount, { type: 'i128' })
      expect(payload.subarray(44, 48).toString('hex')).toBe('0000000a');
      expect(
        payload.subarray(44, 64).equals(Buffer.from(nativeToScVal(amount, { type: 'i128' }).toXDR())),
      ).toBe(true);

      const digest = leafHash(pubkey, amount);
      expect(digest.length).toBe(32);
    }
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
      expect(verifyMerkleProofPath(proof)).toBe(true);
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

  it('agrees with getMerkleProof() on every leaf of the 4-leaf tree', () => {
    const entries = entriesOf(GOLDEN.tree4.leaves);
    const tree = buildMerkleRoot(entries);
    for (const leaf of GOLDEN.tree4.leaves) {
      const siblings = getMerkleProof(tree, leaf.stellar, BigInt(leaf.amount));
      const proof = buildMerkleProof(entries, leaf.stellar, BigInt(leaf.amount));
      expect(proof.siblings.map((node) => node.toString('hex'))).toEqual(
        siblings.map((node) => node.toString('hex')),
      );
      expect(verifyMerkleProof(leaf.stellar, BigInt(leaf.amount), siblings, tree.root)).toBe(true);
    }
  });

  it('omits the missing sibling for the promoted odd node of the 3-leaf tree', () => {
    const tree = buildMerkleRoot(entriesOf(GOLDEN.tree3.leaves));
    expect(tree.root.toString('hex')).toBe(GOLDEN.tree3.rootHex);

    const proofs = tree.leaves.map((_, index) => merkleProofForIndex(tree, index));
    expect(proofs.map((proof) => proof.siblings.length)).toEqual([2, 2, 1]);
    for (const proof of proofs) {
      expect(verifyMerkleProofPath(proof)).toBe(true);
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
    expect(verifyMerkleProofPath(proof)).toBe(true);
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
    expect(verifyMerkleProofPath(byPair)).toBe(true);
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

    expect(verifyMerkleProofPath(proof)).toBe(true);
    expect(
      verifyMerkleProofPath({
        ...proof,
        leaf: leafHash(GOLDEN.tree4.leaves[0]!.stellar, BigInt(GOLDEN.tree4.leaves[0]!.amount) + 1n),
      }),
    ).toBe(false);
    expect(
      verifyMerkleProofPath({
        ...proof,
        directions: [
          proof.directions[0] === 'left' ? 'right' : 'left',
          ...proof.directions.slice(1),
        ],
      }),
    ).toBe(false);
    expect(verifyMerkleProofPath({ ...proof, directions: proof.directions.slice(1) })).toBe(false);
    expect(verifyMerkleProofPath(proof, Buffer.alloc(32))).toBe(false);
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

  it('performs exactly 2n - 1 hashes (n leaf hashes + n - 1 pair hashes)', () => {
    expect(buildMerkleRoot(GOLDEN.tree3.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) }))).hashCount).toBe(5);
    expect(buildMerkleRoot(GOLDEN.tree4.leaves.map((l) => ({ stellar: l.stellar, amount: BigInt(l.amount) }))).hashCount).toBe(7);
    expect(
      buildMerkleRoot([{ stellar: GOLDEN.leaf.stellar, amount: BigInt(GOLDEN.leaf.amount) }]).hashCount,
    ).toBe(1);
  });

  it('rejects an invalid pubkey in the leaf set', () => {
    expect(() => buildMerkleRoot([{ stellar: 'not-a-key', amount: 1n }])).toThrow(MerkleError);
  });
});

describe('10k-leaf build (measured, quadratic guard)', () => {
  const LEAF_COUNT = 10_000;

  /** Deterministic, distinct ed25519 pubkeys: one per index, no fixture needed. */
  function manyLeaves(count: number): Array<{ stellar: string; amount: bigint }> {
    return Array.from({ length: count }, (_, i) => {
      const raw = Buffer.alloc(32);
      raw.writeUInt32BE(i + 1, 0);
      return { stellar: StrKey.encodeEd25519PublicKey(raw), amount: BigInt(i + 1) };
    });
  }

  it('builds a 10k-leaf tree under the time budget with provably linear hash work', () => {
    const started = performance.now();
    const tree = buildMerkleRoot(manyLeaves(LEAF_COUNT));
    const elapsedMs = performance.now() - started;

    expect(tree.root).toHaveLength(32);

    // Structural linearity: every level must be exactly ceil(prev / 2). A
    // pairing loop that ever re-processes a whole level — the classic
    // accidental quadratic — breaks this shape immediately.
    expect(tree.levels.length).toBe(15); // 10000 → 5000 → … → 1
    for (let i = 1; i < tree.levels.length; i++) {
      expect(tree.levels[i]!.length).toBe(Math.ceil(tree.levels[i - 1]!.length / 2));
    }

    // Hash work is exactly n leaf hashes + (n - 1) pair hashes. Re-hashing a
    // level from scratch (O(n²) sha256 calls) inflates this number.
    expect(tree.hashCount).toBe(2 * LEAF_COUNT - 1);

    // Measured wall-clock build time. Linear work is well under 200ms here;
    // the budget is generous so CI noise cannot flake, while a quadratic
    // regression (seconds at this size) still fails.
    expect(elapsedMs).toBeLessThan(3000);
  });
});