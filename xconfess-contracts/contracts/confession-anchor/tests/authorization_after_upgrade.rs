//! Soroban authorization behaviour across a contract upgrade (issue #2569).
//!
//! Models an in-place WASM upgrade at a single contract address: `pre` writes
//! state under the old storage layout, then `migrate()` applies the additive
//! v1 -> v2 schema change, and `post` reads the same address under the new
//! layout. The assertion is that *authorization is invariant*: owner-only
//! operations reject non-owners both before and after the upgrade, while
//! valid owner operations and pre-existing state keep working.

#![cfg(test)]

extern crate std;

use confession_anchor::{
    ConfessionAnchor, ConfessionAnchorClient, Error, ANCHOR_SCHEMA_VERSION_CURRENT,
    ANCHOR_SCHEMA_VERSION_INITIAL, CONTRACT_SEMVER_MAJOR, CONTRACT_SEMVER_MINOR,
};
use soroban_sdk::{
    symbol_short, testutils::Address as _, Address, BytesN, Env, String as SorobanString,
};

fn hash(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}

/// Two clients at the same id simulate code replacement with storage preserved.
fn setup() -> (
    Env,
    ConfessionAnchorClient<'static>,
    ConfessionAnchorClient<'static>,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();
    let id = env.register(ConfessionAnchor, ());
    let pre = ConfessionAnchorClient::new(&env, &id);
    let post = ConfessionAnchorClient::new(&env, &id);
    let owner = Address::generate(&env);
    let outsider = Address::generate(&env);
    pre.initialize(&owner);
    (env, pre, post, owner, outsider)
}

#[test]
fn owner_only_invocations_reject_non_owner_before_and_after_upgrade() {
    let (env, pre, post, owner, outsider) = setup();
    let reason = SorobanString::from_str(&env, "auth-upgrade");

    assert_eq!(pre.schema_version(), ANCHOR_SCHEMA_VERSION_INITIAL);
    assert_eq!(pre.try_pause(&outsider, &reason), Err(Ok(Error::NotAuthorized)));
    assert_eq!(pre.try_grant_admin(&outsider, &owner), Err(Ok(Error::NotOwner)));
    assert_eq!(pre.try_migrate(&outsider), Err(Ok(Error::NotOwner)));

    // Upgrade at the same address (additive storage migration).
    pre.migrate(&owner);
    assert_eq!(post.schema_version(), ANCHOR_SCHEMA_VERSION_CURRENT);

    // Authorization requirements are unchanged by the upgrade.
    assert_eq!(post.try_pause(&outsider, &reason), Err(Ok(Error::NotAuthorized)));
    assert_eq!(post.try_grant_admin(&outsider, &owner), Err(Ok(Error::NotOwner)));
    assert_eq!(post.try_migrate(&outsider), Err(Ok(Error::NotOwner)));
    assert_eq!(post.get_owner(), owner);
}

#[test]
fn valid_owner_invocations_preserve_behaviour_across_storage_layouts() {
    let (env, pre, post, owner, _outsider) = setup();
    let admin = Address::generate(&env);

    // Old layout: anchor + admin grant behave as documented.
    let old_hash = hash(&env, 0xA1);
    pre.anchor_confession(&old_hash, &1_000);
    pre.grant_admin(&owner, &admin);
    assert_eq!(pre.verify_confession(&old_hash), Some(1_000));
    assert!(pre.is_admin(&admin));

    pre.migrate(&owner);

    // New layout still decodes old keys and preserves authorization state.
    assert_eq!(post.verify_confession(&old_hash), Some(1_000));
    assert_eq!(post.get_confession_count(), 1);
    assert!(post.is_admin(&admin));
    assert_eq!(post.get_owner(), owner);

    // New writes under the new layout succeed and remain readable.
    let new_hash = hash(&env, 0xA2);
    assert_eq!(
        post.anchor_confession(&new_hash, &2_000),
        symbol_short!("anchored")
    );
    assert_eq!(post.verify_confession(&new_hash), Some(2_000));
    assert_eq!(post.get_confession_count(), 2);
}

#[test]
fn pause_authorization_and_effect_survive_upgrade() {
    let (env, pre, post, owner, outsider) = setup();
    let reason = SorobanString::from_str(&env, "maintenance");

    pre.migrate(&owner);

    // A non-owner cannot pause even on the new layout.
    assert_eq!(post.try_pause(&outsider, &reason), Err(Ok(Error::NotAuthorized)));

    post.pause(&owner, &reason);
    assert!(post.is_paused());
    assert!(post.try_anchor_confession(&hash(&env, 0xB1), &3_000).is_err());

    post.unpause(&owner, &reason);
    assert!(!post.is_paused());
    assert_eq!(
        post.anchor_confession(&hash(&env, 0xB2), &4_000),
        symbol_short!("anchored")
    );
}

#[test]
fn upgrade_compatibility_gate_is_unchanged_by_migration() {
    let (_env, pre, post, owner, _outsider) = setup();
    pre.migrate(&owner);

    assert!(post.can_upgrade_from(
        &CONTRACT_SEMVER_MAJOR,
        &CONTRACT_SEMVER_MINOR,
        &0
    ));
    assert_eq!(
        post.assert_upgrade_from(&CONTRACT_SEMVER_MAJOR, &CONTRACT_SEMVER_MINOR, &0),
        ()
    );
    assert_eq!(
        post.try_assert_upgrade_from(&(CONTRACT_SEMVER_MAJOR + 1), &0, &0),
        Err(Ok(Error::IncompatibleUpgrade))
    );
}
