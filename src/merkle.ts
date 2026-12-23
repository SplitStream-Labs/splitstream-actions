import { createHash } from 'node:crypto';
import { StrKey, xdr } from '@stellar/stellar-sdk';

/**
 * Merkle generation — must match splitstream-core's `merkle::leaf_hash` exactly.
 *
 * A leaf is
 *
 *   sha256( xdr_encode(ScVal(Address(stellar_pubkey))) || xdr_encode(ScVal(i128(amount))) )
 *
 * where both halves are the full ScVal XDR produced by soroban-sdk's `ToXdr`
 * trait (verified against the Rust SDK source: ToXdr serializes "to XDR in its
 * ScVal form", i.e. with the ScVal union discriminant):
 *
 *   - Address:   u32(SCV_ADDRESS=18) || u32(SC_ADDRESS_TYPE_ACCOUNT=0) || 32-byte ed25519
 *   - i128:      u32(SCV_I128=10) || int64 hi || uint64 lo   (two's complement, 128-bit)
 *
 * We do NOT use any Merkle library's default leaf hashing (e.g.
 * merkletreejs's double-sha256 of raw buffers) — the leaf bytes are produced
 * here, from the contract's exact XDR layout, and pinned by the cross-language
 * golden fixture in test/fixtures/merkle.golden.json.
 *
 * Tree construction: sorted-pair Merkle tree. At each level, children are
 * paired left-to-right and concatenated in ascending byte order before
 * hashing; an odd node is promoted to the next level unchanged. This must match
 * the verification algorithm in the contract's merkle.rs.
 */

export class MerkleError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MerkleError';
  }
}

const I128_MIN = -(2n ** 127n);
const I128_MAX = 2n ** 127n - 1n;

/** ScVal encoding of a signed 128-bit amount (stroops), byte-identical to soroban-sdk's `i128.to_xdr()`. */
export function scvI128(amount: bigint): xdr.ScVal {
  if (amount < I128_MIN || amount > I128_MAX) {
    throw new MerkleError(`amount out of i128 range: ${amount}`);
  }
  const hi = BigInt.asIntN(64, amount >> 64n);
  const lo = amount & 0xffffffffffffffffn;
  return xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64(hi), lo: xdr.Uint64(lo) }));
}

/** ScVal encoding of an ed25519 address, byte-identical to soroban-sdk's `Address.to_xdr()`. */
export function addressScVal(stellarPubkey: string): xdr.ScVal {
  if (!StrKey.isValidEd25519PublicKey(stellarPubkey)) {
    throw new MerkleError(`invalid stellar public key: '${stellarPubkey}'`);
  }
  const pkBytes = StrKey.decodeEd25519PublicKey(stellarPubkey);
  const publicKey = xdr.PublicKey.publicKeyTypeEd25519(pkBytes);
  const scAddress = xdr.ScAddress.scAddressTypeAccount(publicKey);
  return xdr.ScVal.scvAddress(scAddress);
}

/** The 64-byte pre-image (Address XDR || i128 XDR) hashed into a leaf. */
export function leafPayload(stellarPubkey: string, amount: bigint): Buffer {
  return Buffer.concat([addressScVal(stellarPubkey).toXDR(), scvI128(amount).toXDR()]);
}

/** sha256 of the leaf pre-image — the value compared against splitstream-core's `merkle::leaf_hash`. */
export function leafHash(stellarPubkey: string, amount: bigint): Buffer {
  return createHash('sha256').update(leafPayload(stellarPubkey, amount)).digest();
}

export interface MerkleLeaf {
  stellar: string;
  amount: bigint;
}

function hashOrderedPair(left: Buffer, right: Buffer): Buffer {
  return createHash('sha256').update(Buffer.concat([left, right])).digest();
}

function hashSortedPair(a: Buffer, b: Buffer): Buffer {
  const [lo, hi] = Buffer.compare(a, b) <= 0 ? [a, b] : [b, a];
  return hashOrderedPair(lo, hi);
}

export interface MerkleTree {
  root: Buffer;
  leaves: Buffer[];
  levels: Buffer[][];
  /**
   * Total sha256 invocations performed while building the tree: one per leaf
   * plus one per internal pair, i.e. exactly `2n - 1` for `n` leaves. A
   * regression that re-hashes levels (accidentally quadratic work) inflates
   * this count, which `test/merkle.test.ts` pins for a 10k-leaf build.
   */
  hashCount: number;
}

/**
 * Builds the sorted-pair Merkle tree over the payout leaves.
 *
 * Leaf order is deterministic: ascending stellar pubkey bytes. The manifest
 * entries may be in any order; the tree pins the order itself, so the root is
 * reproducible from the manifest alone.
 *
 * Cost is O(n log n) with O(1) work per comparison: public keys are decoded
 * exactly once, before the sort, never inside the comparator (a comparator
 * that decodes re-verifies strkey checksums O(n log n) times).
 *
 * Duplicate payout addresses are rejected: two leaves for one address would
 * make the address's leaf ambiguous (a claim could pick either amount), and the
 * contract credits a pull-payment balance per proof, not per address.
 */
export function buildMerkleRoot(entries: MerkleLeaf[]): MerkleTree {
  if (entries.length === 0) {
    throw new MerkleError('cannot build a Merkle tree from zero leaves');
  }

  const sorted = entries
    .map((entry) => {
      if (!StrKey.isValidEd25519PublicKey(entry.stellar)) {
        throw new MerkleError(`invalid stellar public key: '${entry.stellar}'`);
      }
      return { entry, key: Buffer.from(StrKey.decodeEd25519PublicKey(entry.stellar)) };
    })
    .sort((a, b) => Buffer.compare(a.key, b.key));

  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i]!.key.equals(sorted[i - 1]!.key)) {
      throw new MerkleError(
        `duplicate stellar address in payout leaves: '${sorted[i]!.entry.stellar}'; ` +
          `each contributor must have a unique payout address`,
      );
    }
  }

  let hashCount = 0;
  let level = sorted.map(({ entry }) => {
    hashCount += 1;
    return leafHash(entry.stellar, entry.amount);
  });
  const levels: Buffer[][] = [level];

  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i]!;
      const right = level[i + 1];
      if (right === undefined) {
        next.push(left); // odd node promoted — no hash
      } else {
        hashCount += 1;
        next.push(hashSortedPair(left, right));
      }
    }
    level = next;
    levels.push(level);
  }

  return { root: level[0]!, leaves: levels[0]!, levels, hashCount };
}

/**
 * Extracts the bottom-up sorted-pair Merkle proof (sibling hashes) for a
 * `(stellarPubkey, amount)` leaf from a tree built by {@link buildMerkleRoot}.
 *
 * Matches `contracts/vault/src/merkle.rs::verify_proof`: at each level where
 * the node has a sibling, that sibling is appended; an odd promoted node adds
 * no sibling at that level.
 */
export function getMerkleProof(
  tree: MerkleTree,
  stellarPubkey: string,
  amount: bigint,
): Buffer[] {
  const target = leafHash(stellarPubkey, amount);
  let idx = tree.leaves.findIndex((leaf) => leaf.equals(target));
  if (idx === -1) {
    throw new MerkleError(
      `leaf for (${stellarPubkey}, ${amount}) is not present in the Merkle tree`,
    );
  }

  const proof: Buffer[] = [];
  for (let levelIdx = 0; levelIdx < tree.levels.length - 1; levelIdx++) {
    const level = tree.levels[levelIdx]!;
    const siblingIdx = idx % 2 === 0 ? idx + 1 : idx - 1;
    if (siblingIdx < level.length) {
      proof.push(level[siblingIdx]!);
    }
    idx = Math.floor(idx / 2);
  }
  return proof;
}

/** A 32-byte hash as raw bytes or as a 64-character hex string. */
export type MerkleHash = Buffer | string;

function toHash32(value: MerkleHash, label: string): Buffer {
  if (typeof value === 'string') {
    if (!/^[0-9a-fA-F]{64}$/.test(value)) {
      throw new MerkleError(`${label} must be 32 bytes encoded as exactly 64 hex characters`);
    }
    return Buffer.from(value, 'hex');
  }
  if (!Buffer.isBuffer(value) || value.length !== 32) {
    throw new MerkleError(`${label} must be a 32-byte hash`);
  }
  return value;
}

/**
 * Verifies a sorted-pair Merkle proof for `(stellarPubkey, amount)` against
 * `root`, mirroring `contracts/vault/src/merkle.rs::verify_proof`.
 *
 * Returns `true` only when folding every sibling into the leaf hash reproduces
 * `root`. A tampered sibling, wrong amount, truncated or extended proof, or a
 * different root returns `false`. Siblings and `root` may be raw `Buffer`s or
 * 64-character hex strings (the manifest proof format). Malformed hashes and
 * invalid leaf inputs throw `MerkleError`.
 */
export function verifyMerkleProof(
  stellarPubkey: string,
  amount: bigint,
  proof: readonly MerkleHash[],
  root: MerkleHash,
): boolean {
  if (!Array.isArray(proof)) {
    throw new MerkleError('proof must be an array of 32-byte sibling hashes');
  }
  const rootBytes = toHash32(root, 'root');
  const siblings = proof.map((sibling, index) => toHash32(sibling, `proof[${index}]`));

  let hash = leafHash(stellarPubkey, amount);
  for (const sibling of siblings) {
    hash = hashSortedPair(hash, sibling);
  }
  return hash.equals(rootBytes);
}

/** Which side of a pair a sibling sits on. `'left'` folds as sha256(sibling || hash). */
export type MerkleDirection = 'left' | 'right';

export interface MerkleProof {
  /** Hash of the proven leaf. */
  leaf: Buffer;
  /** Index of the leaf in the tree's ascending-pubkey leaf order. */
  leafIndex: number;
  /** Sibling hashes from the leaf's level up to the root, bottom-up. */
  siblings: Buffer[];
  /** Side of each sibling, parallel to `siblings`. */
  directions: MerkleDirection[];
  /** Root the proof folds to. */
  root: Buffer;
}

/**
 * Sibling path for the leaf at `index`, matching the proof format the contract
 * verifies (`credit_claim(contributor, cycle_id, amount, proof)` takes a plain
 * `Vec<BytesN<32>>` of siblings).
 *
 * `directions` records where each sibling sits relative to the running hash
 * (`'left'` => sha256(sibling || hash)). The contract's verifier does not need
 * them — it concatenates every pair in ascending byte order, and the sorted-pair
 * construction makes both folds identical — but consumers that verify without
 * sorting can fold in the recorded order.
 *
 * A promoted odd node has no sibling at its level, so that level contributes
 * neither a sibling nor a direction.
 */
export function merkleProofForIndex(tree: MerkleTree, index: number): MerkleProof {
  if (!Number.isInteger(index) || index < 0 || index >= tree.leaves.length) {
    throw new MerkleError(
      `leaf index out of range: ${index} (tree has ${tree.leaves.length} leaf/leaves)`,
    );
  }

  const siblings: Buffer[] = [];
  const directions: MerkleDirection[] = [];
  let position = index;
  for (let depth = 0; depth < tree.levels.length - 1; depth += 1) {
    const level = tree.levels[depth]!;
    const sibling = level[position % 2 === 0 ? position + 1 : position - 1];
    if (sibling !== undefined) {
      const current = level[position]!;
      siblings.push(sibling);
      directions.push(Buffer.compare(sibling, current) <= 0 ? 'left' : 'right');
    }
    position = Math.floor(position / 2);
  }

  return { leaf: tree.leaves[index]!, leafIndex: index, siblings, directions, root: tree.root };
}

/**
 * Builds the tree over `entries` and returns the proof for one contributor's
 * leaf. The amount is optional when the address appears exactly once (it must);
 * supply it to assert the exact `(address, amount)` pair being proven.
 *
 * Throws {@link MerkleError} when the address is absent from the entries, when
 * the supplied amount does not match, or when the tree itself is invalid
 * (duplicate addresses, zero entries).
 */
export function buildMerkleProof(
  entries: MerkleLeaf[],
  stellar: string,
  amount?: bigint,
): MerkleProof {
  const tree = buildMerkleRoot(entries);
  const target = amount === undefined
    ? entries.find((entry) => entry.stellar === stellar)
    : { stellar, amount };
  if (target === undefined) {
    throw new MerkleError(`leaf not found in the tree: '${stellar}' has no payout entry`);
  }

  const leaf = leafHash(target.stellar, target.amount);
  const index = tree.leaves.findIndex((node) => node.equals(leaf));
  if (index === -1) {
    throw new MerkleError(
      `leaf not found in the tree: no payout entry for '${stellar}' with amount ${target.amount}`,
    );
  }
  return merkleProofForIndex(tree, index);
}

/**
 * Folds `proof` bottom-up using its recorded directions and compares the result
 * with `root` (default: the proof's own root). Direction-sensitive on purpose —
 * it is the check that the sibling path and its directions are consistent.
 */
export function verifyMerkleProofPath(proof: MerkleProof, root: Buffer = proof.root): boolean {
  if (proof.siblings.length !== proof.directions.length) return false;
  let hash = proof.leaf;
  for (const [i, sibling] of proof.siblings.entries()) {
    hash =
      proof.directions[i] === 'left'
        ? hashOrderedPair(sibling, hash)
        : hashOrderedPair(hash, sibling);
  }
  return hash.equals(root);
}
