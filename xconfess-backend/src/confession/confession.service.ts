import { decodeSignedCursor, encodeSignedCursor } from '../common/pagination/signed-cursor';
import { toFeedCursorPosition } from '../common/pagination/feed-ordering';
import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  InternalServerErrorException,
  Optional,
  RequestTimeoutException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CursorPaginatedResponseDto,
  PAGINATION,
  applyFeedTieBreakers,
  applyNewestFeedOrder,
  feedKeysetPredicate,
} from '../common/pagination';
import { Brackets } from 'typeorm';
import { AnonymousConfessionRepository } from './repository/confession.repository';
import { CreateConfessionDto } from './dto/create-confession.dto';
import { GetConfessionsByTagDto } from './dto/get-confessions-by-tag.dto';
import { UpdateConfessionDto } from './dto/update-confession.dto';
import { SearchConfessionDto } from './dto/search-confession.dto';
import { GetConfessionsDto, SortOrder } from './dto/get-confessions.dto';
import sanitizeHtml from 'sanitize-html';
import {
  encryptConfession,
  decryptConfession,
  safeDecryptConfession,
  assertEncryptedBeforeSave,
} from '../utils/confession-encryption';
import { ConfessionViewCacheService } from './confession-view-cache.service';
import { Request } from 'express';
import {
  AiModerationService,
  ModerationStatus,
} from '../moderation/ai-moderation.service';
import { ModerationRepositoryService } from '../moderation/moderation-repository.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AnonymousUserService } from '../user/anonymous-user.service';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { AnonymousUser } from '../user/entities/anonymous-user.entity';
import { AnonymousConfession } from './entities/confession.entity';
import { AppLogger } from '../logger/logger.service';
import { maskUserId } from '../utils/mask-user-id';
import { EncryptionService } from '../encryption/encryption.service';
import { ConfessionResponseDto } from './dto/confession-response.dto';
import { StellarService } from '../stellar/stellar.service';
import { ContractService } from '../stellar/contract.service';
import { AnchorConfessionDto } from '../stellar/dto/anchor-confession.dto';
import { CacheService, CACHE_TTL } from '../cache/cache.service';
import { ConfessionCacheKeys } from '../cache/cache-namespace';
import { TagService } from './tag.service';
import { ConfessionTag } from './entities/confession-tag.entity';
import { toWindowBoundaries, TrendingWindow } from '../types/analytics.types';
import { GetUserConfessionsDto } from './dto/get-user-confessions.dto';
import { mapToSlimConfession } from './utils/confession-mapper';
import { AnomalyDetectionService } from '../anomaly/anomaly-detection.service';
import { ConfessionIdempotencyService } from './confession-idempotency.service';
import { IdempotencyScope } from './idempotency-scope';
import { ErrorCode } from '../common/errors/error-codes';
import {
  DEFAULT_SEARCH_QUERY_TIMEOUT_MS,
  classifySearchQueryError,
  isSearchQueryTimeoutError,
  SEARCH_TIMEOUT_MESSAGE,
} from './search-query-timeout';
import { AnalyticsEventService } from '../analytics/analytics-event.service';
import { OperationalMetricsService } from '../observability/operational-metrics.service';
import { FeedTypeLabel } from '../observability/metric-labels';

@Injectable()
export class ConfessionService {
  constructor(
    private readonly confessionRepo: AnonymousConfessionRepository,
    private viewCache: ConfessionViewCacheService,
    private readonly aiModerationService: AiModerationService,
    private readonly moderationRepoService: ModerationRepositoryService,
    private readonly eventEmitter: EventEmitter2,
    private readonly anonymousUserService: AnonymousUserService,
    private readonly logger: AppLogger,
    private encryptionService: EncryptionService,
    private readonly stellarService: StellarService,
    private readonly contractService: ContractService,
    private readonly cacheService: CacheService,
    private readonly tagService: TagService,
    private readonly configService: ConfigService,
    private readonly anomalyDetection: AnomalyDetectionService,
    private readonly idempotencyService: ConfessionIdempotencyService,
    private readonly dataSource: DataSource,
    @Optional()
    private readonly analyticsEventService?: AnalyticsEventService,
    @Optional()
    private readonly operationalMetrics?: OperationalMetricsService,
  ) {}

  /**
   * Time a feed/search query under a fixed, privacy-safe feed type label.
   * Falls back to running the query untouched when metrics are unavailable.
   */
  private observeFeed<T>(
    feedType: FeedTypeLabel,
    run: () => Promise<T>,
  ): Promise<T> {
    return this.operationalMetrics
      ? this.operationalMetrics.observeFeedQuery(feedType, run)
      : run();
  }

  /**
   * Count and time a discovery search under fixed route/outcome labels.
   * Neither the search term nor any result content is ever recorded.
   */
  private observeSearch<T>(
    route: 'search' | 'fulltext_search',
    run: () => Promise<T>,
  ): Promise<T> {
    return this.operationalMetrics
      ? this.operationalMetrics.observeSearchQuery(
          route,
          run,
          classifySearchQueryError,
        )
      : run();
  }

  private get aesKey(): string {
    return this.configService.get<string>('app.confessionAesKey', '');
  }

  private sanitizeMessage(message: string): string {
    return sanitizeHtml(message, {
      allowedTags: [],
      allowedAttributes: {},
      disallowedTagsMode: 'recursiveEscape',
    }).trim();
  }

  async create(
    dto: CreateConfessionDto,
    manager?: EntityManager,
    walletAddress?: string,
    scope?: IdempotencyScope,
  ) {
    // Only use 'message' as canonical field
    const msg = this.sanitizeMessage(dto.message);
    if (!msg) throw new BadRequestException('Invalid confession content');

    // ── Maximum length enforcement at persistence boundary ─────────────────
    const MAX_CONFESSION_LENGTH = 1000;
    if (msg.length > MAX_CONFESSION_LENGTH) {
      throw new BadRequestException(
        `Confession cannot exceed ${MAX_CONFESSION_LENGTH} characters (received ${msg.length})`,
      );
    }

    // ── Idempotency check ─────────────────────────────────────────────────
    if (dto.idempotencyKey) {
      const payloadHash = this.idempotencyService.computePayloadHash({
        message: msg,
        gender: dto.gender ?? null,
        tags: dto.tags ?? null,
        stellarTxHash: dto.stellarTxHash ?? null,
      });

      const idempotencyResult = await this.idempotencyService.check(
        dto.idempotencyKey,
        payloadHash,
        scope,
      );

      if (idempotencyResult.isReplay) {
        // Return the canonical cached response without re-creating anything.
        const cached = idempotencyResult.cachedResponse;
        if (cached) {
          cached.message = decryptConfession(cached.message, this.aesKey);
        }
        return cached;
      }

      // Persist the scoped key (not the raw client key) on the confession so
      // the row-level unique constraint enforces the same scope (Issue #2116).
      // `check()` always returns a record carrying the scoped key; the raw-key
      // fallback only covers test doubles that return a bare record.
      const scopedIdempotencyKey =
        idempotencyResult.record?.idempotencyKey ??
        this.idempotencyService.computeScopedKey?.(dto.idempotencyKey, scope) ??
        dto.idempotencyKey;
      // First occurrence: run creation, then commit idempotency record.
      let savedConfession: AnonymousConfession;
      try {
        savedConfession = await this.executeCreate(
          dto,
          msg,
          manager,
          walletAddress,
          scopedIdempotencyKey,
        );
      } catch (err) {
        await this.idempotencyService.commitFailure(idempotencyResult.record);
        throw err;
      }

      // Store only the confession id: replays re-read the (encrypted) row, so
      // the ledger never needs, and must never hold, plaintext confession text.
      await this.idempotencyService.commitSuccess(
        idempotencyResult.record,
        savedConfession,
        { id: savedConfession.id },
        201,
      );

      // Replays decrypt the stored row, so hand the creator the same plaintext
      // body: every request sharing a key sees one canonical result (#2538).
      savedConfession.message = msg;
      return savedConfession;
    }

    // No idempotency key – run creation directly (legacy / optional path).
    return this.executeCreate(dto, msg, manager, walletAddress);
  }

  /**
   * Core confession creation logic, extracted so it can be called both from
   * the idempotency-guarded path and the legacy (no-key) path.
   */
  private async executeCreate(
    dto: CreateConfessionDto,
    msg: string,
    manager?: EntityManager,
    walletAddress?: string,
    idempotencyKey?: string,
  ): Promise<AnonymousConfession> {
    // Step 0: Validate tags if provided (external call - keep outside transaction)
    let validatedTags: any[] = [];
    if (dto.tags && dto.tags.length > 0) {
      validatedTags = await this.tagService.validateTags(dto.tags);
    }

    // Step 1: Moderate the content BEFORE encryption (external call - keep outside transaction)
    const moderationResult =
      await this.aiModerationService.moderateContent(msg);

    // Step 1.5: Create an AnonymousUser to associate with this confession
    // This is a quick DB write - include in transaction
    // Step 2: Encrypt
    const encryptedMsg = encryptConfession(msg, this.aesKey);
    assertEncryptedBeforeSave(encryptedMsg);

    // Prepare Stellar anchoring data if transaction hash provided
    let stellarData: {
      stellarTxHash?: string;
      stellarHash?: string;
      isAnchored?: boolean;
      anchoredAt?: Date;
    } = {};

    if (dto.stellarTxHash) {
      const anchorData = this.stellarService.processAnchorData(
        msg,
        dto.stellarTxHash,
      );
      if (anchorData) {
        stellarData = {
          stellarTxHash: anchorData.stellarTxHash,
          stellarHash: anchorData.stellarHash,
          isAnchored: true,
          anchoredAt: anchorData.anchoredAt,
        };
      }
    }

    const confessionData = {
      message: encryptedMsg,
      keyVersion: 'v1',
      gender: dto.gender,
      moderationScore: moderationResult.score,
      moderationFlags: moderationResult.flags as any,
      moderationStatus: moderationResult.status as any,
      requiresReview: moderationResult.requiresReview,
      isHidden: moderationResult.status === ModerationStatus.REJECTED,
      moderationDetails: moderationResult.details,
      ...stellarData,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };

    // Keep every database side effect in one transaction. Events and cache
    // invalidation are published only after this transaction commits so a
    // later insert failure cannot leave notifications for a rolled-back row.
    const savedConfession = manager
      ? await this.executeCreateInTransaction(
          manager,
          dto,
          msg,
          walletAddress,
          validatedTags,
          moderationResult,
          confessionData,
        )
      : await this.dataSource.transaction((txManager) =>
          this.executeCreateInTransaction(
            txManager,
            dto,
            msg,
            walletAddress,
            validatedTags,
            moderationResult,
            confessionData,
          ),
        );

    await this.publishConfessionCreated(savedConfession, dto, moderationResult);
    return savedConfession;
  }

  /**
   * Execute confession creation within a transaction.
   * All database writes are atomic - either all commit or all roll back.
   * External calls (moderation, tag validation) are done BEFORE the transaction.
   */
  private async executeCreateInTransaction(
    txManager: EntityManager,
    dto: CreateConfessionDto,
    msg: string,
    walletAddress: string | undefined,
    validatedTags: any[],
    moderationResult: any,
    confessionData: any,
  ): Promise<AnonymousConfession> {
    // Create AnonymousUser within transaction
    const anonymousUser = await txManager
      .getRepository(AnonymousUser)
      .save(txManager.getRepository(AnonymousUser).create());

    // Create confession within transaction
    const confessionRepo = txManager.getRepository(AnonymousConfession);
    const conf = confessionRepo.create({
      ...confessionData,
      anonymousUser,
    });

    const savedConfession = (await confessionRepo.save(
      conf,
    )) as unknown as AnonymousConfession;

    // Create ConfessionTag entries within transaction
    if (validatedTags.length > 0) {
      const confessionTagRepo = txManager.getRepository(ConfessionTag);
      const confessionTags = validatedTags.map((tag) =>
        confessionTagRepo.create({
          confession: savedConfession,
          tag: tag,
        }),
      );
      await confessionTagRepo.save(confessionTags);
    }

    // Log moderation decision within transaction
    await this.moderationRepoService.createLog(
      msg,
      moderationResult,
      savedConfession.id,
      undefined,
      'openai',
      txManager,
    );

    return savedConfession;
  }

  private async publishConfessionCreated(
    confession: AnonymousConfession,
    dto: CreateConfessionDto,
    moderationResult: any,
  ): Promise<void> {
    try {
      await this.invalidateConfessionCache();
    } catch (err) {
      this.logger.warn(
        {
          action: 'confession_cache_invalidation_failed',
          confessionId: confession.id,
          error: err instanceof Error ? err.message : String(err),
        },
        'ConfessionsService',
      );
    }

    this.analyticsEventService
      ?.record({
        eventName: 'confession_created',
        actorId: `anon:${confession.anonymousUser?.id ?? confession.anonymousUserId}`,
        occurredAt: confession.created_at,
        // Keyed by confession id, never the raw client idempotency key: the
        // client key is unscoped (identical keys from different sessions would
        // dedupe each other's events) and must not be persisted in diagnostics.
        // Replays return before this point, so one confession = one event.
        idempotencyKey: `confession_created:${confession.id}`,
        metadata: {
          source: 'confession_service',
          confessionId: confession.id,
        },
      })
      .catch((err) =>
        this.logger.warn(
          {
            action: 'analytics_record_failed',
            eventName: 'confession_created',
            confessionId: confession.id,
            error: err instanceof Error ? err.message : String(err),
          },
          'ConfessionsService',
        ),
      );

    if (moderationResult.status === ModerationStatus.REJECTED) {
      this.eventEmitter.emit('moderation.high-severity', {
        confessionId: confession.id,
        score: moderationResult.score,
        flags: moderationResult.flags,
      });
    }
    if (moderationResult.status === ModerationStatus.FLAGGED) {
      this.eventEmitter.emit('moderation.requires-review', {
        confessionId: confession.id,
        score: moderationResult.score,
        flags: moderationResult.flags,
      });
    }
  }

  async getConfessions(dto: GetConfessionsDto) {
    return this.observeFeed('public', () => this.loadConfessionsFeed(dto));
  }

  private async loadConfessionsFeed(dto: GetConfessionsDto) {
    const limit = dto.limit ?? 10;
    const sort = dto.sort || SortOrder.NEWEST;

    const cacheKey = this.cacheService.buildKey(
      'confessions',
      dto.cursor || 'no-cursor',
      dto.page || 1,
      limit,
      dto.gender || 'all',
      dto.sort || 'recent',
    );

    const cached = await this.cacheService.get<any>(cacheKey);
    if (cached) {
      return cached;
    }

    const qb = this.confessionRepo
      .createQueryBuilder('confession')
      .leftJoin('confession.anonymousUser', 'anonymousUser')
      .leftJoin('anonymousUser.userLinks', 'userLinks')
      .leftJoin('userLinks.user', 'linked_user')
      .andWhere('confession.isDeleted = false')
      .andWhere('confession.isHidden = false')
      .andWhere('confession.moderationStatus IN (:...statuses)', {
        statuses: [ModerationStatus.APPROVED, ModerationStatus.PENDING],
      })
      // Public feed / scheduling: never show drafts; only show scheduled
      // posts once their publishAt has passed. (Previously unfiltered —
      // draft/future-scheduled rows could leak into the public feed.)
      .andWhere("confession.status != 'draft'")
      .andWhere(
        "(confession.status != 'scheduled' OR confession.publishAt <= :now)",
        { now: new Date() },
      )
      // Discoverability: exclude confessions whose author has explicitly
      // opted out via privacy_settings.isDiscoverable = false. Rewritten
      // from a MySQL-only JSON_TYPE(...) clause, which threw a Postgres
      // syntax error on every request that joined a linked user row —
      // the actual cause of the generic 500s referenced in this issue.
      .andWhere(
        new Brackets((sub) => {
          sub
            .where('userLinks.id IS NULL')
            .orWhere('linked_user.privacy_settings IS NULL')
            .orWhere(
              "linked_user.privacy_settings->>'isDiscoverable' IS DISTINCT FROM 'false'",
            );
        }),
      )
      .leftJoinAndSelect('confession.reactions', 'reactions')
      .select([
        'confession.id',
        'confession.message',
        'confession.gender',
        'confession.created_at',
        'confession.view_count',
        'confession.isAnchored',
        'confession.stellarTxHash',
        'confession.moderationStatus',
        'reactions.id',
        'reactions.emoji',
        'reactions.createdAt',
      ]);

    if (dto.gender) {
      qb.andWhere('confession.gender = :gender', { gender: dto.gender });
    }

    const offset = this.applyFeedCursor(qb, sort, dto.cursor, dto.page, limit, this.feedContext(sort, { gender: dto.gender }));

    if (sort === SortOrder.TRENDING) {
      qb.addSelect(
        (sub) =>
          sub
            .select('COUNT(*)')
            .from('reaction', 'r')
            .where('r.confession_id = confession.id'),
        'reaction_count',
      ).orderBy('reaction_count', 'DESC');
      // Deterministic ordering: aggregate counts tie often, so the shared
      // created_at/id tie-breakers are mandatory (Issue #2118).
      applyFeedTieBreakers(qb);
    } else if (sort === SortOrder.MOST_DISCUSSED) {
      qb.addSelect(
        (sub) =>
          sub
            .select('COUNT(*)')
            .from('comments', 'comment_count')
            .where('comment_count."confessionId" = confession.id')
            .andWhere('comment_count."isDeleted" = false'),
        'comment_count',
      ).orderBy('comment_count', 'DESC');
      applyFeedTieBreakers(qb);
    } else {
      applyNewestFeedOrder(qb);
    }

    // Fetch one extra to determine if there's more
    const items = await qb.take(limit + 1).getMany();
    const hasMore = items.length > limit;
    const resultItems = hasMore ? items.slice(0, limit) : items;

    const decryptedItems = resultItems.map((item) => {
      const decrypted = {
        ...item,
        message: decryptConfession(item.message, this.aesKey),
      };
      return mapToSlimConfession(decrypted);
    });

    const response = new CursorPaginatedResponseDto(
      decryptedItems,
      this.buildFeedNextCursor(items, limit, sort, offset, this.feedContext(sort, { gender: dto.gender })),
      hasMore,
      limit,
    );

    await this.cacheService.set(cacheKey, response, CACHE_TTL.CONFESSION_LIST);

    return response;
  }

  async update(id: string, dto: UpdateConfessionDto) {
    const existing = await this.confessionRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!existing) throw new NotFoundException(`Confession ${id} not found`);

    if (dto.message) {
      const sanitized = this.sanitizeMessage(dto.message);
      if (!sanitized) throw new BadRequestException('Invalid content');

      // Re-moderate updated content
      const moderationResult =
        await this.aiModerationService.moderateContent(sanitized);

      dto.message = encryptConfession(sanitized, this.aesKey);
      assertEncryptedBeforeSave(dto.message);
      await this.confessionRepo.update(id, {
        ...dto,
        moderationScore: moderationResult.score,
        moderationFlags: moderationResult.flags as any,
        moderationStatus: moderationResult.status as any,
        requiresReview: moderationResult.requiresReview,
        isHidden: moderationResult.status === ModerationStatus.REJECTED,
        moderationDetails: moderationResult.details,
      });

      // Log the moderation
      await this.moderationRepoService.createLog(
        sanitized,
        moderationResult,
        id,
        undefined,
        'openai',
      );
    } else {
      await this.confessionRepo.update(id, dto);
    }

    await this.invalidateConfessionEntry(id);

    const updated = await this.confessionRepo.findOne({ where: { id } });
    if (updated)
      updated.message = decryptConfession(updated.message, this.aesKey);
    return updated;
  }

  async remove(id: string, deletedBy?: string) {
    const existing = await this.confessionRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!existing) throw new NotFoundException(`Confession ${id} not found`);
    await this.confessionRepo.update(id, {
      isDeleted: true,
      deletedAt: new Date(),
      deletedBy: deletedBy || null,
    });
    await this.invalidateConfessionEntry(id);
    return { message: 'Confession soft-deleted', id };
  }

  /**
   * Restore a soft-deleted confession (admin only).
   */
  async restore(id: string) {
    const existing = await this.confessionRepo.findOne({
      where: { id, isDeleted: true },
    });
    if (!existing)
      throw new NotFoundException(`Soft-deleted confession ${id} not found`);
    await this.confessionRepo.update(id, {
      isDeleted: false,
      deletedAt: null,
      deletedBy: null,
    });
    await this.invalidateConfessionEntry(id);
    return { message: 'Confession restored', id };
  }

  /**
   * List soft-deleted confessions for admin review.
   */
  async getDeletedConfessions(page = 1, limit = 50) {
    const skip = (page - 1) * limit;
    const [data, total] = await this.confessionRepo.findAndCount({
      where: { isDeleted: true },
      // created_at is not unique; id keeps the deleted-confessions feed stable
      // across pages when timestamps tie (Issue #2118).
      order: { created_at: 'DESC', id: 'DESC' },
      skip,
      take: limit,
    });

    return {
      data: data.map((c) => ({
        ...c,
        message: decryptConfession(c.message, this.aesKey),
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Determine whether this query should be sampled for observability.
   * Uses Math.random() against the configured sample rate so that overhead
   * stays bounded under high traffic.
   */
  private shouldSampleSearch(): boolean {
    const rate = this.configService.get<number>('app.searchSampleRate', 0.1);
    return Math.random() < rate;
  }

  /**
   * Emit observability signals after a search call completes.
   * Always warns on slow queries; emits a sampled info log otherwise.
   */
  private emitSearchObservability(opts: {
    durationMs: number;
    rawTerm: string;
    searchType: 'fulltext' | 'hybrid' | 'ilike';
    page: number;
    limit: number;
    resultCount: number;
    sampled: boolean;
  }): void {
    const thresholdMs = this.configService.get<number>(
      'app.searchSlowQueryThresholdMs',
      500,
    );

    this.logger.observeTimer('search.duration_ms', opts.durationMs, {
      searchType: opts.searchType,
    });

    if (opts.durationMs >= thresholdMs) {
      this.logger.logSlowSearch({
        durationMs: opts.durationMs,
        rawTerm: opts.rawTerm,
        searchType: opts.searchType,
        page: opts.page,
        limit: opts.limit,
        resultCount: opts.resultCount,
        thresholdMs,
      });
      return;
    }

    if (opts.sampled) {
      this.logger.logSampledSearch({
        durationMs: opts.durationMs,
        rawTerm: opts.rawTerm,
        searchType: opts.searchType,
        page: opts.page,
        limit: opts.limit,
        resultCount: opts.resultCount,
      });
    }
  }

  async search(dto: SearchConfessionDto) {
    return this.observeFeed('search', () =>
      this.observeSearch('search', () => this.runSearch(dto)),
    );
  }

  private getSearchQueryTimeoutMs(): number {
    const configured = this.configService.get<number>(
      'app.searchQueryTimeoutMs',
    );
    return typeof configured === 'number' && Number.isFinite(configured)
      ? configured
      : DEFAULT_SEARCH_QUERY_TIMEOUT_MS;
  }

  /**
   * Converts a search statement timeout into a generic 408 and logs its
   * duration with the term redacted. Other errors are returned unchanged so
   * the caller rethrows them.
   */
  private mapSearchError(
    err: unknown,
    opts: {
      durationMs: number;
      timeoutMs: number;
      rawTerm: string;
      searchType: 'fulltext' | 'hybrid';
      page: number;
      limit: number;
    },
  ): unknown {
    if (!isSearchQueryTimeoutError(err)) return err;

    this.logger.logSearchTimeout(opts);
    return new RequestTimeoutException({
      code: ErrorCode.SEARCH_TIMEOUT,
      message: SEARCH_TIMEOUT_MESSAGE,
    });
  }

  private async runSearch(dto: SearchConfessionDto) {
    if (!dto.q.trim())
      throw new BadRequestException('Search term cannot be empty');
    const limit =
      typeof dto.limit === 'number' ? dto.limit : Number(dto.limit) || 10;
    const sampled = this.shouldSampleSearch();
    const timeoutMs = this.getSearchQueryTimeoutMs();
    const t0 = Date.now();
    let result;
    try {
      result = await this.confessionRepo.hybridSearch(
        dto.q.trim(),
        dto.page,
        limit,
        dto,
        { timeoutMs },
      );
    } catch (err) {
      throw this.mapSearchError(err, {
        durationMs: Date.now() - t0,
        timeoutMs,
        rawTerm: dto.q,
        searchType: 'hybrid',
        page: dto.page ?? 1,
        limit,
      });
    }
    const durationMs = Date.now() - t0;
    const resultCount = result?.confessions?.length ?? 0;

    this.emitSearchObservability({
      durationMs,
      rawTerm: dto.q,
      searchType: 'hybrid',
      page: dto.page ?? 1,
      limit,
      resultCount,
      sampled,
    });

    const mappedConfessions = (result?.confessions || []).map((item) => {
      const decrypted = {
        ...item,
        message: decryptConfession(item.message, this.aesKey),
      };
      return mapToSlimConfession(decrypted);
    });

    return {
      data: mappedConfessions,
      meta: {
        total: result?.total || 0,
        page: dto.page,
        limit,
        totalPages: Math.ceil((result?.total || 0) / limit),
        searchTerm: dto.q.trim(),
      },
    };
  }

  async fullTextSearch(dto: SearchConfessionDto) {
    return this.observeFeed('fulltext_search', () =>
      this.observeSearch('fulltext_search', () => this.runFullTextSearch(dto)),
    );
  }

  private async runFullTextSearch(dto: SearchConfessionDto) {
    if (!dto.q.trim())
      throw new BadRequestException('Search term cannot be empty');
    const limit =
      typeof dto.limit === 'number' ? dto.limit : Number(dto.limit) || 10;
    const sampled = this.shouldSampleSearch();
    const timeoutMs = this.getSearchQueryTimeoutMs();
    const t0 = Date.now();
    let result;
    try {
      result = await this.confessionRepo.fullTextSearch(
        dto.q.trim(),
        dto.page,
        limit,
        dto,
        { timeoutMs },
      );
    } catch (err) {
      throw this.mapSearchError(err, {
        durationMs: Date.now() - t0,
        timeoutMs,
        rawTerm: dto.q,
        searchType: 'fulltext',
        page: dto.page ?? 1,
        limit,
      });
    }
    const durationMs = Date.now() - t0;
    const resultCount = result?.confessions?.length ?? 0;

    this.emitSearchObservability({
      durationMs,
      rawTerm: dto.q,
      searchType: 'fulltext',
      page: dto.page ?? 1,
      limit,
      resultCount,
      sampled,
    });

    const mappedConfessions = (result?.confessions || []).map((item) => {
      const decrypted = {
        ...item,
        message: decryptConfession(item.message, this.aesKey),
      };
      return mapToSlimConfession(decrypted);
    });

    return {
      data: mappedConfessions,
      meta: {
        total: result?.total || 0,
        page: dto.page,
        limit,
        totalPages: Math.ceil((result?.total || 0) / limit),
        searchTerm: dto.q.trim(),
        searchType: 'fulltext',
      },
    };
  }

  async getConfessionByIdWithViewCount(id: string, req: Request) {
    const singleCacheKey = ConfessionCacheKeys.single(id);

    const cached = await this.cacheService.get<any>(singleCacheKey);
    if (cached) {
      return cached;
    }

    const conf = await this.confessionRepo.findOne({
      where: { id, isDeleted: false, isHidden: false },
      relations: [
        'anonymousUser',
        'anonymousUser.userLinks',
        'anonymousUser.userLinks.user',
        'reactions',
        'reactions.anonymousUser',
      ],
      select: {
        id: true,
        message: true,
        gender: true,
        created_at: true,
        view_count: true,
        moderationStatus: true,
        reactions: {
          id: true,
          emoji: true,
          createdAt: true,
          anonymousUser: {
            id: true,
          },
        },
      },
    });
    if (!conf) throw new NotFoundException('Confession not found');

    const authorUser = conf.anonymousUser?.userLinks?.[0]?.user;
    const hideReactions = authorUser && !authorUser.shouldShowReactions();
    if (hideReactions) {
      conf.reactions = [];
    }

    type AuthenticatedRequest = Request & { user?: { id?: string } };
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.id;
    let userOrIp: string =
      userId ?? String(req.headers['x-forwarded-for'] ?? req.ip);
    if (Array.isArray(userOrIp)) {
      userOrIp = userOrIp[0] ?? req.ip;
    }
    if (!userOrIp) userOrIp = req.ip ?? '';

    if (await this.viewCache.checkAndMarkView(id, userOrIp)) {
      await this.confessionRepo.incrementViewCountAtomically(id);
      const updated = await this.confessionRepo.findOne({
        where: { id },
        relations: [
          'anonymousUser',
          'anonymousUser.userLinks',
          'anonymousUser.userLinks.user',
          'reactions',
          'reactions.anonymousUser',
        ],
      });
      if (updated) {
        const updatedAuthor = updated.anonymousUser?.userLinks?.[0]?.user;
        if (updatedAuthor && !updatedAuthor.shouldShowReactions()) {
          updated.reactions = [];
        }
        updated.message = decryptConfession(updated.message, this.aesKey);
      }
      await this.cacheService.set(
        singleCacheKey,
        updated,
        CACHE_TTL.CONFESSION_SINGLE,
      );
      return updated;
    }

    conf.message = decryptConfession(conf.message, this.aesKey);
    await this.cacheService.set(
      singleCacheKey,
      conf,
      CACHE_TTL.CONFESSION_SINGLE,
    );
    return conf;
  }

  async getTrendingConfessions(window: string = '24h') {
    return this.observeFeed('trending', () =>
      this.loadTrendingConfessions(window),
    );
  }

  private async loadTrendingConfessions(window: string) {
    let days: number;
    switch (window) {
      case '7d':
        days = TrendingWindow.WEEK;
        break;
      case '30d':
        days = TrendingWindow.MONTH;
        break;
      case 'all':
        days = 365 * 10;
        break;
      default:
        days = TrendingWindow.DAY;
    }

    const { startAt, endAt } = toWindowBoundaries(days);
    const rawConfs = await this.confessionRepo.findTrending(20, startAt, endAt);

    // Apply anomaly/bot detection adjustment to reduce bot-inflated scores
    const confs = rawConfs as any[];
    const adjusted = await Promise.all(
      confs.map(async (item) => {
        const adjustment = await this.anomalyDetection.getAdjustmentFactor(
          item.id,
        );
        return { item, adjustment };
      }),
    );

    // Sort by adjusted score: raw trending_score * anomaly adjustment
    adjusted.sort((a, b) => {
      const scoreA = Number(a.item.trending_score) || 0;
      const scoreB = Number(b.item.trending_score) || 0;
      return scoreB * b.adjustment - scoreA * a.adjustment;
    });

    const mapped = adjusted.map(({ item }) => {
      const decrypted = {
        ...item,
        message: decryptConfession(item.message, this.aesKey),
      };
      return mapToSlimConfession(decrypted);
    });

    return { data: mapped, window };
  }

  async updateModerationStatus(
    confessionId: string,
    status: ModerationStatus,
    moderatorId: string,
    notes?: string,
  ) {
    const confession = await this.confessionRepo.findOne({
      where: { id: confessionId },
    });

    if (!confession) {
      throw new NotFoundException('Confession not found');
    }

    confession.moderationStatus = status as any;
    confession.isHidden = status === ModerationStatus.REJECTED;
    confession.requiresReview = false;

    const updated = await this.confessionRepo.save(confession);
    await this.invalidateConfessionEntry(confessionId);

    const logs =
      await this.moderationRepoService.getLogsByConfession(confessionId);
    if (logs.length > 0) {
      await this.moderationRepoService.updateReview(
        logs[0].id,
        status,
        moderatorId,
        notes,
      );
    }

    return updated;
  }

  async getFlaggedConfessions(page = 1, limit = 50) {
    const skip = (page - 1) * limit;
    const [data, total] = await this.confessionRepo.findAndCount({
      where: [
        { requiresReview: true, isDeleted: false },
        { moderationStatus: ModerationStatus.FLAGGED as any, isDeleted: false },
      ],
      // id is the unique tie-breaker: flagged confessions created in the same
      // second always appear in a stable order across pages (Issue #2138).
      order: { created_at: 'DESC', id: 'DESC' },
      skip,
      take: limit,
    });

    return { data, total, page, limit };
  }

  async createConfession(userId: string, data: any) {
    // Option 1: Use the logger's built-in method
    this.logger.logWithUser(
      'Creating confession',
      userId,
      'ConfessionsService',
    );

    try {
      // Your logic here
      const confession = await this.saveConfession(data);

      this.logger.logWithUser(
        'Confession created successfully',
        userId,
        'ConfessionsService',
      );

      return confession;
    } catch (error: any) {
      // Option 2: Use maskUserId helper for custom messages
      this.logger.error(
        `Failed to create confession for ${maskUserId(userId)}: ${error.message}`,
        error.stack,
        'ConfessionsService',
      );
      throw error;
    }
  }

  async getUserConfessions(userId: number, dto: GetUserConfessionsDto) {
    this.logger.log(
      {
        action: 'fetch_user_confessions',
        userId: maskUserId(userId.toString()),
      },
      'ConfessionsService',
    );

    const anonIds = await this.anonymousUserService.getAnonIdsForUser(userId);

    if (anonIds.length === 0) {
      return new CursorPaginatedResponseDto([], null, false, dto.limit || 10);
    }

    const limit = dto.limit ?? 10;
    const sort = dto.sort || SortOrder.NEWEST;

    const queryBuilder = this.confessionRepo
      .createQueryBuilder('confession')
      .where('confession.anonymousUserId IN (:...anonIds)', { anonIds })
      .andWhere('confession.isDeleted = false');

    if (dto.gender) {
      queryBuilder.andWhere('confession.gender = :gender', {
        gender: dto.gender,
      });
    }

    if (dto.status) {
      queryBuilder.andWhere('confession.moderationStatus = :status', {
        status: dto.status,
      });
    }

    const offset = this.applyFeedCursor(
      queryBuilder,
      sort,
      dto.cursor,
      dto.page,
      limit,
      this.feedContext(sort, { gender: dto.gender, status: dto.status }),
    );

    if (sort === SortOrder.TRENDING) {
      queryBuilder
        .addSelect(
          (sub) =>
            sub
              .select('COUNT(*)')
              .from('reaction', 'r')
              .where('r.confession_id = confession.id'),
          'reaction_count',
        )
        .orderBy('reaction_count', 'DESC');
      applyFeedTieBreakers(queryBuilder);
    } else if (sort === SortOrder.MOST_DISCUSSED) {
      queryBuilder
        .addSelect(
          (sub) =>
            sub
              .select('COUNT(*)')
              .from('comments', 'comment_count')
              .where('comment_count."confessionId" = confession.id')
              .andWhere('comment_count."isDeleted" = false'),
          'comment_count',
        )
        .orderBy('comment_count', 'DESC');
      applyFeedTieBreakers(queryBuilder);
    } else {
      applyNewestFeedOrder(queryBuilder);
    }

    const items = await queryBuilder.take(limit + 1).getMany();
    const hasMore = items.length > limit;
    const resultItems = hasMore ? items.slice(0, limit) : items;

    const decryptedItems = resultItems.map((item) => ({
      ...item,
      message: decryptConfession(item.message, this.aesKey),
    }));

    return new CursorPaginatedResponseDto(
      decryptedItems,
      this.buildFeedNextCursor(items, limit, sort, offset, this.feedContext(sort, { gender: dto.gender, status: dto.status })),
      hasMore,
      limit,
    );
  }

  /**
   * Applies the feed cursor and returns the row offset of this page.
   * NEWEST uses a keyset (created_at, id) cursor. Aggregate sorts (trending,
   * most discussed) order by computed counts, so their cursor carries an
   * offset instead. `page` is a fallback for clients without a cursor.
   */
  private applyFeedCursor(
    qb: { andWhere: (...args: any[]) => unknown; skip: (n: number) => unknown },
    sort: SortOrder,
    cursor: string | undefined,
    page: number | undefined,
    limit: number,
    context: string,
  ): number {
    // A cursor is honoured only if this server issued it for this exact sort and filters, and it
    // has not expired. Anything else is ignored, so the feed starts from the first page (#2553).
    const parsed = decodeSignedCursor<{
      id: string;
      created_at?: string;
      offset?: number;
    }>(cursor, context);

    if (sort === SortOrder.NEWEST && parsed?.created_at) {
      // Row comparison lets Postgres seek idx_confessions_feed_keyset directly.
      // The predicate is derived from the same ordering constants the query
      // uses, so page and cursor pagination can never diverge (Issue #2118).
      const keyset = feedKeysetPredicate({
        id: String(parsed.id),
        created_at: parsed.created_at,
      });
      qb.andWhere(keyset.sql, keyset.params);
      return 0;
    }

    const offset =
      sort !== SortOrder.NEWEST &&
      Number.isInteger(parsed?.offset) &&
      parsed!.offset! >= 0
        ? parsed!.offset!
        : page && page > 1
          ? (page - 1) * limit
          : 0;
    if (offset > 0) qb.skip(offset);
    return offset;
  }

  /**
   * The filter context a feed cursor is bound to (#2553). A cursor issued for one sort or
   * filter set cannot be replayed against another.
   */
  private feedContext(sort: SortOrder, filters: { gender?: string; status?: string }): string {
    return JSON.stringify({ feed: "confessions", sort, gender: filters.gender ?? null, status: filters.status ?? null });
  }

  /** Builds nextCursor from a limit+1 probe; null means the feed is exhausted. */
  private buildFeedNextCursor(
    items: { id: string; created_at: Date }[],
    limit: number,
    sort: SortOrder,
    offset: number,
    context: string,
  ): string | null {
    if (items.length <= limit) return null;
    const lastItem = items[limit - 1];
    return sort === SortOrder.NEWEST
      ? encodeSignedCursor(toFeedCursorPosition({ id: lastItem.id, created_at: lastItem.created_at }), context)
      : encodeSignedCursor({ id: lastItem.id, offset: offset + limit }, context);
  }

  // Private methods (examples)
  private async saveConfession(data: any) {
    // Implementation
    return data;
  }

  private async findByUser(_userId: string) {
    // Legacy method - redirecting to the new implementation
    // Note: This matches the old signature but doesn't support pagination/filtering.
    // It's better to use getUserConfessions directly.
    return [];
  }

  async findAll(): Promise<ConfessionResponseDto[]> {
    try {
      const confessions = await this.confessionRepo.find({
        where: { isDeleted: false },
        order: { created_at: 'DESC', id: 'DESC' },
      });

      // Decrypt all confessions and convert to DTO
      return confessions.map((confession) => this.toResponseDto(confession));
    } catch (error: any) {
      this.logger.error(
        'Failed to fetch confessions',
        error.stack,
        'ConfessionsService',
      );
      throw error;
    }
  }

  async findOne(id: string): Promise<ConfessionResponseDto> {
    try {
      const confession = await this.confessionRepo.findOne({
        where: { id, isDeleted: false },
      });

      if (!confession) {
        throw new NotFoundException(`Confession with ID ${id} not found`);
      }

      return this.toResponseDto(confession);
    } catch (error: any) {
      if (error instanceof NotFoundException) {
        throw error;
      }

      this.logger.error(
        'Failed to fetch confession',
        error.stack,
        'ConfessionsService',
      );
      throw error;
    }
  }

  /**
   * Anchor an existing confession on Stellar blockchain
   */
  async anchorConfession(id: string, dto: AnchorConfessionDto) {
    const confession = await this.confessionRepo.findOne({
      where: { id, isDeleted: false },
    });

    if (!confession) {
      throw new NotFoundException(`Confession ${id} not found`);
    }

    if (confession.isAnchored) {
      throw new BadRequestException(
        'Confession is already anchored on Stellar',
      );
    }

    // A stellarTxHash without isAnchored means a prior submission is pending
    // on-chain. If the same tx hash is provided, return the existing pending
    // state (idempotent replay). If a different tx hash is provided, allow
    // the update to enable safe retry after a stale/failed anchor.
    if (confession.stellarTxHash && !confession.isAnchored) {
      if (confession.stellarTxHash === dto.stellarTxHash) {
        this.logger.log({
          event: 'anchor_replay',
          confessionId: confession.id,
          stellarTxHash: confession.stellarTxHash,
        });

        return {
          confessionId: confession.id,
          stellarTxHash: confession.stellarTxHash,
          stellarHash: confession.stellarHash,
          isAnchored: false,
          anchorPending: true,
          message:
            'An anchor submission is already pending for this confession. Wait for it to confirm or fail before retrying.',
          stellarExplorerUrl: this.stellarService.getExplorerUrl(
            confession.stellarTxHash,
          ),
        };
      }

      // Different tx hash provided — this is a retry. Log and continue.
      this.logger.log({
        event: 'anchor_retry_replace',
        confessionId: confession.id,
        previousTxHash: confession.stellarTxHash,
        newTxHash: dto.stellarTxHash,
      });
    }

    if (!this.stellarService.isValidTxHash(dto.stellarTxHash)) {
      throw new BadRequestException('Invalid Stellar transaction hash format');
    }

    // Decrypt confession to generate hash
    const decryptedMessage = decryptConfession(confession.message, this.aesKey);
    const anchorData = this.stellarService.processAnchorData(
      decryptedMessage,
      dto.stellarTxHash,
    );

    if (!anchorData) {
      throw new BadRequestException('Failed to process anchoring data');
    }

    // Persist as pending: the transaction hash is recorded but isAnchored stays
    // false until verifyStellarAnchor confirms the chain result.
    try {
      await this.confessionRepo.update(id, {
        stellarTxHash: anchorData.stellarTxHash,
        stellarHash: anchorData.stellarHash,
      });
    } catch (error) {
      if ((error as any)?.code === '23505') {
        throw new ConflictException(
          'Duplicate Stellar transaction hash detected for this confession.',
        );
      }
      throw error;
    }

    await this.cacheService.del(ConfessionCacheKeys.single(id));

    const updated = await this.confessionRepo.findOne({ where: { id } });
    if (updated) {
      updated.message = decryptConfession(updated.message, this.aesKey);
    }

    return {
      ...updated,
      anchorPending: true,
      stellarExplorerUrl: this.stellarService.getExplorerUrl(dto.stellarTxHash),
    };
  }

  /**
   * Verify if a confession is anchored on Stellar
   */
  async verifyStellarAnchor(id: string) {
    const confession = await this.confessionRepo.findOne({
      where: { id, isDeleted: false },
    });

    if (!confession) {
      throw new NotFoundException(`Confession ${id} not found`);
    }

    // Not yet submitted to Stellar at all
    if (!confession.stellarTxHash) {
      return {
        isAnchored: false,
        anchorPending: false,
        message: 'Confession is not anchored on Stellar',
      };
    }

    let txSucceeded = false;
    try {
      txSucceeded = await this.stellarService.verifyTransaction(
        confession.stellarTxHash,
      );
    } catch (error) {
      if ((error as any)?.name === 'StellarRpcUnavailableException' || (error as any)?.code === 'SERVICE_UNAVAILABLE') {
        this.logger.warn(
          `Stellar RPC unavailable while verifying anchor for confession ${confession.id}; treating as pending`,
        );
        return {
          isAnchored: confession.isAnchored,
          anchorPending: !confession.isAnchored,
          isVerified: false,
          stellarTxHash: confession.stellarTxHash,
          stellarHash: confession.stellarHash,
          anchoredAt: confession.anchoredAt,
          stellarExplorerUrl: this.stellarService.getExplorerUrl(
            confession.stellarTxHash,
          ),
          message:
            'Anchor verification is temporarily unavailable due to Stellar RPC issues. Please retry shortly.',
        };
      }
      throw error;
    }

    // A successful transaction alone does not prove *this* confession was
    // anchored — the reported tx hash could belong to an unrelated or stale
    // submission. Confirm the contract's on-chain state actually holds the
    // locally-computed hash before trusting the anchor.
    const payloadMatches =
      txSucceeded &&
      !!confession.stellarHash &&
      (await this.contractService.verifyConfession(confession.stellarHash)) !==
        null;

    if (txSucceeded && !payloadMatches) {
      this.logger.warn(
        `Anchor hash mismatch for confession ${confession.id}: transaction ${confession.stellarTxHash} succeeded on-chain but does not anchor the expected confession hash`,
      );
    }

    const isVerified = payloadMatches;

    // Pending anchor confirmed on-chain: promote to fully anchored
    if (!confession.isAnchored && isVerified) {
      const now = new Date();
      await this.confessionRepo.update(confession.id, {
        isAnchored: true,
        anchoredAt: now,
      });
      confession.isAnchored = true;
      confession.anchoredAt = now;
      await this.cacheService.del(ConfessionCacheKeys.single(id));
    }

    return {
      isAnchored: confession.isAnchored,
      anchorPending: !confession.isAnchored,
      isVerified,
      stellarTxHash: confession.stellarTxHash,
      stellarHash: confession.stellarHash,
      anchoredAt: confession.anchoredAt,
      stellarExplorerUrl: this.stellarService.getExplorerUrl(
        confession.stellarTxHash,
      ),
    };
  }

  private toResponseDto(
    confession: AnonymousConfession,
  ): ConfessionResponseDto {
    const decryptedMessage = decryptConfession(confession.message, this.aesKey);

    return new ConfessionResponseDto({
      id: String(confession.id),
      message: String(decryptedMessage),
      createdAt: confession.created_at,
      updatedAt: confession.created_at,
    });
  }

  private async invalidateConfessionCache() {
    await this.cacheService.delPattern(ConfessionCacheKeys.listPrefix);
  }

  /**
   * Evicts the cached single-confession entry and every cached listing, since
   * any feed or tag page may include the confession. Call after any write that
   * changes content, visibility, moderation status, or deletion state.
   */
  private async invalidateConfessionEntry(confessionId: string) {
    await this.cacheService.del(ConfessionCacheKeys.single(confessionId));
    await this.invalidateConfessionCache();
  }

  /**
   * Get confessions filtered by tag with pagination
   */
  /**
   * Get confessions filtered by tag with pagination
   */
  async getConfessionsByTag(tagName: string, dto: GetConfessionsByTagDto) {
    return this.observeFeed('tag', () =>
      this.loadConfessionsByTag(tagName, dto),
    );
  }

  private async loadConfessionsByTag(
    tagName: string,
    dto: GetConfessionsByTagDto,
  ) {
    const page = dto.page ?? 1;
    const limit = dto.limit ?? 10;

    if (
      limit < PAGINATION.MIN_LIMIT ||
      limit > PAGINATION.MAX_LIMIT ||
      !Number.isInteger(limit)
    ) {
      throw new BadRequestException(
        `limit must be between ${PAGINATION.MIN_LIMIT} and ${PAGINATION.MAX_LIMIT}`,
      );
    }

    // Validate that the tag exists
    const tag = await this.tagService.getTagByName(tagName);
    if (!tag) {
      throw new NotFoundException(`Tag '${tagName}' not found`);
    }

    const cursor = dto.cursor;
    const cacheKey = this.cacheService.buildKey(
      'confessions',
      'tag',
      tagName,
      cursor || `page_${page}`,
      limit,
      dto.sort || 'newest',
    );

    const cached = await this.cacheService.get<any>(cacheKey);
    if (cached) {
      return cached;
    }

    const { confessions, nextCursor, hasMore } =
      await this.confessionRepo.findByTag(tagName, page, limit, cursor);

    const decryptedItems = confessions.map((item) => {
      const decrypted = {
        ...item,
        message: decryptConfession(item.message, this.aesKey),
      };
      return mapToSlimConfession(decrypted);
    });

    const result = new CursorPaginatedResponseDto(
      decryptedItems,
      nextCursor || null,
      hasMore,
      limit,
    );

    await this.cacheService.set(cacheKey, result, CACHE_TTL.CONFESSION_LIST);

    return result;
  }

  /**
   * Get all available tags
   */
  async getAllTags() {
    return this.tagService.getAllTags();
  }

  /**
   * Soft-delete a confession owned by a user.
   * Issue #1929: Deleted confessions disappear from public feeds but keep
   * audit/moderation records and related reactions/comments intact.
   */
  async deleteConfession(
    confessionId: string,
    userId: string,
  ): Promise<{ success: boolean; deleted: boolean }> {
    const confession = await this.confessionRepo.findOne({
      where: { id: confessionId },
    });

    if (!confession) {
      throw new NotFoundException('Confession not found');
    }

    const now = new Date();
    await this.confessionRepo.update(
      { id: confessionId },
      {
        isDeleted: true,
        deletedAt: now,
        deletedBy: userId,
      },
    );

    await this.invalidateConfessionEntry(confessionId);

    return {
      success: true,
      deleted: true,
    };
  }

  /**
   * Restore a soft-deleted confession.
   * Issue #1929: Restore allows reversing accidental deletions.
   */
  async restoreConfession(
    confessionId: string,
  ): Promise<{ success: boolean; restored: boolean }> {
    const confession = await this.confessionRepo.findOne({
      where: { id: confessionId },
    });

    if (!confession) {
      throw new NotFoundException('Confession not found');
    }

    await this.confessionRepo.update(
      { id: confessionId },
      {
        isDeleted: false,
        deletedAt: null,
        deletedBy: null,
      },
    );

    await this.invalidateConfessionEntry(confessionId);

    return {
      success: true,
      restored: true,
    };
  }
}
