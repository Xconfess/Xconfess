import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TractionDashboard } from "../traction-dashboard";

const mockMetrics = {
  schemaVersion: 1,
  generatedAt: "2026-09-05T12:00:00.000Z",
  users: { totalRegistered: 12, dau: 3, wau: 7, mau: 10 },
  engagement: {
    confessionsCreated: 21,
    commentsCreated: 8,
    reactionsCreated: 44,
    messagesSent: 5,
  },
  stellar: {
    network: "testnet",
    walletsConnected: 2,
    submittedTransactions: 4,
    confirmedTransactions: 3,
    failedTransactions: 1,
    successfulTips: 3,
    tipVolumeByAsset: { XLM: "9.5" },
    sorobanEventsIndexed: 1,
    contracts: {
      confessionAnchorContractId: "CANCHOR123456789",
      reputationBadgesContractId: null,
      tippingSystemContractId: "CTIPPING123456789",
    },
  },
  reliability: { transactionSuccessRate: 75 },
  retention: {
    d1Percent: 40,
    d7Percent: 20,
    d1CohortSize: 10,
    d7CohortSize: 5,
    minimumCohortSize: 5,
  },
};

describe("TractionDashboard", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("renders aggregate metrics from the public traction endpoint", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      json: async () => mockMetrics,
    } as Response);

    render(<TractionDashboard />);

    expect(await screen.findByText("Public traction")).toBeInTheDocument();
    expect(screen.getByText("Registered users")).toBeInTheDocument();

    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getByText("Testnet")).toBeInTheDocument();
    expect(screen.getByText("9.5 XLM")).toBeInTheDocument();
    expect(screen.getByText("75.00%")).toBeInTheDocument();
    expect(screen.queryByText(/confession body/i)).not.toBeInTheDocument();
  });

  it("renders a retryable error state", async () => {
    const fetchMock = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce({ ok: false, status: 503 } as Response)
      .mockResolvedValueOnce({ ok: true, json: async () => mockMetrics } as Response);

    render(<TractionDashboard />);

    await waitFor(() =>
      expect(screen.getByText("Traction metrics are unavailable")).toBeInTheDocument(),
    );

    await userEvent.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => expect(screen.getByText("9.5 XLM")).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe("private identifier sanitization", () => {
    it("never renders user IDs when present in payload", async () => {
      const maliciousMetrics = {
        ...mockMetrics,
        users: {
          ...mockMetrics.users,
          userId: "user-12345-secret",
          adminId: "admin-99999",
        },
      };

      jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => maliciousMetrics,
      } as Response);

      render(<TractionDashboard />);
      await waitFor(() => expect(screen.getByText("12")).toBeInTheDocument());

      expect(screen.queryByText(/user-12345-secret/)).not.toBeInTheDocument();
      expect(screen.queryByText(/admin-99999/)).not.toBeInTheDocument();
      expect(screen.queryByText(/userId/)).not.toBeInTheDocument();
      expect(screen.queryByText(/adminId/)).not.toBeInTheDocument();
    });

    it("never renders wallet addresses when present in payload", async () => {
      const maliciousMetrics = {
        ...mockMetrics,
        stellar: {
          ...mockMetrics.stellar,
          walletAddress: "GDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDSOMETHING",
          adminWallet: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          userWallets: ["GUBUBUBU123", "GUBUBUBU456"],
        },
      };

      jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => maliciousMetrics,
      } as Response);

      render(<TractionDashboard />);
      await waitFor(() => expect(screen.getByText("Testnet")).toBeInTheDocument());

      expect(screen.queryByText(/GDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDSOMETHING/)).not.toBeInTheDocument();
      expect(screen.queryByText(/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/)).not.toBeInTheDocument();
      expect(screen.queryByText(/GUBUBUBU123/)).not.toBeInTheDocument();
      expect(screen.queryByText(/walletAddress/)).not.toBeInTheDocument();
      expect(screen.queryByText(/adminWallet/)).not.toBeInTheDocument();
    });

    it("never renders IP addresses when present in payload", async () => {
      const maliciousMetrics = {
        ...mockMetrics,
        users: {
          ...mockMetrics.users,
          lastIp: "192.168.1.1",
          adminIp: "10.0.0.1",
          userIps: ["172.16.0.1", "192.0.2.1"],
        },
      };

      jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => maliciousMetrics,
      } as Response);

      render(<TractionDashboard />);
      await waitFor(() => expect(screen.getByText("12")).toBeInTheDocument());

      expect(screen.queryByText(/192\.168\.1\.1/)).not.toBeInTheDocument();
      expect(screen.queryByText(/10\.0\.0\.1/)).not.toBeInTheDocument();
      expect(screen.queryByText(/172\.16\.0\.1/)).not.toBeInTheDocument();
      expect(screen.queryByText(/lastIp/)).not.toBeInTheDocument();
      expect(screen.queryByText(/adminIp/)).not.toBeInTheDocument();
    });

    it("never renders raw event fields when present in payload", async () => {
      const maliciousMetrics = {
        ...mockMetrics,
        engagement: {
          ...mockMetrics.engagement,
          rawEvents: [
            { eventId: "evt-123", userId: "user-456", confessionId: "conf-789" },
          ],
          rawEventData: { event_hash: "abc123def456", signature: "sig_xyz789" },
        },
      };

      jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => maliciousMetrics,
      } as Response);

      render(<TractionDashboard />);
      await waitFor(() => expect(screen.getByText("21")).toBeInTheDocument());

      expect(screen.queryByText(/evt-123/)).not.toBeInTheDocument();
      expect(screen.queryByText(/user-456/)).not.toBeInTheDocument();
      expect(screen.queryByText(/conf-789/)).not.toBeInTheDocument();
      expect(screen.queryByText(/abc123def456/)).not.toBeInTheDocument();
      expect(screen.queryByText(/sig_xyz789/)).not.toBeInTheDocument();
      expect(screen.queryByText(/rawEvents/)).not.toBeInTheDocument();
      expect(screen.queryByText(/rawEventData/)).not.toBeInTheDocument();
    });

    it("only renders allowlisted aggregate fields", async () => {
      jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => mockMetrics,
      } as Response);

      const { container } = render(<TractionDashboard />);
      await waitFor(() => expect(screen.getByText("12")).toBeInTheDocument());

      // Allowlisted fields should be present
      expect(screen.getByText("12")).toBeInTheDocument(); // totalRegistered
      expect(screen.getByText("3")).toBeInTheDocument(); // dau
      expect(screen.getByText("Testnet")).toBeInTheDocument(); // network
      expect(screen.getByText("9.5 XLM")).toBeInTheDocument(); // tipVolumeByAsset

      // Check that only aggregate numbers are rendered, not raw identifiers
      const textContent = container.textContent || "";
      expect(textContent).toContain("12");
      expect(textContent).not.toContain("secret");
      expect(textContent).not.toContain("private");
    });

    it("never exposes sensitive values in DOM accessible names", async () => {
      const maliciousMetrics = {
        ...mockMetrics,
        users: {
          ...mockMetrics.users,
          internalAdminUserId: "secret-admin-id-12345",
        },
      };

      jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => maliciousMetrics,
      } as Response);

      render(<TractionDashboard />);
      await waitFor(() => expect(screen.getByText("12")).toBeInTheDocument());

      const allText = screen.queryAllByText(/./);
      const accessibleNames = allText.map(el => el.getAttribute("aria-label") || "");

      expect(accessibleNames.join(" ")).not.toContain("secret-admin-id-12345");
      expect(accessibleNames.join(" ")).not.toContain("internalAdminUserId");
    });

    it("sanitizes deeply nested sensitive fields", async () => {
      const maliciousMetrics = {
        ...mockMetrics,
        stellar: {
          ...mockMetrics.stellar,
          contracts: {
            ...mockMetrics.stellar.contracts,
            adminSecrets: { key: "admin-secret-key-123" },
            userPrivateData: { tokens: ["token-1", "token-2"] },
          },
        },
      };

      jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => maliciousMetrics,
      } as Response);

      render(<TractionDashboard />);
      await waitFor(() => expect(screen.getByText("Testnet")).toBeInTheDocument());

      expect(screen.queryByText(/admin-secret-key-123/)).not.toBeInTheDocument();
      expect(screen.queryByText(/token-1/)).not.toBeInTheDocument();
      expect(screen.queryByText(/token-2/)).not.toBeInTheDocument();
      expect(screen.queryByText(/adminSecrets/)).not.toBeInTheDocument();
      expect(screen.queryByText(/userPrivateData/)).not.toBeInTheDocument();
    });
  });
});
