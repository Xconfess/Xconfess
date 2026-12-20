//! Contract upgrade rollback constraints (issue #2577).
//!
//! Executable form of docs/contract-upgrade-rollback-constraints.md.
//! Distinguishes:
//!   * reversible/additive upgrades — only new keys are added, old keys remain
//!     byte-identical and both old and new code can decode them;
//!   * irreversible behaviour changes — once schema v2 is active the
//!     monotonic timestamp rule cannot be undone by re-deploying v1 code;
//!   * explicit no-rollback cases — upgrade policy and authorization state
//!     must be unchanged; a change to either requires a new contract id.
//!
//! There is deliberately no `downgrade()`/`set_schema_version()` entry point:
//! schema version only moves forward and `migrate()` is idempotent.

#![cfg(test)]

extern crate std;

use confession_anchor::{
    ConfessionAnchor, ConfessionAnchorClient, Error, UpgradeCompatibilityPolicy,
    ANCHOR_SCHEMA_VERSION_CURRENT, ANCHOR_SCHEMA_VERSION_INITIAL, CONTRACT_SEMVER_MAJOR,
    CONTRACT_SEMVER_MINOR,
};
use soroban_sdk::{testutils::Address as _, Address, BytesN, Env, String as SorobanString};

fn hash(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}

fn setup() -> (
    Env,
    ConfessionAnchorClient<'static>,
    ConfessionAnchorClient<'static>,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(ConfessionAnchor, ());
    let pre = ConfessionAnchorClient::new(&env, &id);
    let post = ConfessionAnchorClient::new(&env, &id);
    let owner = Address::generate(&env);
    pre.initialize(&owner);
    (env, pre, post, owner)
}

/// `anchor_confession` returns a Symbol, so assert the stable numeric code.
fn assert_stable_error<T, C, I>(
    result: Result<Result<T, C>, Result<soroban_sdk::Error, I>>,
    code: u32,
) where
    T: std::fmt::Debug,
    C: std::fmt::Debug,
    I: std::fmt::Debug,
{
    match result {
        Err(Ok(e)) => assert_eq!(e.get_code(), code, "unexpected stable error code"),
        other => panic!("expected contract error {code}, got {other:?}"),
    }
}

#[test]
fn additive_migration_preserves_all_v1_keys_for_rollback() {
    let (env, pre, post, owner) = setup();
    let admin = Address::generate(&env);

    let first = hash(&env, 0x11);
    let second = hash(&env, 0x12);
    pre.anchor_confession(&first, &5_000);
    pre.anchor_confession(&second, &6_000);
    pre.grant_admin(&owner, &admin);

    let before_version = pre.get_version();
    let before_policy: UpgradeCompatibilityPolicy = pre.get_upgrade_policy();
    let before_count = pre.get_confession_count();
    let before_owner = pre.get_owner();

    pre.migrate(&owner);

    // v1 keys are byte-identical after the additive migration, so the old WASM
    // can be restored at this address without losing state.
    assert_eq!(post.get_version().major, before_version.major);
    assert_eq!(post.get_version().minor, before_version.minor);
    assert_eq!(post.get_version().patch, before_version.patch);
    assert_eq!(post.get_upgrade_policy(), before_policy);
    assert_eq!(post.get_confession_count(), before_count);
    assert_eq!(post.get_owner(), before_owner);
    assert!(post.is_admin(&admin));
    assert_eq!(post.verify_confession(&first), Some(5_000));
    assert_eq!(post.verify_confession(&second), Some(6_000));
    assert_eq!(post.schema_version(), ANCHOR_SCHEMA_VERSION_CURRENT);
}

#[test]
fn schema_version_never_moves_backwards_and_migration_is_idempotent() {
    let (_env, pre, post, owner) = setup();

    assert_eq!(pre.schema_version(), ANCHOR_SCHEMA_VERSION_INITIAL);
    assert_eq!(pre.migrate(&owner), ANCHOR_SCHEMA_VERSION_CURRENT);
    assert_eq!(post.schema_version(), ANCHOR_SCHEMA_VERSION_CURRENT);

    // A second/third migrate is a no-op: no downgrade path exists.
    assert_eq!(post.migrate(&owner), ANCHOR_SCHEMA_VERSION_CURRENT);
    assert_eq!(post.migrate(&owner), ANCHOR_SCHEMA_VERSION_CURRENT);
    assert_eq!(post.schema_version(), ANCHOR_SCHEMA_VERSION_CURRENT);
}

#[test]
fn incompatible_upgrade_is_rejected_and_cannot_be_rolled_back_by_force() {
    let (_env, pre, post, owner) = setup();
    pre.migrate(&owner);

    assert!(!post.can_upgrade_from(&(CONTRACT_SEMVER_MAJOR + 1), &0, &0));
    assert!(!post.can_upgrade_from(&(CONTRACT_SEMVER_MAJOR - 1), &0, &0));
    assert!(!post.can_upgrade_from(
        &CONTRACT_SEMVER_MAJOR,
        &(CONTRACT_SEMVER_MINOR + 1),
        &0
    ));
    assert_eq!(
        post.try_assert_upgrade_from(&(CONTRACT_SEMVER_MAJOR + 1), &0, &0),
        Err(Ok(Error::IncompatibleUpgrade))
    );
    assert_eq!(post.schema_version(), ANCHOR_SCHEMA_VERSION_CURRENT);
}

#[test]
fn v2_timestamp_policy_is_not_retroactive_and_marks_a_no_rollback_case() {
    let (env, pre, post, owner) = setup();

    // Under v1, out-of-order timestamps are accepted (no policy key).
    pre.anchor_confession(&hash(&env, 0x21), &50_000);
    pre.anchor_confession(&hash(&env, 0x22), &100);

    pre.migrate(&owner);

    // Pre-migration anchors are not backfilled; the policy starts from zero.
    assert_eq!(post.last_anchor_timestamp(), 0);

    // Once post-migration state exists, re-deploying v1 code would drop the
    // monotonic guarantee. This is an explicit no-rollback case.
    post.anchor_confession(&hash(&env, 0x23), &10_000);
    assert_eq!(post.last_anchor_timestamp(), 10_000);
    assert_stable_error(
        post.try_anchor_confession(&hash(&env, 0x24), &9_000),
        16,
    );
    assert_eq!(post.last_anchor_timestamp(), 10_000);
    assert_eq!(post.get_confession_count(), 3);
}

#[test]
fn migration_requires_owner_authorization_even_when_already_current() {
    let (env, pre, post, owner) = setup();
    let outsider = Address::generate(&env);
    let reason = SorobanString::from_str(&env, "snapshot-checked");

    pre.migrate(&owner);
    assert_eq!(post.try_migrate(&outsider), Err(Ok(Error::NotOwner)));

    // Owner-only controls remain gated after the upgrade (no auth downgrade).
    assert_eq!(post.try_pause(&outsider, &reason), Err(Ok(Error::NotAuthorized)));
}
