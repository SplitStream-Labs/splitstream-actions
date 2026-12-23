import * as core from '@actions/core';
import {
  BASE_FEE,
  Contract,
  FeeBumpTransaction,
  Keypair,
  Networks,
  rpc,
  scValToBigInt,
  TimeoutInfinite,
  Transaction,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { defaultRpcUrl } from './registry.js';
import type { SplitstreamNetwork } from '../schemas/splitstream.schema.js';
import { scvI128 } from './merkle.js';

/**
 * Soroban RPC layer — the single integration point with the deployed
 * splitstream-core contract. The contract interface (verified against
 * splitstream-core's source, which is immutable at its deployed contract id):
 *
 *   get_cycle_info(cycle_id: u64) -> Option<CycleInfo>
 *     where CycleInfo is a #[contracttype] record serialized as an ScVal map
 *     keyed by field-name symbols:
 *       { root: Bytes(32), total_amount: i128, posted_at: u64,
 *         claims_started: bool, replaced: bool }
 *     and None is ScVal void. Adjust `parseCycleInfo` here if the contract's
 *     shape ever differs — this is the one place to look.
 *
 *   post_cycle_root(cycle_id: u64, root: Bytes(32), total_amount: i128)
 *
 * `simulateCycleRoot` is the dry-run counterpart of `relayCycleRoot`: it runs
 * the same checks and builds the same `post_cycle_root` transaction, but only
 * simulates it (reporting success and the resource fee) and never submits.
 *
 * The contract CANNOT enumerate posted cycles (there is no "latest cycle"
 * call), so the window for the next cycle is derived from this repo's own
 * committed audit trail (manifests/cycle-<id>.json) — see
 * `readLastManifestWindow` in manifest.ts. get_cycle_info(cycle_id) is used
 * only as a sanity check against that manifest. Failure modes are loud: a
 * failed submission, an unconfirmed transaction, an unparseable contract
 * reply, or a post-relay readback that disagrees with the submitted root all
 * throw RelayError — never "submitted" treated as "succeeded".
 */

export class RelayError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RelayError';
  }
}

/**
 * Default ceiling on the total stroops one relay may pay: 1 XLM. A fee spike
 * (a Soroban resource-fee estimate that suddenly balloons) must never be able
 * to drain the oracle account — anything above this is refused before a
 * signature is produced, unless the operator raises `max_fee` explicitly.
 */
export const DEFAULT_MAX_FEE = 10_000_000n;

export interface RelayContext {
  server: rpc.Server;
  vault: Contract;
  keypair: Keypair;
  rpcUrl: string;
}

/**
 * Resolves the Soroban RPC endpoint. An explicit `rpc_url` input always wins
 * over the per-network registry default.
 */
export function resolveRpcUrl(rpcUrlInput: string, network: SplitstreamNetwork): string {
  return rpcUrlInput !== '' ? rpcUrlInput : defaultRpcUrl(network);
}

/**
 * Best-effort extraction of the RPC endpoint for error messages. Prefers the
 * explicit `rpcUrl` option (threaded from RelayContext) and falls back to the
 * SDK server's public `serverURL`, so even direct callers that only pass a
 * server get the endpoint named on failures.
 */
function resolveServerRpcUrl(server: rpc.Server, rpcUrl?: string): string | undefined {
  if (rpcUrl !== undefined && rpcUrl !== '') return rpcUrl;
  const candidate = (server as unknown as { serverURL?: URL | string }).serverURL;
  if (candidate === undefined) return undefined;
  return typeof candidate === 'string' ? candidate : candidate.toString();
}

function rpcUrlSuffix(server: rpc.Server, rpcUrl?: string): string {
  const url = resolveServerRpcUrl(server, rpcUrl);
  return url === undefined ? '' : ` (RPC URL: ${url})`;
}

/**
 * Builds the relay context (RPC server, vault contract, oracle keypair) for a
 * non-dry-run cycle. Not called when `dryRun` is true.
 */
export function createRelayContext(opts: {
  rpcUrlInput: string;
  network: SplitstreamNetwork;
  vaultContract: string;
  oracleSecret: string;
}): RelayContext {
  const rpcUrl = resolveRpcUrl(opts.rpcUrlInput, opts.network);
  const server = new rpc.Server(rpcUrl);
  const vault = new Contract(opts.vaultContract);
  const keypair = Keypair.fromSecret(opts.oracleSecret);
  return { server, vault, keypair, rpcUrl };
}

/**
 * Returns the relay context only when relaying is enabled. A dry run returns
 * `undefined` before touching the Soroban server constructor or the oracle
 * keypair, so it stays side-effect free and makes no network calls.
 */
export function createRelayContextForRun(opts: {
  dryRun: boolean;
  rpcUrlInput: string;
  network: SplitstreamNetwork;
  vaultContract: string;
  oracleSecret: string | undefined;
}): RelayContext | undefined {
  if (opts.dryRun) return undefined;
  if (opts.oracleSecret === undefined || opts.oracleSecret === '') {
    throw new RelayError('ORACLE_SECRET_KEY is required when dry_run is false');
  }
  return createRelayContext({
    rpcUrlInput: opts.rpcUrlInput,
    network: opts.network,
    vaultContract: opts.vaultContract,
    oracleSecret: opts.oracleSecret,
  });
}

export interface CycleInfo {
  /** 32-byte Merkle root of the payout manifest (BytesN<32>). */
  root: Buffer;
  /** Total amount the manifest allocates for this cycle (i128, stroops). */
  totalAmount: bigint;
  /** Ledger timestamp (Unix seconds) the root was posted. */
  postedAt: number;
  /** True after the first successful claim — locks out replacement. */
  claimsStarted: boolean;
  /** True once the root was challenged and replaced (one replacement max). */
  replaced: boolean;
}

export function scvU64(value: number | bigint): xdr.ScVal {
  let asBigInt: bigint;
  if (typeof value === 'bigint') {
    asBigInt = value;
  } else if (Number.isSafeInteger(value) && value >= 0) {
    asBigInt = BigInt(value);
  } else {
    throw new RelayError(`invalid u64 value: ${value}`);
  }
  if (asBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RelayError(`invalid u64 value: ${value}`);
  }
  return xdr.ScVal.scvU64(asBigInt);
}

/**
 * Pins the ScVal bytes that will reach the contract against the Merkle root
 * buffer.
 *
 * The transaction is serialized, re-parsed from XDR (the exact bytes that get
 * signed and submitted), and walked to the `post_cycle_root` invocation; its
 * `root` argument must be ScVal Bytes whose value is byte-for-byte the buffer
 * this run computed. Anything else — an SDK encoding change, an argument
 * reorder, a wrong buffer handed to `vault.call` — throws {@link RelayError}
 * before a signature is ever produced. This is the assertion that "we relayed
 * the root we computed" holds at the byte level, not just by construction.
 */
export function assertRootArgPinned(tx: Transaction, root: Buffer): void {
  if (root.length !== 32) {
    throw new RelayError(`merkle root must be exactly 32 bytes, got ${root.length}`);
  }
  const envelope = xdr.TransactionEnvelope.fromXdr(tx.toEnvelope().toXdr());
  if (envelope.type !== 'envelopeTypeTx') {
    throw new RelayError(`expected a v1 transaction envelope, got '${envelope.type}'`);
  }
  const operations = envelope.value.tx.operations;
  if (operations.length !== 1) {
    throw new RelayError(`expected exactly one operation, got ${operations.length}`);
  }
  const body = operations[0]!.body;
  if (body.type !== 'invokeHostFunction') {
    throw new RelayError(`expected an invokeHostFunction operation, got '${body.type}'`);
  }
  const hostFunction = body.invokeHostFunctionOp.hostFunction;
  if (hostFunction.type !== 'hostFunctionTypeInvokeContract') {
    throw new RelayError(`expected a contract invocation, got '${hostFunction.type}'`);
  }
  const args = hostFunction.invokeContract.args;
  const rootArg = args[1];
  if (rootArg === undefined) {
    throw new RelayError(
      `post_cycle_root invocation carries ${args.length} argument(s); the root argument is missing`,
    );
  }
  if (rootArg.type !== 'scvBytes') {
    throw new RelayError(`post_cycle_root root argument must be ScVal Bytes, got '${rootArg.type}'`);
  }
  const pinned = Buffer.from(rootArg.bytes.value);
  if (pinned.length !== 32 || !pinned.equals(root)) {
    throw new RelayError(
      `post_cycle_root root argument (${pinned.length} bytes, ${pinned.toString('hex')}) does not ` +
        `match the Merkle root buffer (${root.length} bytes, ${root.toString('hex')}); refusing to sign`,
    );
  }
}

/**
 * Parses `get_cycle_info`'s return value. Returns `null` when the contract
 * has no record for the queried cycle (ScVal void / missing result). Throws on
 * anything else — an unparseable contract reply must never be guessed at.
 *
 * CycleInfo is a `#[contracttype]` struct, which soroban-sdk serializes as an
 * ScVal map keyed by field-name symbols (root, total_amount, posted_at,
 * claims_started, replaced); `Option<CycleInfo>` is Void for None and the map
 * itself for Some. Lookup is by key, so map entry order does not matter.
 */
export function parseCycleInfo(retval: xdr.ScVal | undefined | null): CycleInfo | null {
  if (retval === undefined || retval === null || retval.type === 'scvVoid') return null;
  if (retval.type !== 'scvMap') {
    throw new RelayError(
      `unexpected get_cycle_info return type: '${retval.type}' (expected scvMap or scvVoid)`,
    );
  }
  const entries = retval.map;
  if (entries === null || entries === undefined || entries.length === 0) {
    throw new RelayError('get_cycle_info returned an empty map');
  }

  const byKey = new Map<string, xdr.ScVal>();
  for (const entry of entries) {
    if (entry.key.type !== 'scvSymbol') {
      throw new RelayError(
        `get_cycle_info returned a map entry with a non-symbol key ('${entry.key.type}')`,
      );
    }
    byKey.set(entry.key.sym.toString(), entry.val);
  }

  const root = byKey.get('root');
  const totalAmount = byKey.get('total_amount');
  const postedAt = byKey.get('posted_at');
  const claimsStarted = byKey.get('claims_started');
  const replaced = byKey.get('replaced');
  if (
    root === undefined ||
    totalAmount === undefined ||
    postedAt === undefined ||
    claimsStarted === undefined ||
    replaced === undefined
  ) {
    throw new RelayError(
      `get_cycle_info returned a map missing required fields (found: ${[...byKey.keys()].join(', ') || 'none'})`,
    );
  }

  if (root.type !== 'scvBytes' || root.bytes.value.length !== 32) {
    throw new RelayError(
      `get_cycle_info root must be a 32-byte Bytes value, got '${root.type}'` +
        (root.type === 'scvBytes' ? ` (${root.bytes.value.length} bytes)` : ''),
    );
  }
  if (totalAmount.type !== 'scvI128') {
    throw new RelayError(`get_cycle_info total_amount must be an i128, got '${totalAmount.type}'`);
  }
  if (postedAt.type !== 'scvU64') {
    throw new RelayError(`get_cycle_info posted_at must be a u64, got '${postedAt.type}'`);
  }
  const postedAtValue = postedAt.u64;
  if (postedAtValue > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RelayError(
      `get_cycle_info posted_at is too large for a safe JS integer: ${postedAtValue}`,
    );
  }
  if (claimsStarted.type !== 'scvBool' || replaced.type !== 'scvBool') {
    throw new RelayError(
      `get_cycle_info claims_started/replaced must be booleans, got '${claimsStarted.type}'/'${replaced.type}'`,
    );
  }

  return {
    root: Buffer.from(root.bytes.value),
    totalAmount: scValToBigInt(totalAmount),
    postedAt: Number(postedAtValue),
    claimsStarted: claimsStarted.b,
    replaced: replaced.b,
  };
}

/**
 * Reads one cycle's info from splitstream-core by id (the contract cannot
 * enumerate cycles — the caller supplies the id). Returns `null` when the
 * contract has no record for that cycle. Throws on RPC/auth errors — we never
 * guess when the chain is unreachable.
 */
export async function queryCycleInfo(
  server: rpc.Server,
  vault: Contract,
  sourcePubkey: string,
  networkPassphrase: string,
  cycleId: number,
  rpcUrl?: string,
): Promise<CycleInfo | null> {
  const suffix = rpcUrlSuffix(server, rpcUrl);
  const account = await loadRelayAccount(server, sourcePubkey, networkPassphrase, rpcUrl);

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(vault.call('get_cycle_info', scvU64(cycleId)))
    .setTimeout(TimeoutInfinite)
    .build();

  let simulation;
  try {
    simulation = await server.simulateTransaction(tx);
  } catch (err) {
    throw new RelayError(
      `get_cycle_info simulation failed: ${describeRelayError(err)}${suffix}`,
      { cause: err },
    );
  }

  if ('error' in simulation) {
    throw new RelayError(`get_cycle_info simulation failed: ${simulation.error}${suffix}`);
  }
  // A successful invocation always carries a return value — Option::None is
  // an explicit ScVal void. A missing one is not "no cycle": it is a reply we
  // cannot interpret, so fail loudly instead of guessing.
  const retval = simulation.result?.retval;
  if (retval === undefined) {
    throw new RelayError(
      `get_cycle_info(${cycleId}) simulation returned no value; refusing to guess the cycle state`,
    );
  }
  return parseCycleInfo(retval);
}

/**
 * Reads a cycle back from chain after a relay and asserts the stored root and
 * total match what was submitted.
 *
 * A confirmed transaction only proves the call executed — not that it hit the
 * vault we expected, or that the contract stored the values we computed. This
 * closes that gap: `post_cycle_root` is only reported as relayed once
 * `get_cycle_info(cycleId)` returns the submitted root and total amount.
 * Throws {@link RelayError} on a missing cycle or any mismatch.
 */
export async function verifyPostedCycle(opts: {
  server: rpc.Server;
  vault: Contract;
  sourcePubkey: string;
  networkPassphrase: string;
  cycleId: number;
  root: Buffer;
  totalAmount: bigint;
  rpcUrl?: string;
}): Promise<CycleInfo> {
  const info = await queryCycleInfo(
    opts.server,
    opts.vault,
    opts.sourcePubkey,
    opts.networkPassphrase,
    opts.cycleId,
    opts.rpcUrl,
  );
  if (info === null) {
    throw new RelayError(
      `post_cycle_root(${opts.cycleId}) confirmed but get_cycle_info(${opts.cycleId}) returned no cycle; ` +
        `the transaction may have hit a different contract than the registry's vaultContract`,
    );
  }
  if (!info.root.equals(opts.root)) {
    throw new RelayError(
      `on-chain root mismatch for cycle ${opts.cycleId}: submitted ${opts.root.toString('hex')}, ` +
        `stored ${Buffer.from(info.root).toString('hex')}`,
    );
  }
  if (info.totalAmount !== opts.totalAmount) {
    throw new RelayError(
      `on-chain total mismatch for cycle ${opts.cycleId}: submitted ${opts.totalAmount}, ` +
        `stored ${info.totalAmount}`,
    );
  }
  return info;
}

/**
 * Parses the RPC's ledger close time into unix seconds.
 *
 * `getLedgers` returns `ledgerCloseTime` as a *string of unix seconds*
 * (`"1795767464"`). `new Date("1795767464")` is an Invalid Date, so the value
 * must be coerced and multiplied by 1000 rather than handed to `Date` — a
 * numeric ledger-close time is accepted too, so an SDK that switches the field
 * to a number does not break this.
 */
function ledgerCloseTimeSeconds(raw: string | number): number {
  const value =
    typeof raw === 'number'
      ? raw
      : /^\d+$/.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RelayError(`Soroban RPC returned an unusable ledger close time: '${String(raw)}'`);
  }
  return value;
}

/** Close time (ISO 8601) of a specific ledger, via RPC getLedgers. */
export async function ledgerCloseTime(
  server: rpc.Server,
  ledgerSeq: number,
  rpcUrl?: string,
): Promise<string> {
  const suffix = rpcUrlSuffix(server, rpcUrl);
  let response;
  try {
    response = await server.getLedgers({ startLedger: ledgerSeq, pagination: { limit: 1 } });
  } catch (err) {
    throw new RelayError(
      `cannot read ledger ${ledgerSeq} close time from Soroban RPC: ${describeRelayError(err)}${suffix}`,
      { cause: err },
    );
  }
  const ledger = response.ledgers[0];
  if (ledger === undefined || ledger.sequence !== ledgerSeq) {
    throw new RelayError(
      `Soroban RPC returned no ledger ${ledgerSeq} (oldest available: ${response.oldestLedger})${suffix}`,
    );
  }
  return new Date(ledgerCloseTimeSeconds(ledger.ledgerCloseTime) * 1000).toISOString();
}

export interface RelayResult {
  hash: string;
  status: string;
  ledger: number;
}

/**
 * Formats the Soroban simulation CPU and read/write footprint from a prepared
 * transaction, or returns `null` when the envelope carries no Soroban data.
 */
export function formatSimulationFootprint(tx: Transaction): string | null {
  const envelope = tx.toEnvelope();
  if (envelope.type !== 'envelopeTypeTx') return null;
  const ext = envelope.v1.tx.ext;
  if (ext.type !== 'sorobanData') return null;
  const { footprint, instructions, diskReadBytes, writeBytes } = ext.sorobanData.resources;
  return (
    `cpu=${instructions} instructions, ` +
    `read_only=${footprint.readOnly.length} key(s), ` +
    `read_write=${footprint.readWrite.length} key(s), ` +
    `read_bytes=${diskReadBytes}, write_bytes=${writeBytes}`
  );
}

function assertTransactionSource(tx: Transaction, expectedSource: string): void {
  if (tx.source !== expectedSource) {
    throw new RelayError(
      `transaction source mismatch: built transaction source is ${tx.source}, ` +
        `expected oracle account ${expectedSource}; refusing to sign`,
    );
  }
}

/**
 * Builds, signs, submits and confirms `post_cycle_root(cycle_id, root, total_amount)`.
 *
 * The oracle keypair comes from the `ORACLE_SECRET_KEY` secret (loaded by the
 * caller) and is only ever used in memory. Before any RPC call, the keypair's
 * public key is asserted to match the registry's `oracleAccount` — relaying
 * from the wrong identity means either the wrong secret was configured or the
 * registry is stale, and either way the on-chain post would be signed by an
 * unauthorized account. The relay target's contract id is also asserted to
 * equal the registry's `vaultContract` before anything is signed, so a typo or
 * stale vault id cannot reach the wrong contract. The root ScVal in the built
 * transaction is pinned
 * byte-for-byte against the Merkle root buffer ({@link assertRootArgPinned})
 * before signing, and the total fee the transaction will cost is capped at
 * `maxFee` (default {@link DEFAULT_MAX_FEE}) so a fee spike cannot drain the
 * oracle — or the fee-bump account — beyond what the operator allowed. An
 * optional `feeBumpKeypair` (FEE_BUMP_SECRET_KEY) wraps the transaction in a
 * fee bump when the relay account's own balance is a concern. Fails loudly
 * unless the transaction lands with status SUCCESS — polling, not
 * fire-and-forget.
 */
export async function relayCycleRoot(
  opts: RelayTxOptions & {
    feeBumpKeypair?: Keypair;
    /** Maximum total fee (stroops) the relay may pay; defaults to DEFAULT_MAX_FEE. */
    maxFee?: bigint;
    /** Optional override for post-relay readback verification (allows spying in tests). */
    verifyPostedCycle?: typeof verifyPostedCycle;
  },
): Promise<RelayResult> {
  const { server, vault, keypair, networkPassphrase, cycleId, root, totalAmount } = opts;
  const maxFee = opts.maxFee ?? DEFAULT_MAX_FEE;
  if (maxFee <= 0n) {
    throw new RelayError(`max_fee must be a positive number of stroops, got ${maxFee}`);
  }

  const suffix = rpcUrlSuffix(server, opts.rpcUrl);
  const tx = await buildPostCycleRootTx(opts);
  const actualOracle = keypair.publicKey();
  assertTransactionSource(tx, actualOracle);

  let prepared;
  try {
    prepared = await server.prepareTransaction(tx);
  } catch (err) {
    throw new RelayError(
      `prepareTransaction for post_cycle_root failed: ${describeRelayError(err)}${suffix}`,
      { cause: err },
    );
  }
  const footprintSummary = formatSimulationFootprint(prepared);
  if (footprintSummary !== null) {
    core.info(`post_cycle_root simulation footprint: ${footprintSummary}`);
  }

  // Fee cap — checked before anything is signed. prepareTransaction folds the
  // simulated resource fee into the transaction's total fee, so a fee spike
  // shows up here; without the cap it would be paid silently by the oracle.
  const preparedFee = BigInt(prepared.fee);
  if (preparedFee > maxFee) {
    throw new RelayError(
      `post_cycle_root would cost ${preparedFee} stroops, above the configured maximum of ` +
        `${maxFee} stroops; refusing to relay (raise the max_fee input to allow a higher fee)`,
    );
  }

  assertTransactionSource(prepared, actualOracle);

  // Pin the ScVal bytes against the root buffer on the exact envelope that is
  // about to be signed — not on the arguments we believe we passed.
  assertRootArgPinned(prepared, root);

  prepared.sign(keypair);

  const feeBump = opts.feeBumpKeypair;
  let toSubmit: Transaction | FeeBumpTransaction = prepared;
  if (feeBump !== undefined) {
    // Wrap with the SDK's fee-bump builder so the outer envelope carries a
    // proper fee-bump envelope (fee source + outer fee), charged to the
    // fee-bump account rather than the oracle.
    toSubmit = TransactionBuilder.buildFeeBumpTransaction(
      feeBump,
      String(BASE_FEE),
      prepared,
      networkPassphrase,
    );
    const bumpFee = BigInt(toSubmit.fee);
    if (bumpFee > maxFee) {
      throw new RelayError(
        `fee-bump transaction would cost ${bumpFee} stroops, above the configured maximum of ` +
          `${maxFee} stroops; refusing to relay (raise the max_fee input to allow a higher fee)`,
      );
    }
    toSubmit.sign(feeBump);
  }

  let sent;
  try {
    sent = await server.sendTransaction(toSubmit);
  } catch (err) {
    throw new RelayError(
      `sendTransaction for post_cycle_root failed: ${describeRelayError(err)}${suffix}`,
      { cause: err },
    );
  }
  if (sent.status === 'ERROR') {
    throw new RelayError(
      `Soroban RPC rejected post_cycle_root (hash=${sent.hash}, status=${sent.status}); inspect the RPC response for details${suffix}`,
    );
  }
  core.info(`post_cycle_root submitted (hash=${sent.hash}, status=${sent.status}); awaiting confirmation...`);

  let confirmed;
  try {
    confirmed = await server.pollTransaction(sent.hash, { attempts: 90 });
  } catch (err) {
    throw new RelayError(
      `post_cycle_root transaction ${sent.hash} was not confirmed in time: ${describeRelayError(err)}${suffix}`,
      { cause: err },
    );
  }
  if (confirmed.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    const ledger =
      confirmed.status === rpc.Api.GetTransactionStatus.FAILED ? ` (ledger=${confirmed.ledger})` : '';
    throw new RelayError(
      `post_cycle_root transaction ${sent.hash} did not land: status=${confirmed.status}${ledger}; inspect the transaction on an explorer${suffix}`,
    );
  }

  // A SUCCESS status only proves the call executed. Read the cycle back and
  // compare the stored root/amount before reporting the relay as complete —
  // this is what makes "relayed" mean "the chain agrees with the manifest".
  const verify = opts.verifyPostedCycle ?? verifyPostedCycle;
  const onChain = await verify({
    server,
    vault,
    sourcePubkey: keypair.publicKey(),
    networkPassphrase,
    cycleId,
    root,
    totalAmount,
    ...(opts.rpcUrl === undefined ? {} : { rpcUrl: opts.rpcUrl }),
  });
  core.info(
    `verified on-chain: cycle ${cycleId} root and total_amount match the manifest ` +
      `(posted_at=${onChain.postedAt}, claims_started=${onChain.claimsStarted})`,
  );

  return { hash: sent.hash, status: confirmed.status, ledger: confirmed.ledger };
}

export interface RelaySimulation {
  /** Minimum Soroban resource fee (stroops, as a string) the simulation reports. */
  minResourceFee: string;
  /**
   * Total fee the submitted transaction would carry: the inclusion fee
   * (BASE_FEE) plus `minResourceFee`, in stroops, as a string.
   */
  estimatedFee: string;
  /** Latest ledger the RPC had seen when it ran the simulation. */
  latestLedger: number;
}

/**
 * Dry-run counterpart of {@link relayCycleRoot}: runs the same oracle
 * self-verification, loads the same relay account and builds the same
 * `post_cycle_root(cycle_id, root, total_amount)` transaction — then only
 * simulates it. Nothing is signed or submitted, so no root is posted on-chain.
 *
 * Returns the simulated resource fee so operators can see what a real relay
 * would cost. Throws {@link RelayError} if the simulation fails (e.g. the
 * contract would reject the call — a re-post, a non-increasing cycle id, a
 * wrong oracle) or needs archived state restored first: a simulation that
 * would not submit cleanly is never reported as a success.
 */
export async function simulateCycleRoot(opts: RelayTxOptions): Promise<RelaySimulation> {
  const suffix = rpcUrlSuffix(opts.server, opts.rpcUrl);
  const tx = await buildPostCycleRootTx(opts);

  let simulation;
  try {
    simulation = await opts.server.simulateTransaction(tx);
  } catch (err) {
    throw new RelayError(
      `post_cycle_root simulation failed: ${describeRelayError(err)}${suffix}`,
      { cause: err },
    );
  }
  if (rpc.Api.isSimulationError(simulation)) {
    throw new RelayError(
      `post_cycle_root simulation failed: ${simulation.error}; a real relay would be rejected${suffix}`,
    );
  }
  if (rpc.Api.isSimulationRestore(simulation)) {
    throw new RelayError(
      `post_cycle_root simulation needs archived ledger entries restored first ` +
        `(restore resource fee ${simulation.restorePreamble.minResourceFee} stroops); ` +
        `restore the vault's state before relaying${suffix}`,
    );
  }

  const minResourceFee = simulation.minResourceFee;
  if (!/^\d+$/.test(minResourceFee)) {
    throw new RelayError(`post_cycle_root simulation returned an unusable resource fee: '${minResourceFee}'`);
  }
  return {
    minResourceFee,
    estimatedFee: (BigInt(BASE_FEE) + BigInt(minResourceFee)).toString(),
    latestLedger: simulation.latestLedger,
  };
}

type RelayTxOptions = {
  server: rpc.Server;
  vault: Contract;
  keypair: Keypair;
  /** The registry's `oracleAccount` — the keypair must resolve to this exact G... key. */
  expectedOracleAccount: string;
  /** The registry's `vaultContract` — must equal `vault.contractId()` before anything is signed. */
  expectedVaultContract: string;
  networkPassphrase: string;
  cycleId: number;
  root: Buffer;
  totalAmount: bigint;
  /** Selected Soroban RPC URL, included in connection errors for operators. */
  rpcUrl?: string;
};

/**
 * Validates the inputs, verifies the oracle identity (before any RPC call),
 * loads the relay account and builds the unsigned `post_cycle_root`
 * transaction. Shared by the real relay and the dry-run simulation so both
 * exercise exactly the same transaction.
 */
async function buildPostCycleRootTx(opts: RelayTxOptions) {
  const {
    server,
    vault,
    keypair,
    expectedOracleAccount,
    expectedVaultContract,
    networkPassphrase,
    cycleId,
    root,
    totalAmount,
  } = opts;
  if (root.length !== 32) {
    throw new RelayError(`merkle root must be exactly 32 bytes, got ${root.length}`);
  }

  // Vault preflight — before any RPC call or signature. A typo'd or stale
  // vaultContract in the registry (or the wrong Contract target being relayed
  // to) must fail here, not after a confirmed transaction hits the wrong
  // contract. Every relay path goes through this function.
  const actualVaultContract = vault.contractId();
  if (actualVaultContract !== expectedVaultContract) {
    throw new RelayError(
      `vault contract id mismatch: relay target is ${actualVaultContract}, ` +
        `but the registry's vaultContract is ${expectedVaultContract}; refusing to sign or relay`,
    );
  }

  // Oracle self-verification — before any RPC call. A mismatch means the
  // configured ORACLE_SECRET_KEY does not belong to the registered oracle
  // account; relaying anyway would post a root the contract's oracle-gate
  // would reject (or, worse, sign with an unintended identity). Fail loudly.
  const actualOracle = keypair.publicKey();
  if (actualOracle !== expectedOracleAccount) {
    throw new RelayError(
      `oracle identity mismatch: ORACLE_SECRET_KEY resolves to ${actualOracle}, ` +
        `but the registry's oracleAccount is ${expectedOracleAccount}; refusing to relay`,
    );
  }

  const account = await loadRelayAccount(server, actualOracle, networkPassphrase, opts.rpcUrl);

  return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(
      vault.call(
        'post_cycle_root',
        scvU64(cycleId),
        // Explicit Bytes(32) — the same value assertRootArgPinned() re-reads
        // from the envelope before relayCycleRoot() signs it.
        xdr.ScVal.scvBytes(root),
        scvI128(totalAmount),
      ),
    )
    .setTimeout(TimeoutInfinite)
    .build();
}

/**
 * Loads the relay account's sequence number. An account that does not exist
 * on the ledger is the classic "oracle account was never funded" setup
 * mistake: the SDK reports it as an opaque `Account not found: G...`, so it is
 * translated into a message that says what to do about it.
 */
async function loadRelayAccount(
  server: rpc.Server,
  pubkey: string,
  networkPassphrase: string,
  rpcUrl?: string,
) {
  const suffix = rpcUrlSuffix(server, rpcUrl);
  try {
    return await server.getAccount(pubkey);
  } catch (err) {
    if (isAccountNotFound(err)) {
      const network = describeNetwork(networkPassphrase);
      const friendbot =
        networkPassphrase === Networks.TESTNET
          ? ` (testnet: https://friendbot.stellar.org/?addr=${pubkey})`
          : '';
      throw new RelayError(
        `relay account ${pubkey} does not exist on ${network}: fund it with XLM${friendbot} ` +
          `so it can pay transaction fees, then re-run${suffix}`,
        { cause: err },
      );
    }
    throw new RelayError(
      `cannot load relay account ${pubkey} from Soroban RPC: ${describeRelayError(err)}${suffix}`,
      { cause: err },
    );
  }
}

function isAccountNotFound(err: unknown): boolean {
  return /account not found/i.test(describeRelayError(err));
}

function describeNetwork(networkPassphrase: string): string {
  if (networkPassphrase === Networks.TESTNET) return 'testnet';
  if (networkPassphrase === Networks.PUBLIC) return 'mainnet';
  return `the network '${networkPassphrase}'`;
}

function describeRelayError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}