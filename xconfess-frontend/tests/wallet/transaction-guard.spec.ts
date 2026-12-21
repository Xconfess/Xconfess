import {
  PendingTransaction,
  StaleTransactionError,
  assertTransactionContextCurrent,
  deserializePendingTransaction,
  evaluateWalletContextChange,
  isStaleTransaction,
  serializePendingTransaction,
  toSafePendingLogContext,
} from "@/lib/wallet/transactionGuard";

const pending: PendingTransaction = {
  id: "tx-1",
  phase: "signed",
  network: "TESTNET_SOROBAN",
  publicKey: "GTESTNET...",
  createdAt: 1_700_000_000_000,
};

describe("wallet transaction context guard", () => {
  describe("evaluateWalletContextChange", () => {
    it("allows changes when nothing is pending", () => {
      expect(evaluateWalletContextChange(null)).toEqual({ allowed: true });
    });

    it("blocks network/account changes while a transaction is in flight", () => {
      const decision = evaluateWalletContextChange(pending);
      expect(decision.allowed).toBe(false);
      if (!decision.allowed) {
        expect(decision.reason).toBe("transaction_pending");
        expect(decision.message).not.toMatch(/xdr|secret|payload/i);
      }
    });

    it("requires explicit confirmation (force) to override the guard", () => {
      expect(evaluateWalletContextChange(pending, { force: false }).allowed).toBe(false);
      expect(evaluateWalletContextChange(pending, { force: true })).toEqual({ allowed: true });
    });

    it("guards both unsigned and signed phases", () => {
      for (const phase of ["unsigned", "signed"] as const) {
        expect(evaluateWalletContextChange({ ...pending, phase }).allowed).toBe(false);
      }
    });
  });

  describe("stale transaction detection", () => {
    it("detects a network change after a transaction was prepared", () => {
      expect(
        isStaleTransaction(pending, {
          network: "PUBLIC_NETWORK",
          publicKey: "GTESTNET...",
        }),
      ).toBe(true);
    });

    it("detects an account change after a transaction was prepared", () => {
      expect(
        isStaleTransaction(pending, {
          network: "TESTNET_SOROBAN",
          publicKey: "GOTHER...",
        }),
      ).toBe(true);
    });

    it("does not flag an unchanged context", () => {
      expect(
        isStaleTransaction(pending, {
          network: pending.network,
          publicKey: pending.publicKey,
        }),
      ).toBe(false);
      expect(isStaleTransaction(null, { network: "TESTNET", publicKey: null })).toBe(false);
    });

    it("throws a payload-free error before a stale transaction is submitted", () => {
      expect(() =>
        assertTransactionContextCurrent(pending, {
          network: "PUBLIC_NETWORK",
          publicKey: pending.publicKey,
        }),
      ).toThrow(StaleTransactionError);
      try {
        assertTransactionContextCurrent(pending, {
          network: "PUBLIC_NETWORK",
          publicKey: pending.publicKey,
        });
      } catch (error) {
        expect((error as Error).message).not.toMatch(/xdr|secret|payload|GTESTNET/);
      }
    });
  });

  describe("persistence is allow-listed and log-safe", () => {
    it("round-trips only guard metadata, never a payload", () => {
      const serialized = serializePendingTransaction(pending)!;
      expect(serialized).not.toMatch(/xdr|secret|confession/i);
      expect(deserializePendingTransaction(serialized)).toEqual(pending);
    });

    it("ignores malformed or unknown stored records", () => {
      expect(deserializePendingTransaction("not json")).toBeNull();
      expect(deserializePendingTransaction(JSON.stringify({ id: 1 }))).toBeNull();
      expect(
        deserializePendingTransaction(
          JSON.stringify({ ...pending, phase: "future-phase", xdr: "AAAA" }),
        ),
      ).toBeNull();
    });

    it("log context never contains keys or XDR", () => {
      const context = toSafePendingLogContext(pending)!;
      expect(context).toEqual({
        id: "tx-1",
        phase: "signed",
        network: "TESTNET_SOROBAN",
        ageMs: expect.any(Number),
      });
      expect(JSON.stringify(context)).not.toContain("GTESTNET");
    });
  });
});
