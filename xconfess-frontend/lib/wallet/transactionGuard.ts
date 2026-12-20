/**
 * Wallet context guard helpers (issue #2564).
 *
 * A transaction is "in flight" from the moment its XDR is built (unsigned) or
 * signed until the ledger result is known. While it is in flight the wallet's
 * network and account must not change: a transaction signed for one network
 * must never be submitted to another, and an account switch must not re-target
 * a pending payment.
 *
 * These helpers are intentionally pure and free of XDR / payload values so
 * they can be unit tested and called from both React state and persistence
 * code without ever logging confession text, tokens, keys or raw payloads.
 */

export const PENDING_TRANSACTION_STORAGE_KEY = "xconfess_pending_transaction";
export const PENDING_TRANSACTION_CHANGE_EVENT = "xconfess:pending-transaction-change";

export type PendingTransactionPhase = "unsigned" | "signed";

/** The minimal, non-sensitive snapshot a pending transaction is pinned to. */
export interface WalletContextSnapshot {
  network: string;
  publicKey: string | null;
}

export interface PendingTransaction extends WalletContextSnapshot {
  id: string;
  phase: PendingTransactionPhase;
  createdAt: number;
}

export interface ContextChangeOptions {
  /** Explicit, informed confirmation that the user wants to override the guard. */
  force?: boolean;
}

export type ContextChangeDecision =
  | { allowed: true }
  | { allowed: false; reason: "transaction_pending"; message: string };

const PENDING_MESSAGE =
  "A transaction is in progress. Network and account changes are locked until it completes.";

/**
 * Decide whether a network/account change may proceed.
 *
 * By default any in-flight transaction blocks the change. An explicit
 * `force: true` (the "confirm explicitly" branch of the acceptance criteria)
 * is the only way past the guard.
 */
export function evaluateWalletContextChange(
  pending: PendingTransaction | null | undefined,
  options: ContextChangeOptions = {},
): ContextChangeDecision {
  if (!pending) {
    return { allowed: true };
  }
  if (options.force === true) {
    return { allowed: true };
  }
  return { allowed: false, reason: "transaction_pending", message: PENDING_MESSAGE };
}

/**
 * True when a pending transaction was prepared for a different network or
 * account than the one currently active. Such a transaction must not be
 * submitted.
 */
export function isStaleTransaction(
  pending: PendingTransaction | null | undefined,
  current: WalletContextSnapshot | null | undefined,
): boolean {
  if (!pending || !current) {
    return false;
  }
  if (pending.network !== current.network) {
    return true;
  }
  return (
    pending.publicKey !== null &&
    current.publicKey !== null &&
    pending.publicKey !== current.publicKey
  );
}

export class StaleTransactionError extends Error {
  constructor() {
    super(PENDING_MESSAGE);
    this.name = "StaleTransactionError";
  }
}

/**
 * Fail-closed pre-submit check. The thrown message contains no XDR, key or
 * payload data, so it is safe to surface in logs and error toasts.
 */
export function assertTransactionContextCurrent(
  pending: PendingTransaction | null | undefined,
  current: WalletContextSnapshot | null | undefined,
): void {
  if (isStaleTransaction(pending, current)) {
    throw new StaleTransactionError();
  }
}

/** Log-safe descriptor for a pending transaction (no XDR or payload). */
export function toSafePendingLogContext(
  pending: PendingTransaction | null | undefined,
): Record<string, string | number> | null {
  if (!pending) {
    return null;
  }
  return {
    id: pending.id,
    phase: pending.phase,
    network: pending.network,
    ageMs: Math.max(0, Date.now() - pending.createdAt),
  };
}

/**
 * Serialize only the allow-listed fields. XDR, secrets and provider payloads
 * are never part of the persisted guard record.
 */
export function serializePendingTransaction(
  pending: PendingTransaction | null,
): string | null {
  if (!pending) {
    return null;
  }
  return JSON.stringify({
    id: pending.id,
    phase: pending.phase,
    network: pending.network,
    publicKey: pending.publicKey,
    createdAt: pending.createdAt,
  });
}

/**
 * Read the shared guard record. Multiple useWallet() instances exist in the
 * app (provider + hooks), so the persisted record is the source of truth for
 * pre-submit checks and for synchronous guards.
 */
export function loadPendingTransaction(): PendingTransaction | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return deserializePendingTransaction(
      window.localStorage.getItem(PENDING_TRANSACTION_STORAGE_KEY),
    );
  } catch {
    return null;
  }
}

/** Notify other hook instances that the shared guard record changed. */
export function announcePendingTransactionChange(): void {
  if (typeof window === "undefined") {
    return;
  }
  window.dispatchEvent(new Event(PENDING_TRANSACTION_CHANGE_EVENT));
}

/** Reject malformed/unknown stored records instead of trusting them. */
export function deserializePendingTransaction(
  raw: string | null | undefined,
): PendingTransaction | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const value = parsed as Record<string, unknown>;
    if (
      typeof value.id !== "string" ||
      (value.phase !== "unsigned" && value.phase !== "signed") ||
      typeof value.network !== "string" ||
      (value.publicKey !== null && typeof value.publicKey !== "string") ||
      typeof value.createdAt !== "number" ||
      !Number.isFinite(value.createdAt)
    ) {
      return null;
    }
    return {
      id: value.id,
      phase: value.phase,
      network: value.network,
      publicKey: value.publicKey as string | null,
      createdAt: value.createdAt,
    };
  } catch {
    return null;
  }
}
