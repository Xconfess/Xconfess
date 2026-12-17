import { test, expect } from "@playwright/test";

const PENDING_KEY = "xconfess_pending_transaction";
const NETWORK_KEY = "xconfess_network";
const PUBLIC_KEY = "GABCDEFGHIJKLMNOPQRSTUV1234567890ABCDEF1234567890";

/**
 * Issue #2564: while an unsigned/signed transaction is in flight the wallet
 * control must not allow a network/account switch. This browser test seeds the
 * persisted guard record (the same shape useWallet hydrates) and verifies the
 * disabled -> enabled transition once the transaction is released.
 */
test.describe("wallet network switch guard (pending transaction)", () => {
  test("disables wallet controls while a transaction is in flight and re-enables after release", async ({ page }) => {
    await page.addInitScript(
      ({ pendingKey, networkKey, publicKey }) => {
        localStorage.setItem(
          pendingKey,
          JSON.stringify({
            id: "tx-browser-1",
            phase: "signed",
            network: "TESTNET_SOROBAN",
            publicKey,
            createdAt: Date.now(),
          }),
        );
        localStorage.setItem(networkKey, "TESTNET_SOROBAN");
      },
      { pendingKey: PENDING_KEY, networkKey: NETWORK_KEY, publicKey: PUBLIC_KEY },
    );

    await page.goto("/");

    const notice = page.getByTestId("pending-transaction-notice");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(/transaction in progress/i);
    await expect(page.getByRole("button", { name: /connect wallet/i })).toBeDisabled();

    await page.evaluate(({ pendingKey }) => {
      localStorage.removeItem(pendingKey);
    }, { pendingKey: PENDING_KEY });
    await page.reload();

    await expect(page.getByTestId("pending-transaction-notice")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /connect wallet/i })).toBeEnabled();
  });
});
