# Backfilling the cycle 0 manifest

Cycle 0 seeds the manifest audit trail. `readLastManifestWindow()`
(`src/manifest.ts`) returns `null` when no `manifests/cycle-<id>.json` file
exists, so a real run requires explicit `cycle_id` and `since` inputs. Once
`manifests/cycle-0.json` is committed, every later run infers cycle 1 and its
window start from that manifest's `generatedAt`.

The scheduled workflow cannot run cycle 0 because it cannot supply `since`.
Run cycle 0 manually with `workflow_dispatch`, then backfill the manifest from
the run artifact if the live run relayed the root but did not commit the file.

## Before you start

- Run from the canonical repository, not a fork. The workflow refuses forks.
- Finish the [pre-cycle setup](./for-maintainers.md#before-the-first-cycle):
  a valid `.github/splitstream.yml`, `ORACLE_SECRET_KEY` matching the
  registry's `oracleAccount`, and `GITHUB_TOKEN` permissions.
- Choose a positive `cycle_pool_amount` in stroops (decimal string), for
  example `5000000000`.
- Choose `since` as an ISO 8601 timestamp for the earliest merged PR to count,
  for example `2026-01-01T00:00:00Z`. The window is half-open `[since, now)`, so
  a PR merged exactly at `since` is included. With no previous manifest, any
  valid `since` is allowed.

## 1. Dry run first

Open **Actions → Cycle Close → Run workflow**, select the `main` branch, and
fill the inputs:

| Input | Value |
|---|---|
| `cycle_pool_amount` | Your pool in stroops, for example `5000000000` |
| `cycle_id` | `0` |
| `since` | Your chosen ISO 8601 start boundary |
| `dry_run` | `true` |
| `commit_manifest` | Ignored for dry runs; leave `true` |
| `malware_scan` | `true` unless a reviewed false positive requires `false` |

The dry run writes `manifests/cycle-0.dry-run.json` in the checkout, uploads it
as the `cycle-0-manifest` artifact, and skips every RPC call and the manifest
commit. It never advances the audit trail.

Check the job summary and the downloaded artifact:

- `registry OK: ...` shows the expected contributors, repos, and network.
- `issues counted: ...` shows the payout denominator. Add missing contributors
  to the registry before the live run; unregistered authors are paid nothing.
- Warnings for PRs updated after merge: check whether closing keywords were
  added after merge.
- `pool=... totalIssuesClosed=... dustRemainder=... merkleRoot=...` matches
  what you expect.
- Validate the downloaded dry-run file:

  ```bash
  npm run verify:manifest -- path/to/cycle-0.dry-run.json
  ```

## 2. Run cycle 0 live

Dispatch **Cycle Close** again from `main` with the same
`cycle_pool_amount`, `cycle_id: 0`, and `since`, but set:

| Input | Value |
|---|---|
| `dry_run` | `false` |
| `commit_manifest` | `true` |

The action writes `manifests/cycle-0.json` atomically **before** relaying
`post_cycle_root(0, root, totalAmount)`. After the relay confirms and the
on-chain readback matches, the workflow uploads the `cycle-0-manifest` artifact
and commits the manifest with a message like
`chore(manifest): record cycle 0 distribution manifest`.

If `main` is protected and rejects the workflow push, the manifest commit does
not land. Use the artifact backfill steps below to land the file through a pull
request.

## 3. Verify the seeded audit trail

From a checkout of `main`:

```bash
npm run verify:manifest -- 0
```

Confirm that the command prints `OK` for `manifests/cycle-0.json`, that the
manifest's `merkleRoot` and summed entry amounts match the on-chain
`get_cycle_info(0)` root and `total_amount`, and that the workflow log contains
`sanity check OK: get_cycle_info(0) ...`. The next run must log
`last committed cycle manifest: #0 ... new cycle #1 window starts ...`.

Then set the `CYCLE_POOL_AMOUNT` repository variable for future scheduled
runs. Cycle 1 and later no longer need `CYCLE_ID` or `since`; the committed
manifest trail supplies both.

## Backfill after a live cycle 0 run

Use this when cycle 0 posted its root on-chain but `manifests/cycle-0.json` is
not in `main` (for example, the workflow ran with `commit_manifest: false`, the
push was rejected by branch protection, or the commit step failed).

1. **Never post cycle 0 again.** `post_cycle_root` is single-use for a cycle id;
   a second live run fails with `CycleAlreadyPosted`. Preserve the original
   workflow run URL, transaction hash, and job summary.
2. **Download the `cycle-0-manifest` artifact** from that successful cycle 0
   run (retained for 90 days). Extract it and place its generated
   `cycle-0.json` at `manifests/cycle-0.json`. Use the artifact byte-for-byte —
   do not hand-edit amounts, proofs, timestamps, or the root.
3. **Validate the restored file** before committing:

   ```bash
   npm run verify:manifest -- manifests/cycle-0.json
   ```

   Also compare `merkleRoot` with `get_cycle_info(0)` on the configured network.
   If the root or total does not match, stop and follow the
   [manifest audit trail and rollback policy](./manifest-audit-and-rollback.md).
4. **Commit and land it without rewriting history.** Create a branch, add only
   `manifests/cycle-0.json`, and open a pull request (or push directly only if
   branch protection allows it):

   ```bash
   git checkout -b chore/backfill-cycle-0-manifest
   git add manifests/cycle-0.json
   git commit -m "chore(manifest): backfill cycle 0 distribution manifest"
   git push
   ```

   Do not amend or force-push an existing manifest, and do not rename a bad
   file to reuse an earlier cycle. Keep the original cycle file intact.
5. **Confirm the cursor advanced.** After the backfill merges, the next
   scheduled or manual run reads cycle 0 from `manifests/` and starts cycle 1 at
   the backfilled manifest's `generatedAt`.

If the artifact has expired, do not invent manifest values. Recover the
recorded `generatedAt`, entries, amounts, and `merkleRoot` from the original
workflow run summary and logs, verify the reconstructed file with
`npm run verify:manifest -- manifests/cycle-0.json`, and confirm the root
matches `get_cycle_info(0)` before committing. If it cannot be reconstructed
exactly, pause scheduled runs and follow the
[manifest audit trail and rollback policy](./manifest-audit-and-rollback.md).
