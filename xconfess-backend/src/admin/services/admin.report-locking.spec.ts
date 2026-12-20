import { BadRequestException } from "@nestjs/common";
import { AdminService } from "./admin.service";
import { ReportStatus } from "../entities/report.entity";

/**
 * Report state changes must lock the row inside the moderation transaction, so two admins resolving
 * the same report cannot both pass the status check and both write a resolution and audit entry (#2543).
 */
function build(findOneResult: unknown = { id: "r1", status: ReportStatus.PENDING }) {
  const findOne = jest.fn().mockResolvedValue(findOneResult);
  const find = jest.fn().mockResolvedValue([]);
  const save = jest.fn(async (report) => report);
  const repo = { findOne, find, save };
  const manager = { getRepository: jest.fn(() => repo) };
  const reportRepository: any = {
    manager: { transaction: jest.fn(async (work: (m: unknown) => Promise<unknown>) => work(manager)) },
  };
  const moderationService: any = { logAction: jest.fn() };
  const service = new AdminService(
    reportRepository,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    moderationService,
    { findById: jest.fn() } as any,
    { get: jest.fn() } as any,
    { emit: jest.fn() } as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { service, findOne, find, save, moderationService };
}

describe("AdminService report row locking (#2543)", () => {
  it("locks the report row when resolving it", async () => {
    const { service, findOne } = build();
    await service.resolveReport("r1", 7, "ok");
    expect(findOne).toHaveBeenCalledWith({ where: { id: "r1" }, lock: { mode: "pessimistic_write" } });
  });

  it("rejects a second resolution once the first has committed, without a second audit entry", async () => {
    const { service, moderationService } = build({ id: "r1", status: ReportStatus.RESOLVED });
    await expect(service.resolveReport("r1", 8, "late")).rejects.toBeInstanceOf(BadRequestException);
    expect(moderationService.logAction).not.toHaveBeenCalled();
  });

  it("locks the report row when dismissing it", async () => {
    const { service, findOne } = build();
    await service.dismissReport("r1", 7, "not valid");
    expect(findOne).toHaveBeenCalledWith({ where: { id: "r1" }, lock: { mode: "pessimistic_write" } });
  });

  it("locks the candidate rows for bulk resolution", async () => {
    const { service, find } = build();
    await service.bulkResolveReports(["r1", "r2"], 7, "bulk");
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ lock: { mode: "pessimistic_write" } }));
  });
});
