import {
  DEFAULT_STELLAR_CALL_POLICY,
  StellarCallError,
  StellarCallMetrics,
  assertStellarNetworkCompatibility,
  classifyStellarFailure,
  executeStellarCall,
  loadStellarCallPolicy,
  sanitizeFailureMessage,
  withStellarTimeout,
} from './stellar-call-policy';

const FAKE_SECRET = `S${'A'.repeat(55)}`;

function makePolicy(overrides: Record<string, unknown> = {}) {
  return {
    ...DEFAULT_STELLAR_CALL_POLICY,
    network: 'testnet' as const,
    timeoutMs: 1000,
    maxAttempts: 3,
    baseDelayMs: 250,
    maxDelayMs: 2000,
    submitRetryEnabled: false,
    ...overrides,
  };
}

function httpError(status: number, message = `request failed`): Error & {
  status: number;
  response: { status: number; headers?: Record<string, string> };
} {
  return Object.assign(new Error(message), {
    status,
    response: { status },
  });
}

describe('Stellar call timeout and retry policy', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  describe('configuration', () => {
    it('defaults to testnet with bounded values', () => {
      const policy = loadStellarCallPolicy(() => undefined);

      expect(policy.network).toBe('testnet');
      expect(policy.timeoutMs).toBe(DEFAULT_STELLAR_CALL_POLICY.timeoutMs);
      expect(policy.maxAttempts).toBe(DEFAULT_STELLAR_CALL_POLICY.maxAttempts);
      expect(policy.baseDelayMs).toBe(DEFAULT_STELLAR_CALL_POLICY.baseDelayMs);
      expect(policy.maxDelayMs).toBe(DEFAULT_STELLAR_CALL_POLICY.maxDelayMs);
      expect(policy.submitRetryEnabled).toBe(false);
    });

    it('keeps testnet as the safe default for unknown network values', () => {
      const policy = loadStellarCallPolicy((key) =>
        key === 'STELLAR_NETWORK' ? 'staging' : undefined,
      );
      expect(policy.network).toBe('testnet');
    });

    it('parses configured values and clamps them to safe bounds', () => {
      const env: Record<string, string> = {
        STELLAR_NETWORK: 'mainnet',
        STELLAR_CALL_TIMEOUT_MS: '99999999',
        STELLAR_CALL_MAX_ATTEMPTS: '99',
        STELLAR_CALL_RETRY_BASE_DELAY_MS: '-5',
        STELLAR_CALL_RETRY_MAX_DELAY_MS: '99999999',
        STELLAR_CALL_SUBMIT_RETRY_ENABLED: 'true',
      };
      const policy = loadStellarCallPolicy((key) => env[key]);

      expect(policy.network).toBe('mainnet');
      expect(policy.timeoutMs).toBe(120_000);
      expect(policy.maxAttempts).toBe(5);
      expect(policy.baseDelayMs).toBe(0);
      expect(policy.maxDelayMs).toBe(60_000);
      expect(policy.submitRetryEnabled).toBe(true);
    });

    it('accepts the legacy RPC timeout and backoff env names', () => {
      const env: Record<string, string> = {
        STELLAR_NETWORK: 'testnet',
        STELLAR_RPC_TIMEOUT_MS: '4000',
        STELLAR_RPC_RETRY_BASE_DELAY_MS: '100',
        STELLAR_RPC_RETRY_MAX_DELAY_MS: '900',
      };
      const policy = loadStellarCallPolicy((key) => env[key]);

      expect(policy.timeoutMs).toBe(4000);
      expect(policy.baseDelayMs).toBe(100);
      expect(policy.maxDelayMs).toBe(900);
    });
  });

  describe('success', () => {
    it('returns the result and records bounded success metrics', async () => {
      const metrics = new StellarCallMetrics();
      const sleep = jest.fn();

      const result = await executeStellarCall(
        makePolicy(),
        {
          kind: 'read',
          operation: 'balance',
          metrics,
          sleep,
        },
        async () => ({ native: '10' }),
      );

      expect(result).toEqual({ native: '10' });
      expect(sleep).not.toHaveBeenCalled();
      expect(metrics.getSnapshot()).toEqual([
        {
          network: 'testnet',
          operation: 'balance',
          outcome: 'success',
          reason: 'none',
          attempt: '1',
          count: 1,
        },
      ]);
    });

    it('enforces a bounded timeout even when the operation ignores AbortSignal', async () => {
      jest.useFakeTimers();
      const promise = withStellarTimeout(
        () => new Promise<never>(() => undefined),
        100,
      );
      const expectation = expect(promise).rejects.toMatchObject({
        code: 'STELLAR_CALL_TIMEOUT',
      });
      jest.advanceTimersByTime(100);
      await expectation;

      const call = executeStellarCall(
        makePolicy({ timeoutMs: 100, maxAttempts: 1 }),
        { kind: 'read', operation: 'read' },
        () => new Promise<never>(() => undefined),
      );
      const callExpectation = expect(call).rejects.toMatchObject({
        code: 'STELLAR_TIMEOUT',
        reason: 'timeout',
        retryable: true,
        attempts: 1,
      });
      jest.advanceTimersByTime(100);
      await callExpectation;
    });
  });

  describe('permanent rejection', () => {
    it('does not retry HTTP 400 and surfaces an actionable diagnostic', async () => {
      const metrics = new StellarCallMetrics();
      const sleep = jest.fn();
      const operation = jest.fn(async () => {
        throw httpError(400, 'bad request: invalid transaction');
      });

      await expect(
        executeStellarCall(
          makePolicy(),
          { kind: 'read', operation: 'verify', metrics, sleep },
          operation,
        ),
      ).rejects.toMatchObject({
        code: 'STELLAR_PERMANENT_FAILURE',
        reason: 'http_4xx',
        retryable: false,
        attempts: 1,
        statusCode: 400,
      });

      expect(operation).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(metrics.getSnapshot()).toEqual([
        {
          network: 'testnet',
          operation: 'verify',
          outcome: 'permanent_failure',
          reason: 'http_4xx',
          attempt: '1',
          count: 1,
        },
      ]);

      try {
        await executeStellarCall(
          makePolicy(),
          { kind: 'read', operation: 'verify' },
          operation,
        );
      } catch (error) {
        const err = error as StellarCallError;
        expect(err.diagnostic).toMatch(/Verify the transaction parameters/i);
      }
    });

    it('does not retry contract result-code rejections', async () => {
      const error = Object.assign(new Error('tx failed'), {
        response: {
          status: 400,
          data: { extras: { result_codes: { transaction: 'tx_bad_auth' } } },
        },
      });
      const operation = jest.fn(async () => {
        throw error;
      });

      await expect(
        executeStellarCall(
          makePolicy(),
          { kind: 'submit', operation: 'anchor', retrySubmit: true },
          operation,
        ),
      ).rejects.toMatchObject({
        code: 'STELLAR_PERMANENT_FAILURE',
        reason: 'contract_rejected',
        retryable: false,
      });
      expect(operation).toHaveBeenCalledTimes(1);
    });
  });

  describe('transient retry and backoff', () => {
    it('retries transient failures with bounded exponential backoff, then succeeds', async () => {
      const metrics = new StellarCallMetrics();
      const sleeps: number[] = [];
      const operation = jest
        .fn()
        .mockRejectedValueOnce(httpError(503, 'service unavailable'))
        .mockRejectedValueOnce(httpError(429, 'rate limited'))
        .mockResolvedValueOnce({ ok: true });

      const result = await executeStellarCall(
        makePolicy({ maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 2000 }),
        {
          kind: 'read',
          operation: 'read',
          metrics,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
        operation,
      );

      expect(result).toEqual({ ok: true });
      expect(operation).toHaveBeenCalledTimes(3);
      expect(sleeps).toEqual([250, 500]);
      expect(metrics.getSnapshot()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            outcome: 'retry',
            reason: 'http_5xx',
            attempt: '1',
            count: 1,
          }),
          expect.objectContaining({
            outcome: 'retry',
            reason: 'http_429',
            attempt: '2',
            count: 1,
          }),
          expect.objectContaining({
            outcome: 'success',
            reason: 'none',
            attempt: '3+',
            count: 1,
          }),
        ]),
      );
    });

    it('caps retries at maxAttempts and caps backoff at maxDelayMs', async () => {
      const sleeps: number[] = [];
      const metrics = new StellarCallMetrics();
      const operation = jest.fn(async () => {
        throw httpError(500, 'internal server error');
      });

      await expect(
        executeStellarCall(
          makePolicy({
            maxAttempts: 5,
            baseDelayMs: 250,
            maxDelayMs: 750,
          }),
          {
            kind: 'read',
            operation: 'read',
            metrics,
            sleep: async (ms) => {
              sleeps.push(ms);
            },
          },
          operation,
        ),
      ).rejects.toMatchObject({
        code: 'STELLAR_TRANSIENT_FAILURE',
        reason: 'http_5xx',
        retryable: true,
        attempts: 5,
      });

      expect(operation).toHaveBeenCalledTimes(5);
      expect(sleeps).toEqual([250, 500, 750, 750]);
      const retries = metrics
        .getSnapshot()
        .filter((metric) => metric.outcome === 'retry');
      expect(retries).toHaveLength(3);
      expect(
        retries.reduce((sum, metric) => sum + metric.count, 0),
      ).toBe(4);
      expect(
        retries.find((metric) => metric.attempt === '3+')?.count,
      ).toBe(2);
      expect(
        metrics.getSnapshot().some(
          (metric) =>
            metric.outcome === 'transient_failure' &&
            metric.attempt === '3+' &&
            metric.count === 1,
        ),
      ).toBe(true);
    });
  });

  describe('safe submit behavior', () => {
    it('does not retry a transient submit failure by default', async () => {
      const operation = jest.fn(async () => {
        throw httpError(503, 'service unavailable');
      });

      await expect(
        executeStellarCall(
          makePolicy({ maxAttempts: 3 }),
          { kind: 'submit', operation: 'anchor' },
          operation,
        ),
      ).rejects.toMatchObject({
        code: 'STELLAR_TRANSIENT_FAILURE',
        retryable: true,
        attempts: 1,
      });

      expect(operation).toHaveBeenCalledTimes(1);
    });

    it('retries a submit only when the caller explicitly allows it', async () => {
      const operation = jest
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('socket hang up'), {
            code: 'ECONNRESET',
          }),
        )
        .mockResolvedValueOnce({ hash: 'abc' });
      const sleeps: number[] = [];

      const result = await executeStellarCall(
        makePolicy(),
        {
          kind: 'submit',
          operation: 'anchor',
          retrySubmit: true,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
        operation,
      );

      expect(result).toEqual({ hash: 'abc' });
      expect(operation).toHaveBeenCalledTimes(2);
      expect(sleeps).toEqual([250]);
    });
  });

  describe('network mismatch', () => {
    it('accepts matching testnet configuration and defaults missing network to testnet', () => {
      expect(
        assertStellarNetworkCompatibility({
          network: 'testnet',
          horizonUrl: 'https://horizon-testnet.stellar.org',
          sorobanRpcUrl: 'https://soroban-rpc-testnet.stellar.org',
          contractNetwork: 'testnet',
        }),
      ).toBe('testnet');

      expect(
        assertStellarNetworkCompatibility({
          network: undefined,
          horizonUrl: 'https://horizon-testnet.stellar.org',
        }),
      ).toBe('testnet');
    });

    it('rejects a mainnet endpoint with a testnet configuration', () => {
      expect(() =>
        assertStellarNetworkCompatibility({
          network: 'testnet',
          horizonUrl: 'https://horizon.stellar.org',
        }),
      ).toThrow(StellarCallError);

      try {
        assertStellarNetworkCompatibility({
          network: 'testnet',
          sorobanRpcUrl: 'https://soroban-rpc.mainnet.stellar.org',
          contractNetwork: 'mainnet',
        });
        throw new Error('expected mismatch');
      } catch (error) {
        const err = error as StellarCallError;
        expect(err.code).toBe('STELLAR_NETWORK_MISMATCH');
        expect(err.reason).toBe('network_mismatch');
        expect(err.retryable).toBe(false);
        expect(err.diagnostic).toMatch(/STELLAR_NETWORK/);
        expect(err.message).toMatch(/network mismatch/i);
      }
    });

    it('classifies network mismatch errors as non-retryable during execution', async () => {
      const operation = jest.fn(async () => {
        throw new Error('network mismatch: wallet is on mainnet, app expects testnet');
      });

      await expect(
        executeStellarCall(
          makePolicy(),
          { kind: 'read', operation: 'read' },
          operation,
        ),
      ).rejects.toMatchObject({
        code: 'STELLAR_NETWORK_MISMATCH',
        reason: 'network_mismatch',
        retryable: false,
        attempts: 1,
      });
      expect(operation).toHaveBeenCalledTimes(1);
    });
  });

  describe('secrets and bounded labels', () => {
    it('never puts Stellar secret seeds or PIN fields into errors or diagnostics', async () => {
      const rawMessage = `signing failed for ${FAKE_SECRET} pin=1234 secret_key=topsecret`;
      const operation = jest.fn(async () => {
        throw Object.assign(new Error(rawMessage), { status: 400 });
      });

      try {
        await executeStellarCall(
          makePolicy(),
          { kind: 'read', operation: 'read' },
          operation,
        );
        throw new Error('expected failure');
      } catch (error) {
        const err = error as StellarCallError;
        expect(err.message).not.toContain(FAKE_SECRET);
        expect(err.message).not.toContain('1234');
        expect(err.message).not.toContain('topsecret');
        expect(err.message).toContain('[REDACTED]');
        expect(err.diagnostic).not.toContain(FAKE_SECRET);
      }

      expect(sanitizeFailureMessage(rawMessage)).not.toContain(FAKE_SECRET);
    });

    it('normalizes unknown metric labels into closed sets', () => {
      const metrics = new StellarCallMetrics();
      metrics.record({
        network: 'staging-eu' as never,
        operation: 'custom-operation' as never,
        outcome: 'unknown-outcome' as never,
        reason: 'raw endpoint http://example.test' as never,
        attempt: '99' as never,
      });
      metrics.record({
        network: 'mainnet',
        operation: 'anchor',
        outcome: 'permanent_failure',
        reason: 'contract_rejected',
        attempt: '3+',
      });

      const snapshot = metrics.getSnapshot();
      expect(snapshot).toContainEqual({
        network: 'unknown',
        operation: 'other',
        outcome: 'permanent_failure',
        reason: 'unknown',
        attempt: '1',
        count: 1,
      });
      expect(snapshot).toContainEqual({
        network: 'mainnet',
        operation: 'anchor',
        outcome: 'permanent_failure',
        reason: 'contract_rejected',
        attempt: '3+',
        count: 1,
      });
      expect(JSON.stringify(snapshot)).not.toContain('example.test');
    });

    it('classifies common transient transport errors', () => {
      expect(classifyStellarFailure(new Error('connect ECONNREFUSED'))).toMatchObject({
        category: 'transient',
        reason: 'connection_refused',
        retryable: true,
      });
      expect(classifyStellarFailure(new Error('socket hang up'))).toMatchObject({
        category: 'transient',
        reason: 'network_reset',
        retryable: true,
      });
      expect(classifyStellarFailure(new Error('getaddrinfo ENOTFOUND rpc'))).toMatchObject({
        category: 'transient',
        reason: 'dns',
        retryable: true,
      });
      expect(classifyStellarFailure(new Error('mystery failure'))).toMatchObject({
        category: 'permanent',
        reason: 'unknown',
        retryable: false,
      });
    });
  });
});
