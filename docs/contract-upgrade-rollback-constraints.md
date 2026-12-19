# Contract Upgrade Rollback Constraints

Issue #2577. This page defines which xConfess Soroban upgrades are reversible,
what state compatibility is required, and the release checklist for a safe
upgrade. It complements the [release/upgrade runbook](./contract-release-and-upgrade-runbook.md)
(which covers the build/deploy flow) and the [transaction/migration rollback
guarantees](./transaction-and-migration-rollback.md) (which cover database
operations). The executable claims are in
`xconfess-contracts/contracts/confession-anchor/tests/upgrade_rollback_constraints.rs`
and `tests/authorization_after_upgrade.rs`.

## Upgrade modes

| Mode | What changes | Rollback mechanism |
| --- | --- | --- |
| New contract id | New WASM deployed to a new address; config points clients at it | Flip backend/frontend config back to the old id. The old contract and its keys are untouched. |
| In-place WASM upgrade at the same address | Code replaced; **storage is preserved** | Only safe under the additive rules below. There is no schema downgrade entry point. |

Contracts are not assumed to support arbitrary in-place upgrades. An upgrade
is reversible only when both the old and the new WASM can read the storage
present at the address after the upgrade.

## Reversibility classes

### Reversible (additive)

- Only **new** storage keys are introduced; existing keys keep the same name,
  type and encoding.
- New code ignores keys it does not understand; old code ignores keys added by
  the new version.
- Public read functions (`get_version`, `get_capabilities`, `get_owner`,
  `verify_confession`, `get_confession_count`) keep their signatures and
  meaning.
- Example: `ConfessionAnchor::migrate()` v1 → v2 adds
  `SchemaVersion` and `LastAnchorTimestamp` and leaves every v1 key
  byte-identical. Restoring the v1 WASM at the same address is safe: the old
  code simply never reads the new keys.
- Verified by `additive_migration_preserves_all_v1_keys_for_rollback`.

### Reversible with a behavioural caveat

- Storage remains decodable, but the new code enforces a rule the old code did
  not. Rolling back restores the old code but silently drops the guarantee.
- Example: schema v2 enforces non-decreasing anchor timestamps. Pre-migration
  out-of-order anchors remain stored and valid; after rollback the monotonic
  invariant is no longer enforced for new writes. Re-applying v2 code and
  `migrate()` restores the invariant — storage never needs repair.
- Verified by `v2_timestamp_policy_is_not_retroactive_and_marks_a_no_rollback_case`.

### Not reversible — explicit no-rollback cases

Any upgrade meeting one of these conditions must be shipped as a **new
contract id**, never as an in-place replacement:

1. **Storage layout rewrite** — a key is renamed, retyped, deleted, or its
   encoding changes so the old WASM cannot decode state left by the new WASM.
2. **Authorization change** — adding, removing or widening `require_auth` /
   owner / admin rules, or changing `get_upgrade_policy` / `UpgradeCompatibilityPolicy`.
   Callers prepared for one trust model cannot be safely moved to another.
   Verified by `migration_requires_owner_authorization_even_when_already_current`
   and by the `get_upgrade_policy()`/owner/admin invariants in
   `additive_migration_preserves_all_v1_keys_for_rollback`.
3. **Event schema break** — a registered topic's field order changes or a
   field is removed without a version bump. The backend registry (see
   [event parser compatibility](./contract-event-parser-compatibility.md))
   would mis-decode historical events.
4. **Value-destructive migration** — any transformation that cannot be
   reconstructed from the remaining keys (e.g. backfilling a value that
   overwrites an existing one). Recovery requires an external backup.
5. **Incompatible upgrade gate** — `can_upgrade_from` / `assert_upgrade_from`
   reject the source version. Verified by
   `incompatible_upgrade_is_rejected_and_cannot_be_rolled_back_by_force`.

There is intentionally **no `downgrade()` or `set_schema_version()`** entry
point. `migrate()` is idempotent and only moves `schema_version` forward; a
second or third call is a no-op. Verified by
`schema_version_never_moves_backwards_and_migration_is_idempotent`.

## Release checklist

### Before the upgrade — snapshot and validation

- [ ] Record `get_version`, `get_capabilities`, `get_upgrade_policy`,
      `schema_version`, `get_owner`, `get_admin_count`, `get_confession_count`
      and a sample of `verify_confession(hash)` results for every affected
      contract/network.
- [ ] Record the currently deployed WASM hash from `deployments/<network>.json`.
- [ ] Confirm `can_upgrade_from(<current version>)` returns `true` and call
      `assert_upgrade_from(<current version>)` on the pre-upgrade contract; the
      emitted `version_compatibility_checked` event must show `compatible = true`.
- [ ] Classify the change using the tables above. If it is a no-rollback case,
      stop and plan a new-contract-id migration instead.
- [ ] Back up off-chain consumers of event streams; confirm the backend event
      registry contains the version being emitted.
- [ ] Verify no raw confession text, token, key or provider payload appears in
      the upgrade logs or audit records.

### Upgrade

- [ ] Apply the upgrade through `./scripts/contracts-release.sh` only (see the
      runbook). Never hand-invoke `stellar contract deploy`/`upgrade`.
- [ ] For an additive migration, call `migrate()` once with the owner account;
      it is safe to retry because it is idempotent.

### After the upgrade — smoke checks

- [ ] Re-read every snapshot value and compare: version, capabilities, policy,
      owner/admin set, confession count and sampled hashes must match.
- [ ] Confirm `schema_version` advanced exactly once and `last_anchor_timestamp`
      (v2) starts at 0 unless post-upgrade anchors have occurred.
- [ ] Exercise one read-only call and one low-value write for each public
      capability; confirm unauthorized callers still fail with the same stable
      error codes (see `authorization_after_upgrade.rs`).
- [ ] Confirm at least one event per affected topic parses through the backend
      registry and that no event was quarantined unexpectedly.
- [ ] Re-run the release artifact hash comparison from the runbook.

### If smoke checks fail

- [ ] Additive/upgradeable: halt writes, restore the recorded WASM at the same
      address (storage remains decodable), then verify the snapshot again.
- [ ] No-rollback case: do **not** attempt an in-place rollback. Flip all
      clients back to the old contract id, leave the failed upgrade in place,
      and follow the runbook's pause/mitigate section.
- [ ] Record the decision and the evidence in the release PR; never rely on a
      schema downgrade path that does not exist.
