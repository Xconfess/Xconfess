import { anchorConfession } from "@/app/lib/utils/stellar";
import { loadPendingTransaction } from "@/lib/wallet/transactionGuard";

jest.mock("@/app/lib/crypto/embeddedWallet", () => ({
  getEmbeddedWallet: jest.fn(() => ({ publicKey: "GTESTNET..." })),
  unlockEmbeddedWallet: jest.fn(),
}));

jest.mock("@/lib/wallet/transactionGuard", () => {
  const actual = jest.requireActual("@/lib/wallet/transactionGuard");
  return { ...actual, loadPendingTransaction: jest.fn() };
});

const mockLoadPending = loadPendingTransaction as jest.Mock;

describe("anchorConfession pre-submit stale guard", () => {
  const originalContractId = process.env.NEXT_PUBLIC_STELLAR_CONTRACT_ID;
  const originalNetwork = process.env.NEXT_PUBLIC_STELLAR_NETWORK;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    process.env.NEXT_PUBLIC_STELLAR_CONTRACT_ID = `C${"A".repeat(55)}`;
    process.env.NEXT_PUBLIC_STELLAR_NETWORK = "testnet";
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    mockLoadPending.mockReset();
  });

  afterEach(() => {
    warn.mockRestore();
    process.env.NEXT_PUBLIC_STELLAR_CONTRACT_ID = originalContractId;
    process.env.NEXT_PUBLIC_STELLAR_NETWORK = originalNetwork;
  });

  it("refuses to submit a transaction pinned to another network", async () => {
    mockLoadPending.mockReturnValue({
      id: "tx-1",
      phase: "signed",
      network: "PUBLIC_NETWORK",
      publicKey: "GTESTNET...",
      createdAt: Date.now(),
    });

    const result = await anchorConfession("ab".repeat(32), 1_000);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/transaction is in progress/i);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/xdr|secret|payload|GTESTNET/i);
  });

  it("refuses to submit a transaction pinned to another account", async () => {
    mockLoadPending.mockReturnValue({
      id: "tx-2",
      phase: "unsigned",
      network: "TESTNET_SOROBAN",
      publicKey: "GOTHERACCOUNT...",
      createdAt: Date.now(),
    });

    const result = await anchorConfession("cd".repeat(32), 2_000);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/transaction is in progress/i);
  });
});
