"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { computeWalletReadiness } from "../wallet/walletReadiness";
import { getActiveEmbeddedWallet } from "@/app/lib/crypto/embeddedWallet";
import {
  ContextChangeOptions,
  PENDING_TRANSACTION_CHANGE_EVENT,
  PENDING_TRANSACTION_STORAGE_KEY,
  PendingTransaction,
  PendingTransactionPhase,
  announcePendingTransactionChange,
  evaluateWalletContextChange,
  loadPendingTransaction,
  serializePendingTransaction,
} from "../wallet/transactionGuard";

export interface WalletState {
  publicKey: string | null;
  network: "TESTNET_SOROBAN" | "PUBLIC_NETWORK" | string;
  isConnected: boolean;
  isLoading: boolean;
  error: string | null;
  isFreighterInstalled: boolean;
  isEmbeddedWallet: boolean;
  pendingTransaction: PendingTransaction | null;
}

export interface UseWalletReturn extends WalletState {
  isReady: boolean;
  readinessError: string | null;
  isTransactionPending: boolean;
  connect: () => Promise<void>;
  disconnect: () => boolean;
  signTransaction: (xdr: string) => Promise<string>;
  checkConnection: () => Promise<void>;
  switchNetwork: (network: string, options?: ContextChangeOptions) => boolean;
  beginTransaction: (phase?: PendingTransactionPhase) => string;
  endTransaction: (id: string) => void;
  clearError: () => void;
}

const WALLET_STORAGE_KEY = "xconfess_wallet_session";
const NETWORK_STORAGE_KEY = "xconfess_network";

/**
 * Custom hook for managing wallet connection and state
 * @returns Wallet state and methods
 */
export const useWallet = (): UseWalletReturn => {
  const [state, setState] = useState<WalletState>({
    publicKey: null,
    network: "TESTNET_SOROBAN",
    isConnected: false,
    isLoading: false,
    error: null,
    isFreighterInstalled: false,
    isEmbeddedWallet: false,
    pendingTransaction: null,
  });

  const hasInitialized = useRef(false);
  // Kept in sync every render so synchronous guards read the latest context
  // rather than a value captured in a stale callback closure.
  const stateRef = useRef(state);
  stateRef.current = state;

  /** Shared guard record (storage is authoritative across hook instances). */
  const currentPending = useCallback(
    () => loadPendingTransaction() ?? stateRef.current.pendingTransaction,
    [],
  );

  useEffect(() => {
    const sync = () => {
      setState((prev) => {
        const next = loadPendingTransaction();
        return next?.id === prev.pendingTransaction?.id
          ? prev
          : { ...prev, pendingTransaction: next };
      });
    };
    window.addEventListener(PENDING_TRANSACTION_CHANGE_EVENT, sync);
    return () => window.removeEventListener(PENDING_TRANSACTION_CHANGE_EVENT, sync);
  }, []);

  /**
   * Store session in localStorage
   */
  const storeSession = useCallback((publicKey: string, network: string) => {
    localStorage.setItem(
      WALLET_STORAGE_KEY,
      JSON.stringify({ publicKey, network }),
    );
    localStorage.setItem(NETWORK_STORAGE_KEY, network);
  }, []);

  /**
   * Clear session from localStorage
   */
  const clearSession = useCallback(() => {
    localStorage.removeItem(WALLET_STORAGE_KEY);
  }, []);

  /**
   * Get stored session from localStorage
   */
  const getStoredSession = useCallback((): {
    publicKey: string;
    network: string;
  } | null => {
    try {
      const stored = localStorage.getItem(WALLET_STORAGE_KEY);
      return stored ? JSON.parse(stored) : null;
    } catch {
      return null;
    }
  }, []);

  /**
   * Initialize wallet state from storage and current wallet connection
   */
  const initializeWallet = useCallback(async () => {
    try {
      setState((prev) => ({ ...prev, isLoading: true }));

      const storedNetwork = localStorage.getItem(NETWORK_STORAGE_KEY);
      if (storedNetwork) {
        setState((prev) => ({ ...prev, network: storedNetwork }));
      }

      const storedPending = loadPendingTransaction();
      if (storedPending) {
        setState((prev) => ({ ...prev, pendingTransaction: storedPending }));
      }

      const embeddedWallet = getActiveEmbeddedWallet();

      if (embeddedWallet) {
        setState((prev) => ({
          ...prev,
          publicKey: embeddedWallet.publicKey,
          network: embeddedWallet.network,
          isConnected: true,
          isEmbeddedWallet: true,
          isLoading: false,
          error: null,
        }));
        storeSession(embeddedWallet.publicKey, embeddedWallet.network);
        return;
      }

      // Embedded XConfess Wallet is the only automatic identity. Never query Freighter on page load.
      setState((prev) => ({ ...prev, isLoading: false, error: null }));
      return;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Failed to initialize wallet";
      setState((prev) => ({
        ...prev,
        isLoading: false,
        error: errorMessage,
      }));
    }
  }, [storeSession, getStoredSession]);

  /**
   * Initialize wallet on mount
   */
  useEffect(() => {
    if (!hasInitialized.current) {
      hasInitialized.current = true;
      initializeWallet();
    }
  }, [initializeWallet]);

  /**
   * Revalidate wallet connection on route changes. Never re-target the
   * account while a transaction is in flight.
   */
  const pathname = usePathname();

  useEffect(() => {
    if (!hasInitialized.current || !state.publicKey || currentPending()) {
      return;
    }
    const revalidateConnection = async () => {
      const embeddedWallet = getActiveEmbeddedWallet();

      if (embeddedWallet) {
        setState((prev) => ({
          ...prev,
          publicKey: embeddedWallet.publicKey,
          network: embeddedWallet.network,
          isConnected: true,
          isEmbeddedWallet: true,
          isLoading: false,
          error: null,
        }));
        storeSession(embeddedWallet.publicKey, embeddedWallet.network);
        return;
      }

      // External wallets are opt-in and must never trigger a popup during navigation.
      return;
    };
    revalidateConnection();
  }, [pathname, state.publicKey, clearSession, currentPending, storeSession]);

  /**
   * Connect to wallet. Refuses to switch account while a transaction is pending.
   */
  const connect = useCallback(async () => {
    const decision = evaluateWalletContextChange(currentPending());
    if (!decision.allowed) {
      setState((prev) => ({ ...prev, isLoading: false, error: decision.message }));
      throw new Error(decision.message);
    }

    const embeddedWallet = getActiveEmbeddedWallet();

    if (!embeddedWallet) {
      const message = "Create or import your XConfess Wallet to continue.";
      setState((prev) => ({ ...prev, isLoading: false, isConnected: false, error: message }));
      throw new Error("Use the XConfess Wallet signing flow.");
    }

    setState((prev) => ({
      ...prev,
      publicKey: embeddedWallet.publicKey,
      network: embeddedWallet.network,
      isConnected: true,
      isEmbeddedWallet: true,
      isLoading: false,
      error: null,
    }));
    storeSession(embeddedWallet.publicKey, embeddedWallet.network);
  }, [storeSession, currentPending]);

  /**
   * Disconnect from wallet. Refuses to drop the signing account mid-flight.
   */
  const disconnect = useCallback(() => {
    const decision = evaluateWalletContextChange(currentPending());
    if (!decision.allowed) {
      setState((prev) => ({ ...prev, error: decision.message }));
      return false;
    }
    setState((prev) => ({
      ...prev,
      publicKey: null,
      isConnected: false,
      isEmbeddedWallet: false,
      error: null,
    }));
    clearSession();
    return true;
  }, [clearSession, currentPending]);

  /**
   * Sign a transaction
   */
  const signTransaction = useCallback(async (_xdr: string): Promise<string> => {
    throw new Error("Use the XConfess Wallet signing flow.");
  }, []);

  /**
   * Check current wallet connection status. A pending transaction freezes
   * account/network discovery so an external wallet switch cannot re-target it.
   */
  const checkConnection = useCallback(async () => {
    const decision = evaluateWalletContextChange(currentPending());
    if (!decision.allowed) {
      setState((prev) => ({ ...prev, error: decision.message }));
      return;
    }

    const embeddedWallet = getActiveEmbeddedWallet();

    if (embeddedWallet) {
      setState((prev) => ({
        ...prev,
        publicKey: embeddedWallet.publicKey,
        network: embeddedWallet.network,
        isConnected: true,
        isEmbeddedWallet: true,
        isLoading: false,
        error: null,
      }));
      storeSession(embeddedWallet.publicKey, embeddedWallet.network);
      return;
    }

    setState((prev) => ({
      ...prev,
      publicKey: null,
      isConnected: false,
      isEmbeddedWallet: false,
      isLoading: false,
      error: null,
    }));
  }, [storeSession, currentPending]);

  /**
   * Switch network (local state only, actual network switch handled by wallet).
   * Returns false when a transaction is in flight unless the caller passes
   * `force: true` after an explicit user confirmation.
   */
  const switchNetwork = useCallback(
    (network: string, options?: ContextChangeOptions) => {
      const decision = evaluateWalletContextChange(currentPending(), options);
      if (!decision.allowed) {
        setState((prev) => ({ ...prev, error: decision.message }));
        return false;
      }
      setState((prev) => ({ ...prev, network, error: null }));
      localStorage.setItem(NETWORK_STORAGE_KEY, network);
      return true;
    },
    [currentPending],
  );

  /**
   * Pin a transaction to the currently active network/account. The returned
   * id must be passed to endTransaction when the ledger result is known.
   */
  const beginTransaction = useCallback(
    (phase: PendingTransactionPhase = "unsigned") => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const pending: PendingTransaction = {
        id,
        phase,
        network: stateRef.current.network,
        publicKey: stateRef.current.publicKey,
        createdAt: Date.now(),
      };
      localStorage.setItem(
        PENDING_TRANSACTION_STORAGE_KEY,
        serializePendingTransaction(pending) as string,
      );
      setState((prev) => ({ ...prev, error: null, pendingTransaction: pending }));
      announcePendingTransactionChange();
      return id;
    },
    [],
  );

  /** Release the guard. A mismatched id is ignored (late/duplicate completion). */
  const endTransaction = useCallback((id: string) => {
    if (currentPending()?.id !== id) {
      return;
    }
    localStorage.removeItem(PENDING_TRANSACTION_STORAGE_KEY);
    setState((prev) =>
      prev.pendingTransaction?.id === id
        ? { ...prev, pendingTransaction: null }
        : prev,
    );
    announcePendingTransactionChange();
  }, [currentPending]);

  /**
   * Clear error message
   */
  const clearError = useCallback(() => {
    setState((prev) => ({
      ...prev,
      error: null,
    }));
  }, []);

  const { isReady, readinessError } = computeWalletReadiness({
    isConnected: state.isConnected,
    publicKey: state.publicKey,
    networkLabel: state.network,
  });

  return {
    ...state,
    isReady,
    readinessError,
    isTransactionPending: state.pendingTransaction !== null,
    connect,
    disconnect,
    signTransaction,
    checkConnection,
    switchNetwork,
    beginTransaction,
    endTransaction,
    clearError,
  };
};
