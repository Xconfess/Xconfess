import { act, renderHook } from "@testing-library/react";
import { useWallet, type UseWalletReturn } from "@/lib/hooks/useWallet";
import {
  isStaleTransaction,
  type PendingTransaction,
} from "@/lib/wallet/transactionGuard";

jest.mock("next/navigation", () => ({ usePathname: () => "/wallet" }));

const getActiveEmbeddedWallet = jest.fn();
jest.mock("@/app/lib/crypto/embeddedWallet", () => ({
  getActiveEmbeddedWallet: () => getActiveEmbeddedWallet(),
  lockEmbeddedWallet: jest.fn(),
}));

const PENDING_KEY = "xconfess_pending_transaction";

const store = new Map<string, string>();

function installStorage() {
  store.clear();
  (localStorage.getItem as jest.Mock).mockImplementation(
    (key: string) => store.get(key) ?? null,
  );
  (localStorage.setItem as jest.Mock).mockImplementation((key: string, value: string) => {
    store.set(key, String(value));
  });
  (localStorage.removeItem as jest.Mock).mockImplementation((key: string) => {
    store.delete(key);
  });
}

function setStoredPending(pending: PendingTransaction | null) {
  if (pending) {
    store.set(PENDING_KEY, JSON.stringify(pending));
  } else {
    store.delete(PENDING_KEY);
  }
}

function pendingFixture(): PendingTransaction {
  return {
    id: "tx-1",
    phase: "signed",
    network: "TESTNET_SOROBAN",
    publicKey: "GTESTNET...",
    createdAt: 1_700_000_000_000,
  };
}

describe("useWallet — pending transaction context guard", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    installStorage();
    getActiveEmbeddedWallet.mockReturnValue(null);
    setStoredPending(null);
  });

  function renderWallet(initialProps?: { pendingTransaction?: PendingTransaction | null }) {
    const stored = initialProps?.pendingTransaction ?? null;
    setStoredPending(stored);
    return renderHook(() => useWallet());
  }

  it("pins the current network and account when a transaction begins", () => {
    const { result } = renderWallet();
    act(() => {
      expect(result.current.switchNetwork("TESTNET_SOROBAN")).toBe(true);
    });

    let id = "";
    act(() => {
      id = result.current.beginTransaction("signed");
    });

    expect(id).toBeTruthy();
    expect(result.current.isTransactionPending).toBe(true);
    expect(result.current.pendingTransaction).toMatchObject({
      id,
      phase: "signed",
      network: "TESTNET_SOROBAN",
      publicKey: null,
    });
  });

  it("refuses network switching while a transaction is pending", () => {
    const { result } = renderWallet();
    act(() => {
      result.current.beginTransaction("unsigned");
    });

    let allowed = true;
    act(() => {
      allowed = result.current.switchNetwork("PUBLIC_NETWORK");
    });

    expect(allowed).toBe(false);
    expect(result.current.network).toBe("TESTNET_SOROBAN");
    expect(result.current.error).toMatch(/transaction is in progress/i);
  });

  it("allows an explicit forced switch and then detects the stale transaction", () => {
    const { result } = renderWallet();
    act(() => {
      result.current.beginTransaction("signed");
    });

    act(() => {
      expect(result.current.switchNetwork("PUBLIC_NETWORK", { force: true })).toBe(true);
    });
    expect(result.current.network).toBe("PUBLIC_NETWORK");

    expect(
      isStaleTransaction(result.current.pendingTransaction, {
        network: result.current.network,
        publicKey: result.current.publicKey,
      }),
    ).toBe(true);
  });

  it("refuses disconnection while a transaction is pending", async () => {
    getActiveEmbeddedWallet.mockReturnValue({
      publicKey: "GTESTNET...",
      network: "TESTNET_SOROBAN",
    });
    const { result } = renderWallet();

    await act(async () => {
      await result.current.connect();
    });
    expect(result.current.publicKey).toBe("GTESTNET...");

    act(() => {
      result.current.beginTransaction("signed");
    });

    let disconnected = true;
    act(() => {
      disconnected = result.current.disconnect();
    });
    expect(disconnected).toBe(false);
    expect(result.current.publicKey).toBe("GTESTNET...");
  });

  it("refuses to re-target the account via connect while a transaction is pending", async () => {
    getActiveEmbeddedWallet.mockReturnValue({
      publicKey: "GNEWACCOUNT...",
      network: "PUBLIC_NETWORK",
    });
    const { result } = renderWallet();

    act(() => {
      result.current.beginTransaction("unsigned");
    });

    await act(async () => {
      await expect(result.current.connect()).rejects.toThrow(/transaction is in progress/i);
    });
    expect(result.current.publicKey).toBeNull();
  });

  it("does not apply account changes from checkConnection while pending", async () => {
    getActiveEmbeddedWallet.mockReturnValue({
      publicKey: "GTESTNET...",
      network: "TESTNET_SOROBAN",
    });
    const { result } = renderWallet();
    act(() => {
      result.current.beginTransaction("signed");
    });

    getActiveEmbeddedWallet.mockReturnValue({
      publicKey: "GSWITCHED...",
      network: "PUBLIC_NETWORK",
    });
    await act(async () => {
      await result.current.checkConnection();
    });

    expect(result.current.publicKey).toBe("GTESTNET...");
    expect(result.current.network).toBe("TESTNET_SOROBAN");
  });

  it("releases the guard only for the matching transaction id", () => {
    const { result } = renderWallet();
    act(() => {
      result.current.beginTransaction("signed");
    });
    const firstId = result.current.pendingTransaction!.id;

    act(() => {
      result.current.endTransaction("wrong-id");
    });
    expect(result.current.isTransactionPending).toBe(true);

    act(() => {
      result.current.endTransaction(firstId);
    });
    expect(result.current.isTransactionPending).toBe(false);
    expect(result.current.pendingTransaction).toBeNull();
  });

  it("restores a pending guard from persisted storage on hydration", () => {
    const stored = pendingFixture();
    const { result } = renderWallet({ pendingTransaction: stored });

    expect(result.current.pendingTransaction).toEqual(stored);
    expect(result.current.isTransactionPending).toBe(true);
  });

  it("persists only allow-listed guard metadata", () => {
    const { result } = renderWallet();
    act(() => {
      result.current.beginTransaction("signed");
    });

    const setItem = localStorage.setItem as jest.Mock;
    const call = setItem.mock.calls.find(([key]) => key === PENDING_KEY);
    expect(call).toBeDefined();
    expect(call![1]).not.toMatch(/xdr|secret|payload/i);
    expect(JSON.parse(call![1])).toEqual(result.current.pendingTransaction);
  });
});
