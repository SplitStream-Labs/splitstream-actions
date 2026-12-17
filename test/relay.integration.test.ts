import { describe, expect, it } from 'vitest';
import process from 'node:process';
import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  TimeoutInfinite,
  TransactionBuilder,
  xdr,
  type Transaction,
} from '@stellar/stellar-sdk';
import {
  assertRootArgPinned,
  DEFAULT_MAX_FEE,
  ledgerCloseTime,
  parseCycleInfo,
  queryCycleInfo,
  relayCycleRoot,
  scvU64,
  verifyPostedCycle,
} from '../src/relay.js';
import { scvI128 } from '../src/merkle.js';
import { networkPassphrase } from '../src/registry.js';

/**
 * Testnet-only integration tests. Skipped unless every gate is satisfied:
 *
 *   RUN_RELAY_INTEGRATION=1        run the read-only suite
 *   SOROBAN_RPC_URL=...            e.g. https://soroban-testnet.stellar.org
 *   SPLITSTREAM_VAULT_CONTRACT=... deployed splitstream-core contract (C...)
 *   ORACLE_SECRET_KEY=...          funded relay keypair secret (S...)
 *
 * The submit test additionally requires RUN_RELAY_SUBMIT=1 because it is
 * state-changing on testnet (posts a real cycle root). Run it against a throwaway
 * vault/contract, never a shared one.
 */

const rpcUrl = process.env.SOROBAN_RPC_URL ?? '';
const vaultContract = process.env.SPLITSTREAM_VAULT_CONTRACT ?? '';
const oracleSecret = process.env.ORACLE_SECRET_KEY ?? '';

const runReadOnly =
  process.env.RUN_RELAY_INTEGRATION === '1' &&
  rpcUrl !== '' &&
  vaultContract !== '' &&
  oracleSecret !== '';
const runSubmit = runReadOnly && process.env.RUN_RELAY_SUBMIT === '1';

describe('relayCycleRoot oracle self-verification (unit)', () => {
  it('fails loudly before any RPC call when the secret does not match the registry oracleAccount', async () => {
    const keypair = Keypair.random();
    const otherKeypair = Keypair.random();
    // A trap server: if the identity check does not run first, getAccount
    // would be hit and throw — the mismatch must be caught before any RPC.
    const trapServer = {
      getAccount: async () => {
        throw new Error('RPC should never be reached: oracle identity mismatch must fail first');
      },
    } as unknown as rpc.Server;
    await expect(
      relayCycleRoot({
        server: trapServer,
        vault: new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'),
        keypair,
        expectedOracleAccount: otherKeypair.publicKey(),
        networkPassphrase: networkPassphrase('testnet'),
        cycleId: 1,
        root: Buffer.alloc(32, 0xab),
        totalAmount: 1n,
      }),
    ).rejects.toThrow(/oracle identity mismatch/);
  });

  it('accepts a matching secret and proceeds to the RPC layer', async () => {
    const keypair = Keypair.random();
    let rpcCalled = false;
    const stubServer = {
      getAccount: async () => {
        rpcCalled = true;
        throw new Error('getAccount reached (expected — identity matched)');
      },
    } as unknown as rpc.Server;
    await expect(
      relayCycleRoot({
        server: stubServer,
        vault: new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'),
        keypair,
        expectedOracleAccount: keypair.publicKey(),
        networkPassphrase: networkPassphrase('testnet'),
        cycleId: 1,
        root: Buffer.alloc(32, 0xab),
        totalAmount: 1n,
      }),
    ).rejects.toThrow(/getAccount reached/);
    expect(rpcCalled).toBe(true);
  });
});

/** Builds an unsigned `post_cycle_root` transaction offline (no RPC needed). */
function postCycleRootTx(opts: {
  root: Buffer;
  totalAmount?: bigint;
  cycleId?: number;
  fee?: string;
  source?: Account;
  rootArg?: xdr.ScVal;
}): Transaction {
  const source = opts.source ?? new Account(Keypair.random().publicKey(), '0');
  const vault = new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM');
  return new TransactionBuilder(source, {
    fee: opts.fee ?? String(BASE_FEE),
    networkPassphrase: networkPassphrase('testnet'),
  })
    .addOperation(
      vault.call(
        'post_cycle_root',
        scvU64(opts.cycleId ?? 1),
        opts.rootArg ?? xdr.ScVal.scvBytes(opts.root),
        scvI128(opts.totalAmount ?? 1n),
      ),
    )
    .setTimeout(TimeoutInfinite)
    .build();
}

describe('assertRootArgPinned (unit)', () => {
  const root = Buffer.alloc(32, 0xcd);

  it('accepts a transaction whose root argument is byte-for-byte the Merkle root', () => {
    expect(() => assertRootArgPinned(postCycleRootTx({ root }), root)).not.toThrow();
  });

  it('rejects a transaction carrying a different root', () => {
    const tx = postCycleRootTx({ root: Buffer.alloc(32, 0xce) });
    expect(() => assertRootArgPinned(tx, root)).toThrow(/does not match the Merkle root buffer/);
  });

  it('rejects a root argument that is not ScVal Bytes', () => {
    const tx = postCycleRootTx({ root, rootArg: xdr.ScVal.scvU32(1) });
    expect(() => assertRootArgPinned(tx, root)).toThrow(/must be ScVal Bytes/);
  });

  it('rejects a transaction that is not a contract invocation', () => {
    const source = new Account(Keypair.random().publicKey(), '0');
    const tx = new TransactionBuilder(source, {
      fee: String(BASE_FEE),
      networkPassphrase: networkPassphrase('testnet'),
    })
      .addOperation(Operation.bumpSequence({ bumpTo: '0' }))
      .setTimeout(TimeoutInfinite)
      .build();
    expect(() => assertRootArgPinned(tx, root)).toThrow(/expected an invokeHostFunction/);
  });

  it('rejects a root buffer that is not 32 bytes', () => {
    expect(() => assertRootArgPinned(postCycleRootTx({ root }), Buffer.alloc(16))).toThrow(
      /exactly 32 bytes/,
    );
  });
});

describe('relayCycleRoot root pin and fee cap (unit)', () => {
  const root = Buffer.alloc(32, 0xab);

  /**
   * Stub server: loads the account, "prepares" by handing back a fixed
   * transaction, and records whether submission was ever reached (it always
   * throws a sentinel from sendTransaction, so nothing lands anywhere).
   */
  function stubServer(prepared: Transaction, log: { sent: boolean }): rpc.Server {
    return {
      getAccount: async (pubkey: string) => new Account(pubkey, '1'),
      prepareTransaction: async () => prepared,
      sendTransaction: async () => {
        log.sent = true;
        throw new Error('SENTINEL: sendTransaction reached — fee cap and root pin both passed');
      },
    } as unknown as rpc.Server;
  }

  function relayOpts(
    server: rpc.Server,
    keypair: Keypair,
    extra: Partial<Parameters<typeof relayCycleRoot>[0]> = {},
  ) {
    return {
      server,
      vault: new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'),
      keypair,
      expectedOracleAccount: keypair.publicKey(),
      networkPassphrase: networkPassphrase('testnet'),
      cycleId: 7,
      root,
      totalAmount: 42n,
      ...extra,
    };
  }

  it('refuses to sign when the prepared transaction carries a different root', async () => {
    const keypair = Keypair.random();
    const log = { sent: false };
    // prepareTransaction hands back an envelope whose root is not the root we
    // computed — the pin must catch it before anything is signed or sent.
    const drifted = postCycleRootTx({ root: Buffer.alloc(32, 0x99) });
    await expect(relayCycleRoot(relayOpts(stubServer(drifted, log), keypair))).rejects.toThrow(
      /does not match the Merkle root buffer/,
    );
    expect(log.sent).toBe(false);
  });

  it('refuses to relay when the prepared fee exceeds the default maximum', async () => {
    const keypair = Keypair.random();
    const log = { sent: false };
    const spike = postCycleRootTx({ root, fee: String(DEFAULT_MAX_FEE + 1n) });
    await expect(relayCycleRoot(relayOpts(stubServer(spike, log), keypair))).rejects.toThrow(
      /above the configured maximum/,
    );
    expect(log.sent).toBe(false);
  });

  it('refuses to relay when the prepared fee exceeds an explicit maxFee', async () => {
    const keypair = Keypair.random();
    const log = { sent: false };
    const tx = postCycleRootTx({ root, fee: '100' });
    await expect(
      relayCycleRoot(relayOpts(stubServer(tx, log), keypair, { maxFee: 50n })),
    ).rejects.toThrow(/above the configured maximum of 50 stroops/);
    expect(log.sent).toBe(false);
  });

  it('rejects a non-positive maxFee before touching the RPC', async () => {
    const keypair = Keypair.random();
    const trapServer = {
      getAccount: async () => {
        throw new Error('RPC should never be reached: invalid maxFee must fail first');
      },
    } as unknown as rpc.Server;
    await expect(
      relayCycleRoot(relayOpts(trapServer, keypair, { maxFee: 0n })),
    ).rejects.toThrow(/max_fee must be a positive number of stroops/);
  });

  it('relays when the fee is within the cap (reaches the submit step)', async () => {
    const keypair = Keypair.random();
    const log = { sent: false };
    const tx = postCycleRootTx({ root, fee: '100' });
    await expect(relayCycleRoot(relayOpts(stubServer(tx, log), keypair))).rejects.toThrow(
      /SENTINEL: sendTransaction reached/,
    );
    expect(log.sent).toBe(true);
  });

  it('caps the fee-bump outer fee too, and still submits when within the cap', async () => {
    const keypair = Keypair.random();
    const feeBumpKeypair = Keypair.random();
    const inner = postCycleRootTx({ root, fee: '100' });

    // Inner fee (100) is within a 100-stroop cap, but the fee-bump envelope's
    // outer fee is BASE_FEE * (ops + 1) + resourceFee = 200 — over the cap.
    const logOver = { sent: false };
    await expect(
      relayCycleRoot(relayOpts(stubServer(inner, logOver), keypair, { maxFee: 100n, feeBumpKeypair })),
    ).rejects.toThrow(/fee-bump transaction would cost 200 stroops/);
    expect(logOver.sent).toBe(false);

    // Same fee bump, default cap: wraps, signs and reaches the submit step.
    const logOk = { sent: false };
    await expect(
      relayCycleRoot(relayOpts(stubServer(inner, logOk), keypair, { feeBumpKeypair })),
    ).rejects.toThrow(/SENTINEL: sendTransaction reached/);
    expect(logOk.sent).toBe(true);
  });
});

describe.skipIf(!runReadOnly)('relay integration (testnet, read-only)', () => {
  // Construction happens inside the tests: describe.skipIf still evaluates the
  // callback body, so building the client here would throw when gated off.

  it('queries cycle info for an explicit cycle id without error', async () => {
    const server = new rpc.Server(rpcUrl);
    const vault = new Contract(vaultContract);
    const keypair = Keypair.fromSecret(oracleSecret);
    // The contract cannot enumerate cycles: the caller supplies the id. Cycle 0
    // exists on a vault that has run once; a never-posted cycle returns None
    // (ScVal void). Either is a well-formed reply.
    const cycle = await queryCycleInfo(
      server,
      vault,
      keypair.publicKey(),
      networkPassphrase('testnet'),
      0,
    );
    if (cycle !== null) {
      expect(cycle.root).toHaveLength(32);
      expect(cycle.postedAt).toBeGreaterThan(0);
      expect(typeof cycle.totalAmount).toBe('bigint');
      expect(typeof cycle.claimsStarted).toBe('boolean');
      expect(typeof cycle.replaced).toBe('boolean');
    }
  });

  it('resolves a ledger close time to ISO 8601', async () => {
    const server = new rpc.Server(rpcUrl);
    const latest = await server.getLatestLedger();
    const iso = await ledgerCloseTime(server, latest.sequence);
    expect(Number.isNaN(Date.parse(iso))).toBe(false);
    expect(new Date(iso).getUTCFullYear()).toBeGreaterThan(2020);
  });
});

describe.skipIf(!runSubmit)('relay submit (testnet, state-changing)', () => {
  it('posts a cycle root and confirms it landed', async () => {
    const server = new rpc.Server(rpcUrl);
    const vault = new Contract(vaultContract);
    const keypair = Keypair.fromSecret(oracleSecret);
    const result = await relayCycleRoot({
      server,
      vault,
      keypair,
      expectedOracleAccount: keypair.publicKey(),
      networkPassphrase: networkPassphrase('testnet'),
      // Deliberately absurd cycle id so it can never collide with a real cycle.
      cycleId: 999_999,
      root: Buffer.alloc(32, 0xab),
      totalAmount: 1n,
    });
    expect(result.status).toBe('SUCCESS');
    expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.ledger).toBeGreaterThan(0);
  });
});

describe('ledgerCloseTime (unit)', () => {
  /** Stub RPC returning one ledger record. */
  function ledgerServer(ledger: { sequence: number; ledgerCloseTime: string | number }) {
    return {
      getLedgers: async () => ({ ledgers: [ledger], oldestLedger: 1 }),
    } as unknown as rpc.Server;
  }

  it('treats the RPC close time as unix seconds, not a date string', async () => {
    await expect(
      ledgerCloseTime(ledgerServer({ sequence: 42, ledgerCloseTime: '1757520000' }), 42),
    ).resolves.toBe('2025-09-10T16:00:00.000Z');
  });

  it('accepts a numeric close time', async () => {
    await expect(
      ledgerCloseTime(ledgerServer({ sequence: 42, ledgerCloseTime: 1757520000 }), 42),
    ).resolves.toBe('2025-09-10T16:00:00.000Z');
  });

  it('throws on a missing or unparseable close time', async () => {
    await expect(
      ledgerCloseTime(ledgerServer({ sequence: 42, ledgerCloseTime: 'not-a-time' }), 42),
    ).rejects.toThrow(/unusable ledger close time/);
  });

  it('throws when the RPC returns no ledger for that sequence', async () => {
    const empty = { getLedgers: async () => ({ ledgers: [], oldestLedger: 1 }) } as unknown as rpc.Server;
    await expect(ledgerCloseTime(empty, 42)).rejects.toThrow(/no ledger 42/);
  });
});

describe('verifyPostedCycle (unit)', () => {
  const root = Buffer.alloc(32, 7);
  const totalAmount = 5000000000n;
  const ctx = {
    vault: new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM'),
    sourcePubkey: Keypair.random().publicKey(),
    networkPassphrase: networkPassphrase('testnet'),
    cycleId: 4,
    root,
    totalAmount,
  };

  /** Minimal CycleInfo map, as soroban-sdk returns it from get_cycle_info. */
  function cycleInfoMap(overrides: { root?: Buffer; total?: bigint; retval?: xdr.ScVal } = {}) {
    if (overrides.retval !== undefined) return overrides.retval;
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('root'), val: xdr.ScVal.scvBytes(overrides.root ?? root) }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('total_amount'),
        val: nativeToScVal(overrides.total ?? totalAmount, { type: 'i128' }),
      }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('posted_at'), val: xdr.ScVal.scvU64(1757520000n) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('claims_started'), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('replaced'), val: xdr.ScVal.scvBool(false) }),
    ]);
  }

  /** Stub RPC: load the source account, then return the supplied retval. */
  function stubServer(retval: xdr.ScVal): rpc.Server {
    return {
      getAccount: async (pubkey: string) => new Account(pubkey, '1'),
      simulateTransaction: async () => ({ result: { retval } }),
    } as unknown as rpc.Server;
  }

  it('accepts a readback that matches the submitted root and total', async () => {
    const info = await verifyPostedCycle({ ...ctx, server: stubServer(cycleInfoMap()) });
    expect(info.root.equals(root)).toBe(true);
    expect(info.totalAmount).toBe(totalAmount);
    expect(info.postedAt).toBe(1757520000);
  });

  it('throws when the stored root differs from the submitted root', async () => {
    await expect(
      verifyPostedCycle({ ...ctx, server: stubServer(cycleInfoMap({ root: Buffer.alloc(32, 9) })) }),
    ).rejects.toThrow(/on-chain root mismatch/);
  });

  it('throws when the stored total differs from the submitted total', async () => {
    await expect(
      verifyPostedCycle({ ...ctx, server: stubServer(cycleInfoMap({ total: 1n })) }),
    ).rejects.toThrow(/on-chain total mismatch/);
  });

  it('throws when the cycle is missing on-chain', async () => {
    await expect(
      verifyPostedCycle({ ...ctx, server: stubServer(xdr.ScVal.scvVoid()) }),
    ).rejects.toThrow(/returned no cycle/);
  });
});

describe('parseCycleInfo (unit)', () => {
  /** Builds the ScVal map soroban-sdk emits for a #[contracttype] CycleInfo. */
  function cycleInfoMap(overrides: {
    root?: xdr.ScVal;
    totalAmount?: xdr.ScVal;
    postedAt?: xdr.ScVal;
    claimsStarted?: xdr.ScVal;
    replaced?: xdr.ScVal;
    extra?: Array<[string, xdr.ScVal]>;
    drop?: string[];
    nonSymbolKey?: boolean;
  } = {}): xdr.ScVal {
    const entry = (key: string, val: xdr.ScVal) =>
      new xdr.ScMapEntry({
        key: overrides.nonSymbolKey === true ? xdr.ScVal.scvU32(1) : xdr.ScVal.scvSymbol(key),
        val,
      });
    const fields: Array<[string, xdr.ScVal]> = [
      ['root', xdr.ScVal.scvBytes(Buffer.alloc(32, 7))],
      ['total_amount', nativeToScVal(5000000000n, { type: 'i128' })],
      ['posted_at', xdr.ScVal.scvU64(1757520000n)],
      ['claims_started', xdr.ScVal.scvBool(false)],
      ['replaced', xdr.ScVal.scvBool(true)],
      ...(overrides.extra ?? []),
    ];
    const byName = {
      root: overrides.root,
      total_amount: overrides.totalAmount,
      posted_at: overrides.postedAt,
      claims_started: overrides.claimsStarted,
      replaced: overrides.replaced,
    };
    const entries = fields
      .filter(([name]) => !(overrides.drop ?? []).includes(name))
      .map(([name, val]) => entry(name, (byName as Record<string, xdr.ScVal | undefined>)[name] ?? val));
    return xdr.ScVal.scvMap(entries);
  }

  it('parses the real 5-field CycleInfo map', () => {
    const info = parseCycleInfo(cycleInfoMap());
    expect(info).toEqual({
      root: Buffer.alloc(32, 7),
      totalAmount: 5000000000n,
      postedAt: 1757520000,
      claimsStarted: false,
      replaced: true,
    });
  });

  it('is order-independent (soroban-sdk emits keys sorted alphabetically)', () => {
    const info = parseCycleInfo(
      cycleInfoMap({ extra: [['zzz', xdr.ScVal.scvU32(9)]] }), // unsorted extra entry
    );
    expect(info?.postedAt).toBe(1757520000);
    expect(info?.replaced).toBe(true);
  });

  it('treats void / missing results as "no such cycle"', () => {
    expect(parseCycleInfo(xdr.ScVal.scvVoid())).toBeNull();
    expect(parseCycleInfo(undefined)).toBeNull();
    expect(parseCycleInfo(null)).toBeNull();
  });

  it('throws on a non-map reply rather than guessing', () => {
    expect(() => parseCycleInfo(xdr.ScVal.scvU32(1))).toThrow();
    expect(() => parseCycleInfo(xdr.ScVal.scvVec([]))).toThrow();
  });

  it('throws on an empty map', () => {
    expect(() => parseCycleInfo(xdr.ScVal.scvMap([]))).toThrow();
  });

  it('throws when a required field is missing', () => {
    expect(() => parseCycleInfo(cycleInfoMap({ drop: ['root'] }))).toThrow(/missing required fields/);
    expect(() => parseCycleInfo(cycleInfoMap({ drop: ['posted_at', 'replaced'] }))).toThrow(
      /missing required fields/,
    );
  });

  it('throws on a non-symbol map key', () => {
    expect(() => parseCycleInfo(cycleInfoMap({ nonSymbolKey: true }))).toThrow(/non-symbol key/);
  });

  it('throws on wrong field types', () => {
    expect(() =>
      parseCycleInfo(cycleInfoMap({ root: xdr.ScVal.scvU32(1) })),
    ).toThrow(/root must be a 32-byte Bytes/);
    expect(() =>
      parseCycleInfo(cycleInfoMap({ root: xdr.ScVal.scvBytes(Buffer.alloc(16)) })),
    ).toThrow(/32-byte/);
    expect(() =>
      parseCycleInfo(cycleInfoMap({ postedAt: xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64(0n), lo: xdr.Uint64(0n) })) })),
    ).toThrow(/posted_at must be a u64/);
    expect(() =>
      parseCycleInfo(cycleInfoMap({ claimsStarted: xdr.ScVal.scvU64(1n) })),
    ).toThrow(/must be booleans/);
    expect(() =>
      parseCycleInfo(cycleInfoMap({ totalAmount: xdr.ScVal.scvU64(1n) })),
    ).toThrow(/total_amount must be an i128/);
  });
});