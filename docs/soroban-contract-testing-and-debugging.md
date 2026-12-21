# Soroban Contract Testing and Local Debugging

A step-by-step walkthrough for changing a contract in `xconfess-contracts`:
setting up the toolchain, writing deterministic tests, debugging a failure,
and pointing at testnet without leaking keys. Installing Rust and the Stellar
CLI for each OS is covered in [SOROBAN_SETUP.md](SOROBAN_SETUP.md). Backend
testnet configuration is covered in
[STELLAR_TESTNET_GUIDE.md](STELLAR_TESTNET_GUIDE.md). This guide does not
repeat either. Every command and path here is checked by
`npm run docs:guides:test`.

## 1. Toolchain

The pinned toolchain is in `xconfess-contracts/rust-toolchain.toml`
(Rust `1.86.0`, `rustfmt`, `clippy`, target `wasm32v1-none`). Running any
`cargo` command inside `xconfess-contracts` installs it automatically through
rustup. CI uses the same version (the `contracts` job in
`.github/workflows/ci.yml`).

Two WASM targets are in use:

- `wasm32v1-none`: release artifacts built by `scripts/contracts-release.sh`
- `wasm32-unknown-unknown`: the npm `build` / `build:release` scripts in
  `xconfess-contracts/package.json` and
  `xconfess-contracts/scripts/check-reproducibility.sh`

Install both once:

```bash
cd xconfess-contracts
rustup target add wasm32v1-none wasm32-unknown-unknown
rustc --version     # expect: rustc 1.86.0 (...)
stellar --version   # any recent Stellar CLI; only needed for deploy/invoke
```

The workspace members are listed in `xconfess-contracts/Cargo.toml`
(`confession-anchor`, `confession-registry`, `anonymous-tipping`,
`reputation-badges`), all on `soroban-sdk` 23.

## 2. Run the tests

From the repository root:

```bash
npm run contract:test          # cargo test --workspace
npm run contract:lint          # clippy, warnings are errors
npm run contract:fmt:check     # rustfmt --check
```

Expected: `test result: ok.` for each test binary and exit code 0. Clippy and
fmt print nothing when clean.

To run one crate or one test file while iterating:

```bash
cd xconfess-contracts
cargo test -p confession-anchor --test timestamp_policy
cargo test -p confession-anchor --test timestamp_policy -- --nocapture
```

The test files for a crate live in its `tests/` folder, for example
`xconfess-contracts/contracts/confession-anchor/tests/`.

## 3. Write deterministic tests

Soroban tests run in an in-memory `Env`. No network and no real keys are
involved, so a test that is not deterministic is a bug in the test. The
patterns used in
`xconfess-contracts/contracts/confession-anchor/tests/timestamp_policy.rs`:

```rust
fn client_with_owner(env: &Env) -> (Address, ConfessionAnchorClient<'static>) {
    env.mock_all_auths();                        // auth is tested separately
    let id = env.register(ConfessionAnchor, ());
    let client = ConfessionAnchorClient::new(env, &id);
    let owner = Address::generate(env);         // deterministic per Env
    client.initialize(&owner);
    (owner, client)
}

fn set_ledger(env: &Env, sequence: u32, timestamp: u64) {
    env.ledger().set(LedgerInfo {
        sequence_number: sequence,
        timestamp,
        ..env.ledger().get()
    });
}
```

Rules:

- Pin ledger time and sequence with `env.ledger().set(...)` before any call
  that reads them. Never depend on the default ledger values changing.
- Build hashes and ids from fixed seeds (that file's `hash(&env, seed)` helper),
  not from random bytes.
- `mock_all_auths()` is fine for logic tests. Add at least one test without
  it for every function that calls `require_auth`, so a missing auth check
  makes a test fail.
- Check errors by stable code, not by panic text (`assert_stable_error` in
  the same file). Error codes are listed in
  `xconfess-contracts/CONTRACT_ERROR_CODES.md`.
- Check events with `env.events().all()` (see
  `xconfess-contracts/contracts/tests/correlation_events_tests.rs`).
- `test_snapshots/` folders written by the SDK are git-ignored. Do not commit
  them.

## 4. Debug a failing test locally

1. Run only the failing test with output shown:

   ```bash
   cd xconfess-contracts
   cargo test -p confession-anchor --test timestamp_policy <test_name> -- --nocapture --exact
   ```

2. Get a backtrace for a panic:

   ```bash
   RUST_BACKTRACE=1 cargo test -p confession-anchor --test timestamp_policy <test_name> -- --exact
   ```

3. Print the contract's events and diagnostics from inside the test:
   `println!("{:?}", env.events().all());`. Output only shows with
   `--nocapture`.
4. A `HostError: Error(Contract, #N)` means the contract returned error code
   `N`. Look it up in `xconfess-contracts/CONTRACT_ERROR_CODES.md`.
5. An `Error(Auth, ...)` in a test that does not call `mock_all_auths()` means
   the call needs an authorised address. Check which `require_auth` failed.
6. If the test passes locally but fails in CI, rerun it with the CI toolchain
   (`rustup run 1.86.0 cargo test ...`) and see
   [flaky-ci-troubleshooting.md](flaky-ci-troubleshooting.md#contracts).

The `release-with-logs` profile in `xconfess-contracts/Cargo.toml` keeps
debug assertions on in an optimised WASM build. Use it only when debugging a
deployed-style build. Release artifacts must come from the plain release
profile.

## 5. Check the build artifacts before a PR

```bash
npm run contract:build:release
bash scripts/contracts-release.sh check
npm run contracts:compatibility
```

Expected: the release build finishes, and `contracts-release.sh check`
rebuilds the WASM and exits 0 when the SHA-256 values in
`deployments/contract-wasm-manifest.json` still match. If you changed contract
code on purpose, follow
[contract-release-and-upgrade-runbook.md](contract-release-and-upgrade-runbook.md)
to update the manifest. Do not edit hashes by hand.

## 6. Testnet configuration and secret handling

Testnet is optional for contract work. Everything in sections 2 to 5 runs
offline.

When you do need testnet, keep keys inside the Stellar CLI identity store, not
in files or shell variables:

```bash
stellar keys generate deployer --network testnet
stellar keys fund deployer --network testnet
stellar keys address deployer      # public G... address: safe to share
```

Then do a dry run with the release script. It takes the identity name, never
a raw secret:

```bash
./scripts/contracts-release.sh deploy --network testnet --source deployer --dry-run
```

Expected: it runs the same artifact verification as
`contracts-release.sh check` (so it fails early if the WASM manifest is
stale), does not sign or send anything, and ends with "No contracts were
deployed". Run it without `--dry-run` only if a maintainer asks for a
testnet deployment.

For a fully local chain with no testnet dependency (requires Docker), use
`stellar container start local` and pass `--network local`.

Secret handling rules (these apply to PRs, issues, logs and screenshots):

- Never paste a secret seed (the 56-character key starting with `S`), a
  24-word seed phrase or the output of `stellar keys secret` anywhere: not in
  code, docs, test fixtures, commit messages or CI logs.
- The backend signer goes in `STELLAR_SERVER_SECRET` in your local
  `xconfess-backend/.env` only (template: `xconfess-backend/.env.example`).
  That file is git-ignored. Use a dedicated testnet-only account.
- Check a configured environment without printing secrets:
  `npm run contracts:verify-env`.
- Test fixtures use generated addresses (`Address::generate`) or obviously fake
  public values. The repo's secret scan (`npm run secret-scan`) runs in CI.
- If a secret leaks, treat it as compromised: move the funds and rotate it
  ([contract-signer-rotation-runbook.md](contract-signer-rotation-runbook.md)).
  Deleting the commit is not enough.

## Checklist

- [ ] `npm run contract:test`, `contract:lint` and `contract:fmt:check` pass
- [ ] New tests pin ledger state and use fixed seeds
- [ ] At least one auth-enforcing test without `mock_all_auths()` per guarded function
- [ ] `bash scripts/contracts-release.sh check` passes, or the manifest was updated using the runbook
- [ ] No secret seeds, seed phrases or funded-account secrets anywhere in the diff
