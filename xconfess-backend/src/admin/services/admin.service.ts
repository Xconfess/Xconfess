import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { randomUUID } from "crypto";
import { ErrorUtils } from "../../common/errors/error-utils";
import { EntityManager, In, Repository, LessThan } from "typeorm";
import { Report, ReportStatus, ReportType } from "../entities/report.entity";
import { AnonymousConfession } from "../../confession/entities/confession.entity";
import { User, UserRole } from "../../user/entities/user.entity";
import { ModerationService } from "./moderation.service";
import { ModerationTemplateService } from "../../comment/moderation-template.service";
import { AuditActionType } from "../../audit-log/audit-log.entity";
import { Request } from "express";
import { decryptConfession } from "../../utils/confession-encryption";
import { EventEmitter2 } from "@nestjs/event-emitter";
import {
  USER_ROLE_CHANGED_EVENT,
  UserRoleChangedEvent,
} from "../realtime/user-role-changed.event";
import { UserAnonymousUser } from "../../user/entities/user-anonymous-link.entity";
import { ConfigService } from "@nestjs/config";
import { Tip } from "../../tipping/entities/tip.entity";
import { AuditLogService } from "../../audit-log/audit-log.service";
import { JobManagementService } from "../../notifications/services/job-management.service";
import { LockoutService } from "../../auth/lockout.service";
import {
  CursorPaginatedResponseDto,
  PAGINATION,
  decodeCursor,
  encodeCursor,
} from "../../common/pagination";

export interface BulkResolveOutcome {
  id: string;
  outcome: "resolved" | "skipped" | "not_found";
  previousStatus?: ReportStatus;
}

export interface BulkResolveResult {
  /** Links every audit entry written for this one operator action. */
  operationId: string;
  /** True when this call replayed an operation that had already run. */
  replayed: boolean;
  /** Distinct report IDs in the request. */
  requested: number;
  resolved: number;
  skipped: number;
  notFound: number;
  outcomes: BulkResolveOutcome[];
}

/** Keyset position of a report in the admin queue (see getReportsCursor). */
export interface ReportQueueCursor {
  id: string;
  /** Millisecond ISO timestamp; the only position field in older cursors. */
  createdAt?: string;
  /** Exact `created_at` as text from PostgreSQL (microsecond precision). */
  ts?: string;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// `timestamp` or `timestamptz` text output, e.g. 2026-01-02 03:04:05.123456+00
const PG_TIMESTAMP_TEXT =
  /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2}){0,2})?$/;

export const INVALID_REPORT_CURSOR_MESSAGE =
  "cursor must be a valid opaque pagination token.";

/**
 * Decode an admin report queue cursor. Absent → undefined (first page).
 * Anything else that is not a well-formed position throws 400: silently
 * restarting from the first page would hand the moderator duplicates.
 * The message never echoes the cursor back.
 */
export function parseReportQueueCursor(
  cursor?: string,
): ReportQueueCursor | undefined {
  if (cursor === undefined || cursor === null || cursor === "") return undefined;
  const decoded = decodeCursor<ReportQueueCursor>(cursor);
  const valid =
    decoded !== undefined &&
    typeof decoded.id === "string" &&
    UUID_PATTERN.test(decoded.id) &&
    (typeof decoded.ts === "string"
      ? PG_TIMESTAMP_TEXT.test(decoded.ts)
      : typeof decoded.createdAt === "string" &&
        Number.isFinite(Date.parse(decoded.createdAt)));
  if (!valid) throw new BadRequestException(INVALID_REPORT_CURSOR_MESSAGE);
  return {
    id: decoded.id,
    createdAt: decoded.createdAt,
    ts: decoded.ts,
  };
}

/**
 * Page size for the report queue: integers within [MIN_LIMIT, MAX_LIMIT];
 * anything else falls back to the default. The page is fetched with one
 * extra row, so `limit = MAX_LIMIT` still reports `hasMore` correctly.
 */
export function normalizeReportQueueLimit(limit: unknown): number {
  const value = Number(limit);
  if (!Number.isInteger(value) || value < PAGINATION.MIN_LIMIT) {
    return PAGINATION.DEFAULT_LIMIT;
  }
  return Math.min(value, PAGINATION.MAX_LIMIT);
}

/** Persisted in each bulk audit entry's metadata. */
interface BulkAuditMetadata {
  action: "bulk_resolve";
  operationId: string;
  index: number;
  operationSize: number;
  outcome: BulkResolveOutcome["outcome"];
  previousStatus: ReportStatus | null;
  resolvedAt: string | null;
}

function summarize(
  operationId: string,
  replayed: boolean,
  outcomes: BulkResolveOutcome[],
): BulkResolveResult {
  const count = (o: BulkResolveOutcome["outcome"]) =>
    outcomes.filter((x) => x.outcome === o).length;
  return {
    operationId,
    replayed,
    requested: outcomes.length,
    resolved: count("resolved"),
    skipped: count("skipped"),
    notFound: count("not_found"),
    outcomes,
  };
}

type UserSortField = "createdAt" | "username" | "role" | "status";
type SortOrder = "ASC" | "DESC";

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  private safeDecryptConfessionMessage(message: string): string {
    try {
      return decryptConfession(message, this.aesKey);
    } catch (e) {
      this.logger.warn(
        `Failed to decrypt confession message (returning raw). Reason: ${
          e instanceof Error ? e.message : "unknown"
        }`,
      );
      return message;
    }
  }

  constructor(
    @InjectRepository(Report)
    private readonly reportRepository: Repository<Report>,
    @InjectRepository(AnonymousConfession)
    private readonly confessionRepository: Repository<AnonymousConfession>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(UserAnonymousUser)
    private readonly userAnonRepository: Repository<UserAnonymousUser>,
    @InjectRepository(Tip)
    private readonly tipRepository: Repository<Tip>,
    private readonly moderationService: ModerationService,
    private readonly moderationTemplateService: ModerationTemplateService,
    private readonly configService: ConfigService,
    private readonly eventEmitter: EventEmitter2,
    private readonly auditLogService: AuditLogService,
    private readonly jobManagementService: JobManagementService,
    private readonly lockoutService: LockoutService,
  ) {}

  private get aesKey(): string {
    return this.configService.get<string>("app.confessionAesKey", "");
  }

  private async runInModerationTransaction<T>(
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    return this.reportRepository.manager.transaction(work);
  }

  // Reports
  async getReports(
    status?: ReportStatus,
    type?: ReportType,
    startDate?: Date,
    endDate?: Date,
    limit = 50,
    offset = 0,
  ) {
    const query = this.reportRepository
      .createQueryBuilder("report")
      .leftJoinAndSelect("report.confession", "confession")
      .leftJoinAndSelect("report.reporter", "reporter")
      .leftJoinAndSelect("report.resolver", "resolver")
      .orderBy("report.createdAt", "DESC")
      .take(limit)
      .skip(offset);

    if (status) {
      query.andWhere("report.status = :status", { status });
    }

    if (type) {
      query.andWhere("report.type = :type", { type });
    }

    if (startDate) {
      query.andWhere("report.createdAt >= :startDate", { startDate });
    }

    if (endDate) {
      query.andWhere("report.createdAt <= :endDate", { endDate });
    }

    const [reports, total] = await query.getManyAndCount();
    const mapped = reports.map((r) => {
      if (r.confession?.message) {
        r.confession.message = this.safeDecryptConfessionMessage(
          r.confession.message,
        );
      }
      return r;
    });
    return [mapped, total] as const;
  }

  async getReportById(id: string): Promise<Report> {
    const report = await this.reportRepository.findOne({
      where: { id },
      relations: ["confession", "reporter", "resolver"],
    });

    if (!report) {
      throw new NotFoundException("Report not found");
    }

    if (report.confession?.message) {
      report.confession.message = this.safeDecryptConfessionMessage(
        report.confession.message,
      );
    }
    return report;
  }

  async resolveReport(
    id: string,
    adminId: number,
    resolutionNotes: string | null,
    templateId?: number | null,
    request?: Request,
  ): Promise<Report> {
    const templateUsed = templateId
      ? await this.moderationTemplateService
          .findById(templateId)
          .catch(() => null)
      : null;

    const saved = await this.runInModerationTransaction(async (manager) => {
      const reportRepo = manager.getRepository(Report);
      // Row lock: concurrent resolutions queue here, so the second one sees RESOLVED and fails
      // instead of writing a second state change and audit entry.
      const report = await reportRepo.findOne({
        where: { id },
        lock: { mode: "pessimistic_write" },
      });

      if (!report) {
        throw new NotFoundException("Report not found");
      }

      if (report.status === ReportStatus.RESOLVED) {
        throw new BadRequestException("Report already resolved");
      }

      report.status = ReportStatus.RESOLVED;
      report.resolvedBy = adminId;
      report.resolvedAt = new Date();
      report.resolutionNotes = resolutionNotes;
      report.templateId = templateId ?? null;

      const updated = await reportRepo.save(report);

      await this.moderationService.logAction(
        adminId,
        AuditActionType.REPORT_RESOLVED,
        "report",
        id,
        {
          reportType: report.type,
          confessionId: report.confessionId,
          templateId,
          templateName: templateUsed?.name ?? null,
        },
        resolutionNotes,
        request,
        manager,
      );

      return updated;
    });

    this.eventEmitter.emit("report.updated", saved);

    return saved;
  }

  async dismissReport(
    id: string,
    adminId: number,
    notes: string | null,
    request?: Request,
  ): Promise<Report> {
    const saved = await this.runInModerationTransaction(async (manager) => {
      const reportRepo = manager.getRepository(Report);
      const report = await reportRepo.findOne({
        where: { id },
        lock: { mode: "pessimistic_write" },
      });

      if (!report) {
        throw new NotFoundException("Report not found");
      }

      if (report.status === ReportStatus.DISMISSED) {
        throw new BadRequestException("Report already dismissed");
      }

      report.status = ReportStatus.DISMISSED;
      report.resolvedBy = adminId;
      report.resolvedAt = new Date();
      report.resolutionNotes = notes;

      const updated = await reportRepo.save(report);

      await this.moderationService.logAction(
        adminId,
        AuditActionType.REPORT_DISMISSED,
        "report",
        id,
        { reportType: report.type },
        notes,
        request,
        manager,
      );

      return updated;
    });

    this.eventEmitter.emit("report.updated", saved);

    return saved;
  }

  /**
   * Resolve several reports as one operator action (#2535).
   *
   * - Every per-report audit entry carries the same `operationId` (plus its
   *   position and the operation size), so the action is traceable as a unit
   *   while each report keeps its own outcome.
   * - Partial results are explicit: each report is `resolved`, `skipped`
   *   (not pending; `previousStatus` says why) or `not_found`. State changes
   *   and audit entries commit together, so there is no half-applied state.
   * - Retries: a caller that supplies `operationId` and retries gets the
   *   original outcomes back (`replayed: true`) with no state change, audit
   *   entry or realtime event. Reusing the ID for a different admin, report
   *   list or notes is a 409. A transaction-scoped advisory lock on the ID
   *   serialises concurrent retries. Without a supplied ID, the row locks and
   *   the pending-only rule still stop a retry from resolving anything twice.
   */
  async bulkResolveReports(
    ids: string[],
    adminId: number,
    notes: string | null,
    request?: Request,
    operationId?: string,
  ): Promise<BulkResolveResult> {
    // A report listed twice is one report, with one outcome and one entry.
    const uniqueIds = [...new Set(ids)];
    const opId = operationId ?? randomUUID();

    const result = await this.runInModerationTransaction(async (manager) => {
      if (operationId) {
        const replay = await this.findBulkOperation(
          manager,
          opId,
          adminId,
          uniqueIds,
          notes,
        );
        if (replay) {
          return { toPublish: [] as Report[], summary: summarize(opId, true, replay) };
        }
      }

      const reportRepo = manager.getRepository(Report);

      // Fetch all requested reports in one query (any status)
      const found = await reportRepo.find({
        where: { id: In(uniqueIds) },
        lock: { mode: "pessimistic_write" },
      });

      const foundById = new Map(found.map((r) => [r.id, r]));

      const outcomes: BulkResolveOutcome[] = [];
      const toSave: Report[] = [];
      const now = new Date();

      for (const id of uniqueIds) {
        const report = foundById.get(id);

        if (!report) {
          outcomes.push({ id, outcome: "not_found" });
          continue;
        }

        if (report.status !== ReportStatus.PENDING) {
          outcomes.push({
            id,
            outcome: "skipped",
            previousStatus: report.status,
          });
          continue;
        }

        const before = report.status;
        report.status = ReportStatus.RESOLVED;
        report.resolvedBy = adminId;
        report.resolvedAt = now;
        report.resolutionNotes = notes;
        toSave.push(report);
        outcomes.push({ id, outcome: "resolved", previousStatus: before });
      }

      if (toSave.length > 0) {
        for (const report of toSave) {
          report.version = (report.version || 0) + 1;
        }
        await reportRepo.save(toSave);
      }

      // One audit entry per report, all linked by the operation ID, so every
      // report is individually attributable and the batch is one action.
      for (const [index, item] of outcomes.entries()) {
        const metadata: BulkAuditMetadata = {
          action: "bulk_resolve",
          operationId: opId,
          index,
          operationSize: outcomes.length,
          outcome: item.outcome,
          previousStatus: item.previousStatus ?? null,
          resolvedAt: item.outcome === "resolved" ? now.toISOString() : null,
        };
        await this.moderationService.logAction(
          adminId,
          AuditActionType.BULK_ACTION,
          "report",
          item.id,
          metadata,
          notes,
          request,
          manager,
        );
      }

      return { toPublish: toSave, summary: summarize(opId, false, outcomes) };
    });

    if (result.toPublish.length > 0) {
      this.eventEmitter.emit("reports.bulk.updated", result.toPublish);
    }

    return result.summary;
  }

  /**
   * Load a previously recorded bulk operation, or null if the ID is unused.
   * Takes a transaction-scoped advisory lock on the ID first, so a concurrent
   * retry waits for the original to commit and then replays it.
   */
  private async findBulkOperation(
    manager: EntityManager,
    operationId: string,
    adminId: number,
    ids: string[],
    notes: string | null,
  ): Promise<BulkResolveOutcome[] | null> {
    await manager.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      `bulk_resolve:${operationId}`,
    ]);
    const rows: Array<{
      entity_id: string;
      admin_id: number | null;
      notes: string | null;
      metadata: Partial<BulkAuditMetadata> | null;
    }> = await manager.query(
      `SELECT "entity_id", "admin_id", "notes", "metadata"
         FROM "audit_logs"
        WHERE "action" = $1 AND "metadata"->>'operationId' = $2
        ORDER BY ("metadata"->>'index')::int ASC`,
      [AuditActionType.BULK_ACTION, operationId],
    );
    if (rows.length === 0) return null;

    const sameRequest =
      rows.every((r) => r.admin_id === adminId) &&
      rows.length === ids.length &&
      rows.every((r, i) => r.entity_id === ids[i]) &&
      rows.every((r) => (r.notes ?? null) === (notes ?? null));
    if (!sameRequest) {
      throw ErrorUtils.operationConflict(
        "bulk_resolve_reports",
        "OPERATION_ID_REUSE",
        {
          message:
            "operationId was already used for a different bulk resolution request.",
          canRetry: false,
          retryWith: "a new operationId",
        },
      );
    }

    return rows.map((r) => ({
      id: r.entity_id,
      outcome: r.metadata?.outcome ?? "not_found",
      ...(r.metadata?.previousStatus
        ? { previousStatus: r.metadata.previousStatus }
        : {}),
    }));
  }

  // Confessions
  async deleteConfession(
    id: string,
    adminId: number,
    reason: string | null,
    request?: Request,
  ): Promise<void> {
    await this.runInModerationTransaction(async (manager) => {
      const confessionRepo = manager.getRepository(AnonymousConfession);
      const confession = await confessionRepo.findOne({
        where: { id },
      });

      if (!confession) {
        throw new NotFoundException("Confession not found");
      }

      confession.isDeleted = true;
      await confessionRepo.save(confession);

      await this.moderationService.logAction(
        adminId,
        AuditActionType.CONFESSION_DELETED,
        "confession",
        id,
        { reason },
        reason,
        request,
        manager,
      );
    });
  }

  async hideConfession(
    id: string,
    adminId: number,
    reason: string | null,
    request?: Request,
  ): Promise<AnonymousConfession> {
    return this.runInModerationTransaction(async (manager) => {
      const confessionRepo = manager.getRepository(AnonymousConfession);
      const confession = await confessionRepo.findOne({
        where: { id },
      });

      if (!confession) {
        throw new NotFoundException("Confession not found");
      }

      confession.isHidden = true;
      const saved = await confessionRepo.save(confession);

      await this.moderationService.logAction(
        adminId,
        AuditActionType.CONFESSION_HIDDEN,
        "confession",
        id,
        { reason },
        reason,
        request,
        manager,
      );

      return saved;
    });
  }

  async unhideConfession(
    id: string,
    adminId: number,
    request?: Request,
  ): Promise<AnonymousConfession> {
    return this.runInModerationTransaction(async (manager) => {
      const confessionRepo = manager.getRepository(AnonymousConfession);
      const confession = await confessionRepo.findOne({
        where: { id },
      });

      if (!confession) {
        throw new NotFoundException("Confession not found");
      }

      confession.isHidden = false;
      const saved = await confessionRepo.save(confession);

      await this.moderationService.logAction(
        adminId,
        AuditActionType.CONFESSION_UNHIDDEN,
        "confession",
        id,
        null,
        null,
        request,
        manager,
      );

      return saved;
    });
  }

  // Users

  async unlockAccount(email: string): Promise<void> {
    await this.lockoutService.clearLockout(email);
    this.logger.log(`Admin unlocked account: ${email}`);
  }

  async banUser(
    userId: number,
    adminId: number,
    reason: string | null,
    request?: Request,
    durationDays: number | null = null,
  ): Promise<User> {
    return this.runInModerationTransaction(async (manager) => {
      const userRepo = manager.getRepository(User);
      const user = await userRepo.findOne({ where: { id: userId } });

      if (!user) {
        throw new NotFoundException("User not found");
      }

      if (!user.is_active) {
        throw new BadRequestException("User is already banned");
      }

      user.is_active = false;
      const saved = await userRepo.save(user);
      const bannedUntil = durationDays
        ? new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000)
        : null;

      await this.moderationService.logAction(
        adminId,
        AuditActionType.USER_BANNED,
        "user",
        userId.toString(),
        {
          reason,
          durationDays,
          bannedUntil: bannedUntil?.toISOString() ?? null,
        },
        reason,
        request,
        manager,
      );

      return saved;
    });
  }

  async updateUserRole(
    userId: number,
    role: UserRole,
    adminId: number,
    reason?: string,
    request?: Request,
  ): Promise<User> {
    if (!Object.values(UserRole).includes(role)) {
      await this.logRoleChangeDenied(adminId, userId, role, "invalid_role", reason, request);
      throw new BadRequestException("Invalid role");
    }

    if (userId === adminId) {
      await this.logRoleChangeDenied(adminId, userId, role, "self_escalation", reason, request);
      await this.logSecurityEvent(adminId, "ROLE_SELF_ESCALATION_BLOCKED", {
        targetUserId: userId,
        attemptedRole: role,
        reason: reason || null,
      }, request);
      throw new ForbiddenException("Self-escalation is not permitted");
    }

    // Assigned inside the transaction callback; the cast keeps TS from
    // narrowing it to `null` at the post-commit check below.
    let roleChange = null as UserRoleChangedEvent | null;

    const result = await this.runInModerationTransaction(async (manager) => {
      const userRepo = manager.getRepository(User);
      const user = await userRepo.findOne({ where: { id: userId } });

      if (!user) {
        throw new NotFoundException("User not found");
      }

      const previousRole = user.role || UserRole.USER;
      if (previousRole === role) {
        return user;
      }

      if (role === UserRole.ADMIN && previousRole !== UserRole.ADMIN) {
        if (!user.is_active) {
          await this.logRoleChangeDenied(
            adminId,
            userId,
            role,
            "target_banned",
            reason,
            request,
            manager,
          );
          throw new BadRequestException("Cannot grant admin to a banned user");
        }
      }

      user.role = role;
      const saved = await userRepo.save(user);
      const action =
        role === UserRole.ADMIN
          ? AuditActionType.USER_ADMIN_GRANTED
          : previousRole === UserRole.ADMIN
            ? AuditActionType.USER_ADMIN_REVOKED
            : AuditActionType.MODERATION_OVERRIDE;

      await this.moderationService.logAction(
        adminId,
        action,
        "user",
        userId.toString(),
        {
          previousRole,
          newRole: role,
          targetUserId: userId,
          actorId: adminId,
          reason: reason || null,
          requestId: (request as any)?.requestId || null,
        },
        reason || `Role changed from ${previousRole} to ${role}`,
        request,
        manager,
      );

      roleChange = { userId, previousRole, newRole: role };
      return saved;
    });

    // Emit only after the transaction has committed so realtime listeners
    // (e.g. AdminGateway) never act on a role change that was rolled back.
    if (roleChange) {
      this.eventEmitter.emit(USER_ROLE_CHANGED_EVENT, roleChange);
    }

    return result;
  }

  /**
   * Records a denied privileged role change with a consistent shape:
   * actor, action, target, attempted role, outcome and reason. Sensitive
   * fields (passwords, tokens, confession content) are never included.
   */
  private async logRoleChangeDenied(
    adminId: number,
    targetUserId: number,
    attemptedRole: UserRole,
    denialReason: string,
    reason?: string,
    request?: Request,
    manager?: EntityManager,
  ): Promise<void> {
    try {
      await this.moderationService.logAction(
        adminId,
        AuditActionType.ROLE_CHANGE_DENIED,
        "user",
        targetUserId.toString(),
        {
          actorId: adminId,
          targetUserId,
          attemptedRole,
          outcome: "denied",
          denialReason,
          reason: reason || null,
          requestId: (request as any)?.requestId || null,
          ipAddress: request?.ip || null,
        },
        `Denied role change to ${attemptedRole} for user ${targetUserId}`,
        request,
        manager,
      );
    } catch (error) {
      this.logger.warn(`Failed to audit denied role change: ${String(error)}`);
    }
  }

  private async logSecurityEvent(
    adminId: number,
    eventType: string,
    metadata: Record<string, any>,
    request?: Request,
  ): Promise<void> {
    try {
      await this.moderationService.logAction(
        adminId,
        AuditActionType.MODERATION_ESCALATION,
        "user",
        metadata.targetUserId?.toString() || null,
        {
          eventType,
          ...metadata,
          requestId: (request as any)?.requestId || null,
          ipAddress: request?.ip || null,
        },
        `Security event: ${eventType}`,
        request,
      );
    } catch {
      this.logger.warn(`Failed to log security event: ${eventType}`);
    }
  }

  async unbanUser(
    userId: number,
    adminId: number,
    request?: Request,
  ): Promise<User> {
    return this.runInModerationTransaction(async (manager) => {
      const userRepo = manager.getRepository(User);
      const user = await userRepo.findOne({ where: { id: userId } });

      if (!user) {
        throw new NotFoundException("User not found");
      }

      if (user.is_active) {
        throw new BadRequestException("User is not banned");
      }

      user.is_active = true;
      const saved = await userRepo.save(user);

      await this.moderationService.logAction(
        adminId,
        AuditActionType.USER_UNBANNED,
        "user",
        userId.toString(),
        null,
        null,
        request,
        manager,
      );

      return saved;
    });
  }

  async searchUsers(
    query: string,
    limit = 50,
    offset = 0,
    sortBy: UserSortField = "createdAt",
    sortOrder: SortOrder = "DESC",
  ): Promise<[User[], number]> {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const safeOffset = Math.max(offset, 0);
    const sortColumns: Record<UserSortField, string> = {
      createdAt: "user.createdAt",
      username: "user.username",
      role: "user.role",
      status: "user.is_active",
    };
    const sortColumn = sortColumns[sortBy] ?? sortColumns.createdAt;
    const direction = sortOrder === "ASC" ? "ASC" : "DESC";
    const qb = this.userRepository
      .createQueryBuilder("user")
      .orderBy(sortColumn, direction)
      .take(safeLimit)
      .skip(safeOffset);

    const trimmed = query.trim();
    if (trimmed) {
      qb.where("user.username ILIKE :query", {
        query: `%${trimmed}%`,
      }).orWhere("user.emailHash = :hash", {
        hash: trimmed,
      });
    }

    return qb.getManyAndCount();
  }

  async getUserHistory(userId: number) {
    const user = await this.userRepository.findOne({
      where: { id: userId },
      relations: [],
    });

    if (!user) {
      throw new NotFoundException("User not found");
    }

    // Get reports created by this user
    const reports = await this.reportRepository.find({
      where: { reporterId: userId },
      relations: ["confession"],
      order: { createdAt: "DESC" },
      take: 100,
    });
    for (const r of reports) {
      if (r.confession?.message) {
        r.confession.message = this.safeDecryptConfessionMessage(
          r.confession.message,
        );
      }
    }

    // Confessions are linked to AnonymousUser. We map User -> AnonymousUser sessions.
    const links = await this.userAnonRepository.find({
      where: { userId },
      order: { createdAt: "DESC" },
      take: 200,
    });

    const anonIds = Array.from(new Set(links.map((l) => l.anonymousUserId)));
    const confessions = anonIds.length
      ? await this.confessionRepository
          .createQueryBuilder("confession")
          .leftJoin("confession.anonymousUser", "anon")
          .where("anon.id IN (:...anonIds)", { anonIds })
          .orderBy("confession.created_at", "DESC")
          .take(200)
          .getMany()
      : [];

    // Decrypt confession messages for admin visibility
    for (const conf of confessions) {
      if (conf.message) {
        conf.message = this.safeDecryptConfessionMessage(conf.message);
      }
    }

    let reportsReceived = 0;
    if (anonIds.length) {
      try {
        reportsReceived = await this.reportRepository
          .createQueryBuilder("report")
          .leftJoin("report.confession", "confession")
          .leftJoin("confession.anonymousUser", "anon")
          .where("anon.id IN (:...anonIds)", { anonIds })
          .getCount();
      } catch (error) {
        this.logger.warn(
          `Failed to count reports received for user ${userId}: ${
            error instanceof Error ? error.message : "unknown"
          }`,
        );
      }
    }

    const activityTimeline = [
      ...confessions.slice(0, 20).map((confession: any) => ({
        id: confession.id,
        type: "confession",
        label: "Published confession",
        createdAt: confession.created_at || confession.createdAt,
        summary: confession.message,
      })),
      ...reports.slice(0, 20).map((report: any) => ({
        id: report.id,
        type: "report",
        label: "Submitted report",
        createdAt: report.createdAt,
        summary: report.reason || report.type,
      })),
    ]
      .filter((entry) => entry.createdAt)
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )
      .slice(0, 30);

    return {
      user: {
        id: user.id,
        username: user.username,
        role: user.role || UserRole.USER,
        isAdmin: user.role === UserRole.ADMIN,
        is_active: user.is_active,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      },
      summary: {
        confessionCount: confessions.length,
        reportsFiled: reports.length,
        reportsReceived,
      },
      confessions,
      reports,
      activityTimeline,
      note: anonIds.length
        ? "Confessions derived from user session mappings (user_anonymous_users)"
        : "No anonymous session mappings found for this user yet",
    };
  }

  // Operator anchor & tip lookup (Issue #778)
  async lookupAnchorAndTip(params: {
    txHash?: string;
    confessionId?: string;
  }): Promise<{
    anchor: {
      confessionId: string | null;
      stellarTxHash: string | null;
      stellarHash: string | null;
      isAnchored: boolean;
      anchoredAt: Date | null;
    } | null;
    tips: {
      id: string;
      txId: string;
      amount: number;
      senderAddress: string | null;
      verificationStatus: string;
      verifiedAt: Date | null;
      createdAt: Date;
    }[];
  }> {
    const { txHash, confessionId } = params;

    if (!txHash && !confessionId) {
      throw new BadRequestException(
        "At least one of txHash or confessionId is required",
      );
    }

    let confession: AnonymousConfession | null = null;
    let tips: Tip[] = [];

    if (txHash) {
      // Look up confession by stellar tx hash
      confession = await this.confessionRepository.findOne({
        where: { stellarTxHash: txHash },
        select: [
          "id",
          "stellarTxHash",
          "stellarHash",
          "isAnchored",
          "anchoredAt",
        ] as any,
      });

      // Also look for a tip by tx ID
      const tip = await this.tipRepository.findOne({
        where: { txId: txHash },
      });
      if (tip) tips = [tip];
    }

    if (confessionId) {
      if (!confession) {
        confession = await this.confessionRepository.findOne({
          where: { id: confessionId },
          select: [
            "id",
            "stellarTxHash",
            "stellarHash",
            "isAnchored",
            "anchoredAt",
          ] as any,
        });
      }

      // Fetch all tips for this confession
      if (tips.length === 0) {
        tips = await this.tipRepository.find({
          where: { confessionId },
          order: { createdAt: "DESC" },
        });
      }
    }

    return {
      anchor: confession
        ? {
            confessionId: confession.id,
            stellarTxHash: confession.stellarTxHash ?? null,
            stellarHash: confession.stellarHash ?? null,
            isAnchored: confession.isAnchored ?? false,
            anchoredAt: confession.anchoredAt ?? null,
          }
        : null,
      tips: tips.map((t) => ({
        id: t.id,
        txId: t.txId,
        amount: Number(t.amount),
        senderAddress: t.senderAddress,
        verificationStatus: t.verificationStatus,
        verifiedAt: t.verifiedAt,
        createdAt: t.createdAt,
      })),
    };
  }

  /**
   * Admin report queue, newest first, with keyset (cursor) pagination.
   *
   * Ordering and cursor semantics (see ADMIN_API_DOCUMENTATION.md):
   *  - Order is `createdAt DESC, id DESC`. Both keys are immutable, and `id`
   *    is unique, so the order is total and never changes when a report's
   *    status changes.
   *  - The cursor holds the position of the last row returned: its id and its
   *    exact database timestamp (`ts`, full microsecond precision). The next
   *    page starts strictly after that position, so a report is never returned
   *    twice in one walk, whatever happens to other rows in between.
   *  - With a `status` filter, a report resolved or dismissed before its page
   *    is read leaves the queue and is not returned. Reports that keep matching
   *    the filter for the whole walk are returned exactly once.
   *  - Reports created after the walk started sort before the cursor and show
   *    up on the next walk from the first page.
   *  - A malformed cursor is rejected with 400 rather than restarting at the
   *    first page (which would return duplicates).
   */
  async getReportsCursor(
    status?: ReportStatus,
    type?: ReportType,
    startDate?: Date,
    endDate?: Date,
    limit: number = PAGINATION.DEFAULT_LIMIT,
    cursor?: string,
  ): Promise<CursorPaginatedResponseDto<Report>> {
    const position = parseReportQueueCursor(cursor);
    const pageSize = normalizeReportQueueLimit(limit);

    const query = this.reportRepository
      .createQueryBuilder("report")
      .leftJoinAndSelect("report.confession", "confession")
      .leftJoinAndSelect("report.reporter", "reporter")
      .leftJoinAndSelect("report.resolver", "resolver")
      .orderBy("report.createdAt", "DESC")
      .addOrderBy("report.id", "DESC")
      // One extra row tells us whether another page exists.
      .take(pageSize + 1);

    if (position?.ts) {
      // Exact position: the timestamp text the database itself produced, so no
      // precision is lost and rows sharing the cursor's millisecond are kept.
      query.andWhere("(report.createdAt, report.id) < (:cursorTs, :cursorId)", {
        cursorTs: position.ts,
        cursorId: position.id,
      });
    } else if (position) {
      // Cursors issued before `ts` existed carry a millisecond ISO timestamp.
      query.andWhere(
        "(report.createdAt < :cursorDate OR (report.createdAt = :cursorDate AND report.id < :cursorId))",
        {
          cursorDate: new Date(position.createdAt as string),
          cursorId: position.id,
        },
      );
    }

    if (status) {
      query.andWhere("report.status = :status", { status });
    }
    if (type) {
      query.andWhere("report.type = :type", { type });
    }
    if (startDate) {
      query.andWhere("report.createdAt >= :startDate", { startDate });
    }
    if (endDate) {
      query.andWhere("report.createdAt <= :endDate", { endDate });
    }

    const reports = await query.getMany();
    const hasMore = reports.length > pageSize;
    if (hasMore) reports.pop();

    const mapped = reports.map((r) => {
      if (r.confession?.message) {
        r.confession.message = this.safeDecryptConfessionMessage(
          r.confession.message,
        );
      }
      return r;
    });

    let nextCursor: string | null = null;
    if (hasMore && reports.length > 0) {
      const last = reports[reports.length - 1];
      // JS Dates stop at milliseconds; read the stored value as text instead.
      const exact = await this.reportRepository
        .createQueryBuilder("report")
        .select("CAST(report.createdAt AS text)", "ts")
        .where("report.id = :id", { id: last.id })
        .getRawOne<{ ts: string }>();
      nextCursor = encodeCursor({
        id: last.id,
        createdAt: last.createdAt.toISOString(),
        ...(exact?.ts ? { ts: exact.ts } : {}),
      });
    }

    return new CursorPaginatedResponseDto(mapped, nextCursor, hasMore, pageSize);
  }

  async searchUsersCursor(
    query: string,
    limit = 20,
    cursor?: string,
  ): Promise<CursorPaginatedResponseDto<User>> {
    const parsedCursor = decodeCursor<{ id: number; createdAt: string }>(
      cursor,
    );
    const take = Math.min(limit + 1, PAGINATION.MAX_LIMIT);

    const qb = this.userRepository
      .createQueryBuilder("user")
      .where("user.username ILIKE :query", { query: `%${query}%` })
      .orderBy("user.createdAt", "DESC")
      .addOrderBy("user.id", "DESC")
      .take(take);

    if (parsedCursor) {
      qb.andWhere(
        "(user.createdAt < :cursorDate OR (user.createdAt = :cursorDate AND user.id < :cursorId))",
        {
          cursorDate: new Date(parsedCursor.createdAt),
          cursorId: parsedCursor.id,
        },
      );
    }

    const users = await qb.getMany();
    const hasMore = users.length > limit;
    if (hasMore) users.pop();

    const nextCursor =
      hasMore && users.length > 0
        ? encodeCursor({
            id: users[users.length - 1].id,
            createdAt: users[users.length - 1].createdAt.toISOString(),
          })
        : null;

    return new CursorPaginatedResponseDto(users, nextCursor, hasMore, limit);
  }

  async getReportStats(): Promise<{
    pendingCount: number;
    oldestUnresolvedAge: number | null;
    resolvedTodayCount: number;
  }> {
    const pendingCount = await this.reportRepository.count({
      where: { status: ReportStatus.PENDING },
    });

    const oldestPending = await this.reportRepository.findOne({
      where: { status: ReportStatus.PENDING },
      order: { createdAt: "ASC" },
    });

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const resolvedToday = await this.reportRepository
      .createQueryBuilder("report")
      .where("report.status = :status", { status: ReportStatus.RESOLVED })
      .andWhere("report.resolvedAt >= :todayStart", { todayStart })
      .getCount();

    return {
      pendingCount,
      oldestUnresolvedAge: oldestPending
        ? Math.floor((Date.now() - oldestPending.createdAt.getTime()) / 1000)
        : null,
      resolvedTodayCount: resolvedToday,
    };
  }

  // Analytics
  async getAnalytics(startDate?: Date, endDate?: Date) {
    const start = startDate || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const end = endDate || new Date();

    // Total counts
    const totalUsers = await this.userRepository.count();
    const totalConfessions = await this.confessionRepository.count();
    const totalReports = await this.reportRepository.count();

    // Active users (last 30 days)
    const activeUsers = await this.userRepository
      .createQueryBuilder("user")
      .where("user.updatedAt >= :start", { start })
      .getCount();

    // Reports by status
    const reportsByStatus = await this.reportRepository
      .createQueryBuilder("report")
      .select("report.status", "status")
      .addSelect("COUNT(*)", "count")
      .where("report.createdAt >= :start", { start })
      .andWhere("report.createdAt <= :end", { end })
      .groupBy("report.status")
      .getRawMany();

    // Reports by type
    const reportsByType = await this.reportRepository
      .createQueryBuilder("report")
      .select("report.type", "type")
      .addSelect("COUNT(*)", "count")
      .where("report.createdAt >= :start", { start })
      .andWhere("report.createdAt <= :end", { end })
      .groupBy("report.type")
      .getRawMany();

    // Confessions over time (daily)
    const confessionsOverTime = await this.confessionRepository
      .createQueryBuilder("confession")
      .select("DATE_TRUNC('day', confession.created_at)", "date")
      .addSelect("COUNT(*)", "count")
      .where("confession.created_at >= :start", { start })
      .andWhere("confession.created_at <= :end", { end })
      .groupBy("DATE_TRUNC('day', confession.created_at)")
      .orderBy("date", "ASC")
      .getRawMany();

    // Banned users
    const bannedUsers = await this.userRepository.count({
      where: { is_active: false },
    });

    // Hidden confessions
    const hiddenConfessions = await this.confessionRepository.count({
      where: { isHidden: true },
    });

    // Deleted confessions
    const deletedConfessions = await this.confessionRepository.count({
      where: { isDeleted: true },
    });

    return {
      overview: {
        totalUsers,
        activeUsers,
        totalConfessions,
        totalReports,
        bannedUsers,
        hiddenConfessions,
        deletedConfessions,
      },
      reports: {
        byStatus: reportsByStatus,
        byType: reportsByType,
      },
      trends: {
        confessionsOverTime,
      },
      period: {
        start,
        end,
      },
    };
  }

  async getObservability(startDate?: Date, endDate?: Date) {
    const [auditStats, diagnostics] = await Promise.all([
      this.auditLogService.getStatistics(startDate, endDate),
      this.jobManagementService.getDiagnostics(),
    ]);

    return {
      audit: {
        totalLogs: auditStats.totalLogs,
        actionTypeCounts: auditStats.actionTypeCounts,
      },
      notifications: {
        main: diagnostics.main,
        dlq: diagnostics.dlq,
      },
      generatedAt: new Date().toISOString(),
    };
  }
}
