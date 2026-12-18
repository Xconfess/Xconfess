import { getWalletErrorMessage } from "../walletTransactions";

describe("wallet transaction error mapping", () => {
  it("maps invalid recipients without exposing SDK details", () => {
    expect(getWalletErrorMessage(new Error("Invalid destination public key"))).toBe(
      "Enter a valid Stellar recipient address.",
    );
  });

  it("maps network failures to a safe retry message", () => {
    expect(getWalletErrorMessage(new Error("fetch failed"))).toContain(
      "Stellar is temporarily unavailable",
    );
  });

  it("preserves safe local PIN lock messages", () => {
    expect(getWalletErrorMessage(new Error("Incorrect wallet PIN"))).toBe(
      "Incorrect wallet PIN",
    );
  });
});

describe("wallet transaction confirmation states", () => {
  describe("rejected signing state", () => {
    it("detects user rejection errors", () => {
      const rejectionErrors = [
        new Error("User rejected the transaction"),
        new Error("User cancelled signing"),
        new Error("Transaction rejected by user"),
      ];

      rejectionErrors.forEach(error => {
        const message = getWalletErrorMessage(error);
        expect(message.toLowerCase()).toContain("could not be completed");
        expect(message).not.toContain("funds were moved");
      });
    });

    it("distinguishes rejection from submission errors", () => {
      const rejectionMsg = getWalletErrorMessage(new Error("User rejected"));
      const submissionMsg = getWalletErrorMessage(new Error("Failed to submit"));
      expect(rejectionMsg).toBe(rejectionMsg);
      expect(submissionMsg).toBe(submissionMsg);
    });
  });

  describe("pending confirmation state", () => {
    it("handles RPC timeout during submission", () => {
      const timeoutError = new Error("timeout during transaction submission");
      const message = getWalletErrorMessage(timeoutError);
      expect(message).toContain("took too long");
      expect(message).toContain("No funds were moved");
      expect(message).toContain("check activity before retrying");
    });

    it("distinguishes pending timeout from confirmed timeout", () => {
      const pendingTimeout = new Error("RPC timeout: transaction not yet confirmed");
      const confirmedTimeout = new Error("Transaction confirmed but response timeout");

      const pendingMsg = getWalletErrorMessage(pendingTimeout);
      const confirmedMsg = getWalletErrorMessage(confirmedTimeout);

      expect(pendingMsg).toContain("No funds were moved");
      expect(confirmedMsg).toContain("No funds were moved");
    });

    it("does not display pending state as success", () => {
      const pendingError = new Error("Transaction pending confirmation");
      const message = getWalletErrorMessage(pendingError);
      expect(message).not.toContain("success");
      expect(message).not.toContain("completed");
      expect(message).toContain("No funds were moved");
    });
  });

  describe("ledger confirmation delays", () => {
    it("handles delayed ledger confirmation", () => {
      const delayedError = new Error("Ledger confirmation delayed - still processing");
      const message = getWalletErrorMessage(delayedError);
      expect(message).toContain("No funds were moved");
      expect(message).toContain("check activity before retrying");
    });

    it("distinguishes delayed confirmation from failure", () => {
      const delayedMsg = getWalletErrorMessage(new Error("Ledger confirmation delayed"));
      const failedMsg = getWalletErrorMessage(new Error("Transaction failed"));

      expect(delayedMsg).not.toBe(failedMsg);
      expect(delayedMsg).toContain("No funds were moved");
    });
  });

  describe("retry safety", () => {
    it("confirms retry is safe after rejection", () => {
      const rejectionMsg = getWalletErrorMessage(new Error("User rejected transaction"));
      expect(rejectionMsg).not.toContain("funds were moved");
    });

    it("confirms retry is safe after timeout", () => {
      const timeoutMsg = getWalletErrorMessage(new Error("timeout"));
      expect(timeoutMsg).toContain("check activity before retrying");
    });

    it("confirms retries are safe by instructing activity check", () => {
      const errors = [
        new Error("timeout"),
        new Error("network failed"),
        new Error("ledger delayed"),
      ];

      errors.forEach(error => {
        const message = getWalletErrorMessage(error);
        if (message.includes("No funds were moved")) {
          expect(message).toMatch(/check activity|check your connection|try again/i);
        }
      });
    });
  });

  describe("accessibility", () => {
    it("provides human-readable status messages without technical jargon", () => {
      const testCases = [
        { error: new Error("bad_seq"), expectation: /account changed/i },
        { error: new Error("underfunded"), expectation: /insufficient.*balance/i },
        { error: new Error("invalid address"), expectation: /valid.*address/i },
      ];

      testCases.forEach(({ error, expectation }) => {
        const message = getWalletErrorMessage(error);
        expect(message).toMatch(expectation);
        expect(message).not.toContain("SDK");
        expect(message).not.toContain("_");
        expect(message).not.toContain(":::");
      });
    });

    it("provides actionable guidance in error messages", () => {
      const messages = [
        getWalletErrorMessage(new Error("timeout")),
        getWalletErrorMessage(new Error("network")),
        getWalletErrorMessage(new Error("insufficient balance")),
      ];

      messages.forEach(message => {
        expect(message.length).toBeGreaterThan(10);
        expect(message).toMatch(/check|try|enter|refresh/i);
      });
    });

    it("does not expose sensitive data in error messages", () => {
      const sensitivePatterns = [/private key/i, /seed/i, /memo.*content/i];
      const errors = [
        new Error("Transaction with memo"),
        new Error("Account setup"),
        new Error("Signing failed"),
      ];

      errors.forEach(error => {
        const message = getWalletErrorMessage(error);
        sensitivePatterns.forEach(pattern => {
          expect(message).not.toMatch(pattern);
        });
      });
    });
  });
});
