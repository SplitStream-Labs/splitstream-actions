import { describe, expect, it } from 'vitest';
import { Account, Contract, Keypair, nativeToScVal, rpc, Transaction, xdr } from '@stellar/stellar-sdk';
import {
  queryCycleInfo,
  relayCycleRoot,
  RelayError,
  simulateCycleRoot,
  verifyPostedCycle,
} from '../src/relay.js';
import { networkPassphrase } from '../src/registry.js';

/**
 * Always-on unit tests for the relay's failure paths and dry-run simulation.
 * Every RPC is a stub: nothing here touches a network.
 */

const VAULT = new Contract('CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM');
const ROOT = Buffer.alloc(32, 0xab);
const TOTAL = 5000000000n;

function relayOpts(server: rpc.Server, keypair = Keypair.random(), network: 'testnet' | 'mainnet' = 'testnet') {
  return {
    server,
    vault: VAULT,
    keypair,
    expectedOracleAccount: keypair.publicKey(),
    expectedVaultContract: VAULT.contractId(),
    networkPassphrase: networkPassphrase(network),
    cycleId: 7,
    root: ROOT,
    totalAmount: TOTAL,
  };
}

/** A stub RPC method that fails the test if the code under test reaches it. */
function trap(name: string) {
  return async () => {
    throw new Error(`${name} must not be called`);
  };
}

/** Stub RPC with the source account loaded; override per test. */
function stubServer(overrides: Record<string, unknown> = {}): rpc.Server {
  return {
    getAccount: async (pubkey: string) => new Account(pubkey, '1'),
    simulateTransaction: trap('simulateTransaction'),
    prepareTransaction: trap('prepareTransaction'),
    sendTransaction: trap('sendTransaction'),
    pollTransaction: trap('pollTransaction'),
    ...overrides,
  } as unknown as rpc.Server;
}

/** What the SDK's getAccount throws for an account that is not on the ledger. */
function accountNotFound(pubkey: string): Error {
  return new Error(`Account not found: ${pubkey}`);
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

describe('relayCycleRoot: failed transaction status (unit)', () => {
  /** Stub RPC that accepts the transaction, then reports the given final status. */
  function landingServer(confirmed: Record<string, unknown>) {
    return stubServer({
      prepareTransaction: async (tx: Transaction) => tx,
      sendTransaction: async () => ({ status: 'PENDING', hash: 'f'.repeat(64) }),
      pollTransaction: async () => confirmed,
    });
  }

  it('names the ledger of a FAILED transaction in the error', async () => {
    const err = await rejection(
      relayCycleRoot(relayOpts(landingServer({ status: rpc.Api.GetTransactionStatus.FAILED, ledger: 4242 }))),
    );
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toMatch(/status=FAILED/);
    expect(err.message).toContain('ledger=4242');
    expect(err.message).toContain('f'.repeat(64));
  });

  it('does not invent a ledger for a transaction that was never found', async () => {
    const err = await rejection(
      relayCycleRoot(
        relayOpts(landingServer({ status: rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 99 })),
      ),
    );
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toMatch(/status=NOT_FOUND/);
    expect(err.message).not.toContain('ledger=');
  });
});

describe('missing relay account (unit)', () => {
  const missing = () =>
    stubServer({
      getAccount: async (pubkey: string) => {
        throw accountNotFound(pubkey);
      },
    });

  it('relayCycleRoot tells the operator to fund the account, not the raw SDK error', async () => {
    const keypair = Keypair.random();
    const err = await rejection(relayCycleRoot(relayOpts(missing(), keypair)));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toContain(`relay account ${keypair.publicKey()} does not exist on testnet`);
    expect(err.message).toMatch(/fund it with XLM/);
    expect(err.message).toContain(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`);
    expect(err.message).not.toMatch(/^Account not found/);
    expect((err as RelayError).cause).toBeInstanceOf(Error);
  });

  it('omits the testnet friendbot hint on mainnet', async () => {
    const err = await rejection(relayCycleRoot(relayOpts(missing(), Keypair.random(), 'mainnet')));
    expect(err.message).toMatch(/does not exist on mainnet: fund it with XLM/);
    expect(err.message).not.toContain('friendbot');
  });

  it('queryCycleInfo gives the same actionable error', async () => {
    const pubkey = Keypair.random().publicKey();
    const err = await rejection(queryCycleInfo(missing(), VAULT, pubkey, networkPassphrase('testnet'), 0));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toContain(`relay account ${pubkey} does not exist on testnet: fund it with XLM`);
  });

  it('simulateCycleRoot gives the same actionable error', async () => {
    const err = await rejection(simulateCycleRoot(relayOpts(missing())));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toMatch(/does not exist on testnet: fund it with XLM/);
  });

  it('keeps other RPC failures distinct from a missing account', async () => {
    const server = stubServer({
      getAccount: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8000');
      },
    });
    const err = await rejection(relayCycleRoot(relayOpts(server)));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toMatch(/cannot load relay account .* from Soroban RPC: connect ECONNREFUSED/);
    expect(err.message).not.toMatch(/fund it/);
  });
});

describe('unparseable get_cycle_info reply (unit)', () => {
  const pubkey = Keypair.random().publicKey();

  function replyServer(result: unknown) {
    return stubServer({ simulateTransaction: async () => result });
  }
  const query = (result: unknown) =>
    queryCycleInfo(replyServer(result), VAULT, pubkey, networkPassphrase('testnet'), 3);

  const symbolEntry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
  const validFields = (): Array<[string, xdr.ScVal]> => [
    ['root', xdr.ScVal.scvBytes(ROOT)],
    ['total_amount', nativeToScVal(TOTAL, { type: 'i128' })],
    ['posted_at', xdr.ScVal.scvU64(1757520000n)],
    ['claims_started', xdr.ScVal.scvBool(false)],
    ['replaced', xdr.ScVal.scvBool(false)],
  ];
  const mapWith = (patch: Record<string, xdr.ScVal | null>) =>
    xdr.ScVal.scvMap(
      validFields()
        .filter(([key]) => patch[key] !== null)
        .map(([key, val]) => symbolEntry(key, patch[key] ?? val)),
    );

  const unparseable: Array<[string, xdr.ScVal, RegExp]> = [
    ['a scalar instead of a map', xdr.ScVal.scvU32(1), /unexpected get_cycle_info return type: 'scvU32'/],
    ['a vec instead of a map', xdr.ScVal.scvVec([xdr.ScVal.scvBytes(ROOT)]), /unexpected get_cycle_info return type: 'scvVec'/],
    ['a bare root', xdr.ScVal.scvBytes(ROOT), /unexpected get_cycle_info return type: 'scvBytes'/],
    ['an empty map', xdr.ScVal.scvMap([]), /empty map/],
    ['a map missing total_amount', mapWith({ total_amount: null }), /missing required fields/],
    ['a 31-byte root', mapWith({ root: xdr.ScVal.scvBytes(Buffer.alloc(31)) }), /32-byte/],
    ['a u64 total_amount', mapWith({ total_amount: xdr.ScVal.scvU64(1n) }), /total_amount must be an i128/],
    ['a string posted_at', mapWith({ posted_at: xdr.ScVal.scvString('yesterday') }), /posted_at must be a u64/],
    ['a u32 boolean', mapWith({ replaced: xdr.ScVal.scvU32(0) }), /must be booleans/],
    [
      'a non-symbol key',
      xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(0), val: xdr.ScVal.scvBytes(ROOT) })]),
      /non-symbol key/,
    ],
  ];

  it.each(unparseable)('queryCycleInfo throws on %s', async (_label, retval, message) => {
    const err = await rejection(query({ result: { retval } }));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toMatch(message);
  });

  it('throws instead of assuming "no cycle" when the simulation carries no return value', async () => {
    const err = await rejection(query({ latestLedger: 1 }));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toMatch(/get_cycle_info\(3\) simulation returned no value/);
  });

  it('still treats an explicit void reply as "no such cycle"', async () => {
    await expect(query({ result: { retval: xdr.ScVal.scvVoid() } })).resolves.toBeNull();
  });

  it('fails the post-relay readback on an unparseable reply instead of reporting success', async () => {
    const err = await rejection(
      verifyPostedCycle({
        server: replyServer({ result: { retval: xdr.ScVal.scvU32(1) } }),
        vault: VAULT,
        sourcePubkey: pubkey,
        networkPassphrase: networkPassphrase('testnet'),
        cycleId: 3,
        root: ROOT,
        totalAmount: TOTAL,
      }),
    );
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toMatch(/unexpected get_cycle_info return type/);
  });
});

describe('simulateCycleRoot dry-run (unit)', () => {
  /** Simulation stub that records the transaction it was handed. */
  function simServer(result: Record<string, unknown>) {
    const seen: Transaction[] = [];
    const server = stubServer({
      simulateTransaction: async (tx: Transaction) => {
        seen.push(tx);
        return { id: '1', events: [], _parsed: true, ...result };
      },
    });
    return { server, seen };
  }

  it('simulates post_cycle_root and reports the resource fee without submitting', async () => {
    // sendTransaction / prepareTransaction / pollTransaction are traps: any
    // attempt to submit fails the test.
    const { server, seen } = simServer({ transactionData: {}, minResourceFee: '123456', latestLedger: 777 });
    const result = await simulateCycleRoot(relayOpts(server));
    expect(result).toEqual({ minResourceFee: '123456', estimatedFee: '123556', latestLedger: 777 });

    expect(seen).toHaveLength(1);
    const tx = seen[0]!;
    expect(tx.signatures).toHaveLength(0);
    const op = tx.operations[0] as unknown as {
      type: string;
      func: { invokeContract: { functionName: unknown; args: xdr.ScVal[] } };
    };
    expect(op.type).toBe('invokeHostFunction');
    const call = op.func.invokeContract;
    expect(String(call.functionName)).toBe('post_cycle_root');
    expect(call.args.map((arg) => arg.type)).toEqual(['scvU64', 'scvBytes', 'scvI128']);
    const [cycleArg, rootArg] = call.args as [xdr.ScVal & { u64: bigint }, xdr.ScVal & { bytes: { value: Uint8Array } }];
    expect(cycleArg.u64).toBe(7n);
    expect(Buffer.from(rootArg.bytes.value).equals(ROOT)).toBe(true);
  });

  it('fails loudly when the contract would reject the call', async () => {
    const { server } = simServer({ error: 'HostError: Error(Contract, #4)', latestLedger: 777 });
    const err = await rejection(simulateCycleRoot(relayOpts(server)));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toMatch(/post_cycle_root simulation failed: HostError: Error\(Contract, #4\)/);
  });

  it('fails when archived state must be restored before a relay could land', async () => {
    const { server } = simServer({
      transactionData: {},
      minResourceFee: '100',
      latestLedger: 777,
      result: { auth: [], retval: xdr.ScVal.scvVoid() },
      restorePreamble: { minResourceFee: '999', transactionData: {} },
    });
    const err = await rejection(simulateCycleRoot(relayOpts(server)));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toMatch(/needs archived ledger entries restored first \(restore resource fee 999 stroops\)/);
  });

  it('wraps a transport failure during simulation', async () => {
    const server = stubServer({
      simulateTransaction: async () => {
        throw new Error('socket hang up');
      },
    });
    const err = await rejection(simulateCycleRoot(relayOpts(server)));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toMatch(/post_cycle_root simulation failed: socket hang up/);
  });

  it('runs the oracle self-verification before any RPC call', async () => {
    const keypair = Keypair.random();
    const server = stubServer({ getAccount: trap('getAccount') });
    const err = await rejection(
      simulateCycleRoot({ ...relayOpts(server, keypair), expectedOracleAccount: Keypair.random().publicKey() }),
    );
    expect(err.message).toMatch(/oracle identity mismatch/);
  });

  it('rejects a root that is not 32 bytes before any RPC call', async () => {
    const server = stubServer({ getAccount: trap('getAccount') });
    const err = await rejection(simulateCycleRoot({ ...relayOpts(server), root: Buffer.alloc(16) }));
    expect(err.message).toMatch(/exactly 32 bytes/);
  });
});

describe('relay RPC URL on connection failure (#132)', () => {
  const rpcUrl = 'https://rpc.example.invalid/soroban';

  function connectionRefusedServer(extra: Record<string, unknown> = {}): rpc.Server {
    return stubServer({
      getAccount: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:8000');
      },
      ...extra,
    });
  }

  it('names the explicit RPC URL when relayCycleRoot cannot load the relay account', async () => {
    const err = await rejection(
      relayCycleRoot({ ...relayOpts(connectionRefusedServer()), rpcUrl }),
    );
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toContain('connect ECONNREFUSED');
    expect(err.message).toContain(`RPC URL: ${rpcUrl}`);
  });

  it('names the explicit RPC URL for queryCycleInfo account lookup failures', async () => {
    const pubkey = Keypair.random().publicKey();
    const err = await rejection(
      queryCycleInfo(
        connectionRefusedServer(),
        VAULT,
        pubkey,
        networkPassphrase('testnet'),
        1,
        rpcUrl,
      ),
    );
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toContain('connect ECONNREFUSED');
    expect(err.message).toContain(`RPC URL: ${rpcUrl}`);
  });

  it('names the explicit RPC URL when simulateCycleRoot transport fails', async () => {
    const server = stubServer({
      simulateTransaction: async () => {
        throw new Error('socket hang up');
      },
    });
    const err = await rejection(simulateCycleRoot({ ...relayOpts(server), rpcUrl }));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toContain('socket hang up');
    expect(err.message).toContain(`RPC URL: ${rpcUrl}`);
  });

  it('falls back to the SDK server URL when no explicit rpcUrl is supplied', async () => {
    const server = {
      ...connectionRefusedServer(),
      serverURL: new URL(rpcUrl),
    } as unknown as rpc.Server;
    const err = await rejection(relayCycleRoot(relayOpts(server)));
    expect(err).toBeInstanceOf(RelayError);
    expect(err.message).toContain(`RPC URL: ${rpcUrl}`);
  });

  it('names the RPC URL on prepareTransaction and sendTransaction transport failures', async () => {
    const keypair = Keypair.random();
    const prepareErr = await rejection(
      relayCycleRoot({
        ...relayOpts(
          stubServer({
            prepareTransaction: async () => {
              throw new Error('fetch failed');
            },
          }),
          keypair,
        ),
        rpcUrl,
      }),
    );
    expect(prepareErr.message).toContain('prepareTransaction for post_cycle_root failed');
    expect(prepareErr.message).toContain(`RPC URL: ${rpcUrl}`);

    const sendErr = await rejection(
      relayCycleRoot({
        ...relayOpts(
          stubServer({
            prepareTransaction: async (tx: Transaction) => tx,
            sendTransaction: async () => {
              throw new Error('fetch failed');
            },
          }),
          keypair,
        ),
        rpcUrl,
      }),
    );
    expect(sendErr.message).toContain('sendTransaction for post_cycle_root failed');
    expect(sendErr.message).toContain(`RPC URL: ${rpcUrl}`);
  });
});
