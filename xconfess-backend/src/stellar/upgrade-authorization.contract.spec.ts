import { ForbiddenException, ExecutionContext } from '@nestjs/common';
import { StellarInvokeContractGuard } from './guards/stellar-invoke-contract.guard';
import { CONTRACT_EVENT_FIXTURES } from './event-parser/contract-event-fixtures';
import { parseContractEvent } from './event-parser/contract-event-parser';

/**
 * Backend-side counterpart of the Soroban authorization-after-upgrade tests
 * (issue #2569). Models the same address served by an "old" and a "new"
 * contract id and asserts that the backend invocation gate is invariant:
 * unauthorized invocations fail, valid ones keep working, and denial audits
 * never carry raw XDR/payload data.
 */
describe('Stellar invocation authorization across contract upgrade', () => {
  const OLD_CONTRACT_ID = `C${'A'.repeat(55)}`;
  const NEW_CONTRACT_ID = `C${'B'.repeat(55)}`;
  const SCOPE = 'stellar:invoke-contract:anchoring';

  function makeGuard(contractId: string) {
    const auditLogService = { log: jest.fn().mockResolvedValue(undefined) };
    const stellarConfig = { getContractId: jest.fn(() => contractId) };
    const guard = new StellarInvokeContractGuard(
      auditLogService as any,
      stellarConfig as any,
    );
    return { guard, auditLogService };
  }

  function makeContext(request: Record<string, unknown>): ExecutionContext {
    return {
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
  }

  function request(overrides: Record<string, unknown> = {}) {
    return {
      headers: { 'user-agent': 'contract-test' },
      body: { operation: 'anchor_confession', sourceAccount: undefined },
      user: undefined,
      ...overrides,
    };
  }

  const adminUser = (scopes: string[]) => ({
    id: 'admin-1',
    username: 'admin',
    role: 'admin',
    scopes,
  });

  it.each([
    ['pre-upgrade', OLD_CONTRACT_ID],
    ['post-upgrade', NEW_CONTRACT_ID],
  ])('%s: non-admin invocation is denied and audited safely', async (_label, id) => {
    const { guard, auditLogService } = makeGuard(id);
    const secretMarker = 'RAW_XDR_SECRET_PAYLOAD_DO_NOT_LOG';

    await expect(
      guard.canActivate(
        makeContext(
          request({
            user: { id: 'user-1', role: 'user', scopes: [] },
            body: { operation: 'anchor_confession', rawXdr: secretMarker },
          }),
        ),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(auditLogService.log).toHaveBeenCalledTimes(1);
    const entry = auditLogService.log.mock.calls[0][0];
    expect(entry.metadata).toMatchObject({
      stellarOperation: 'anchor_confession',
      outcome: 'denied',
      denialReason: 'admin_role_required',
      contractId: id,
    });
    expect(JSON.stringify(entry.metadata)).not.toContain(secretMarker);
  });

  it.each([
    ['pre-upgrade', OLD_CONTRACT_ID],
    ['post-upgrade', NEW_CONTRACT_ID],
  ])('%s: admin without the operation scope is denied', async (_label, id) => {
    const { guard, auditLogService } = makeGuard(id);

    await expect(
      guard.canActivate(
        makeContext(request({ user: adminUser(['stellar:invoke-contract:other']) })),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(auditLogService.log.mock.calls[0][0].metadata).toMatchObject({
      outcome: 'denied',
      denialReason: 'operation_scope_denied',
    });
  });

  it.each([
    ['pre-upgrade', OLD_CONTRACT_ID],
    ['post-upgrade', NEW_CONTRACT_ID],
  ])('%s: authorized admin invocation preserves behaviour', async (_label, id) => {
    const { guard, auditLogService } = makeGuard(id);
    const req = request({ user: adminUser([SCOPE]) }) as Record<string, unknown> & {
      stellarInvocationScopeMatch?: string;
    };

    await expect(guard.canActivate(makeContext(req))).resolves.toBe(true);
    expect(req.stellarInvocationScopeMatch).toBe(SCOPE);
    expect(auditLogService.log).not.toHaveBeenCalled();
  });

  it('upgrade compatibility verdicts remain decodable for both states', () => {
    const fixture = CONTRACT_EVENT_FIXTURES.find(
      (f) => f.eventName === 'VersionCompatibilityCheckedEvent',
    )!;
    const parsed = parseContractEvent(fixture);
    expect(parsed.topic).toBe('version_compatibility_checked');
    expect(parsed.fields.compatible).toBe(true);
    expect(parsed.fields.from_major).toBe(1);
  });
});
