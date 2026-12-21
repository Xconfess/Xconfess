import {
  Controller,
  Post,
  Get,
  Put,
  Delete,
  Param,
  Body,
  Req,
  UseGuards,
  BadRequestException,
  ConflictException,
  GoneException,
  Inject,
  NotFoundException,
  Query,
  Res,
} from '@nestjs/common';
import type { Readable } from 'stream';
import { ATTACHMENT_STORAGE, AttachmentStorage, ObjectNotFoundError } from './attachment-storage';
import { contentDispositionFor, issueDownloadToken, safeContentType, verifyDownloadToken } from './attachment-download';
import { ApiTags, ApiOperation, ApiParam, ApiResponse } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AnonymousUserService } from '../user/anonymous-user.service';
import { AttachmentCleanupService } from './attachment-cleanup.service';
import { AttachmentIntegrityService } from './attachment-integrity.service';
import { AttachmentValidationService } from './attachment-validation.service';
import { AttachmentRepository } from './repository/attachment.repository';
import { AttachmentStatus } from './entities/attachment.entity';
import { AttachmentResponseDto } from './dto/attachment-response.dto';
import { CreateAttachmentDto, CompleteAttachmentDto, AssociateAttachmentDto } from './dto/attachment.dto';

@ApiTags('Attachments')
@Controller('attachments')
@UseGuards(JwtAuthGuard)
export class AttachmentController {
  constructor(
    private readonly cleanupService: AttachmentCleanupService,
    private readonly attachmentRepository: AttachmentRepository,
    private readonly integrityService: AttachmentIntegrityService,
    private readonly validationService: AttachmentValidationService,
    private readonly anonymousUserService: AnonymousUserService,
    @Inject(ATTACHMENT_STORAGE) private readonly storage: AttachmentStorage,
  ) {}

  /**
   * POST /attachments
   * Create a new attachment record for an upload.
   */
  @Post()
  @ApiOperation({ summary: 'Create attachment record for upload' })
  @ApiResponse({ status: 201, description: 'Attachment record created' })
  async createAttachment(@Body() dto: CreateAttachmentDto, @Req() req: any) {
    // Issue #2123: centralised attachment validation runs before any
    // storage-adjacent record is touched. Rejections are raised as
    // BadRequestException with a structured body that names the offending
    // field and never includes the client-supplied objectKey, so storage
    // layout cannot be probed through error leakage.
    this.validationService.validateCreate(dto);

    // The owner is always derived from the authenticated user, never taken from the DTO, so a
    // client cannot create or complete a reservation under another person's identity (#2550).
    const anonymousUserId = await this.getUserAnonymousId(req.user.id);

    const attachment = await this.cleanupService.createAttachment({
      ...dto,
      anonymousUserId,
    });

    return attachment;
  }

  /**
   * PUT /attachments/:id/complete
   */
  @Put(':id/complete')
  @ApiOperation({ summary: 'Mark attachment as completed' })
  @ApiParam({ name: 'id', description: 'Attachment UUID' })
  @ApiResponse({ status: 200, description: 'Attachment marked as completed' })
  @ApiResponse({ status: 404, description: 'Attachment not found' })
  async completeAttachment(@Param('id') id: string, @Body() dto: CompleteAttachmentDto, @Req() req: any) {
    const ownerAnonymousId = await this.getUserAnonymousId(req.user.id);
    const decision = await this.cleanupService.completeReservation(id, {
      ownerAnonymousId,
      checksum: dto.checksum,
      now: new Date(),
    });

    switch (decision.kind) {
      case 'not_found':
        return { success: false, error: 'Attachment not found' };
      case 'complete':
      case 'already_completed':
        return { success: true };
      case 'checksum_conflict':
        throw new ConflictException('Attachment was already completed with a different checksum');
      case 'checksum_mismatch':
        throw new BadRequestException('Checksum does not match the reserved upload');
      case 'expired':
        throw new GoneException('Upload reservation expired; start the upload again');
      case 'wrong_state':
        throw new ConflictException(`Attachment cannot be completed from status ${decision.status}`);
    }
  }

  /**
   * PUT /attachments/:id/associate
   */
  @Put(':id/associate')
  @ApiOperation({ summary: 'Associate attachment with confession or message' })
  @ApiParam({ name: 'id', description: 'Attachment UUID' })
  @ApiResponse({ status: 200, description: 'Attachment associated successfully' })
  @ApiResponse({ status: 404, description: 'Attachment not found' })
  async associateAttachment(@Param('id') id: string, @Body() dto: AssociateAttachmentDto) {
    const attachment = await this.attachmentRepository.findById(id);
    if (!attachment) {
      return { success: false, error: 'Attachment not found' };
    }

    await this.cleanupService.associateAttachment(id, {
      confessionId: dto.confessionId,
      messageId: dto.messageId,
    });

    return { success: true };
  }

  /**
   * GET /attachments/:id/download-link
   * Issues a short-lived download link to the owner of a completed attachment (#2551).
   * Anyone else gets the same 404 as for a missing attachment.
   */
  @Get(':id/download-link')
  @ApiOperation({ summary: 'Issue a short-lived download link for an attachment' })
  @ApiParam({ name: 'id', description: 'Attachment UUID' })
  @ApiResponse({ status: 404, description: 'Attachment not found for this user' })
  async downloadLink(@Param('id') id: string, @Req() req: any) {
    const owner = await this.getUserAnonymousId(req.user.id);
    const attachment = await this.attachmentRepository.findById(id);
    if (!this.isDownloadable(attachment, owner)) {
      throw new NotFoundException('Attachment not found');
    }
    const { token, expiresAt } = issueDownloadToken(id, owner);
    return { url: `/attachments/${id}/download?token=${encodeURIComponent(token)}`, expiresAt };
  }

  /**
   * GET /attachments/:id/download?token=...
   * Streams the attachment to its owner. The request needs the JWT, a fresh link issued for this
   * attachment and this owner, and current ownership. Headers come from the stored record only, and
   * the filename cannot change their structure (#2551, #2552).
   */
  @Get(':id/download')
  @ApiOperation({ summary: 'Download an attachment with a short-lived link' })
  @ApiParam({ name: 'id', description: 'Attachment UUID' })
  @ApiResponse({ status: 404, description: 'Attachment not found for this user or link' })
  async download(
    @Param('id') id: string,
    @Query('token') token: string | undefined,
    @Req() req: any,
    @Res() res: any,
  ) {
    const owner = await this.getUserAnonymousId(req.user.id);
    const attachment = await this.attachmentRepository.findById(id);
    if (!this.isDownloadable(attachment, owner) || !verifyDownloadToken(token, id, owner)) {
      throw new NotFoundException('Attachment not found');
    }

    let body: Readable;
    try {
      body = await this.storage.readObject(attachment!.objectKey);
    } catch (err) {
      if (err instanceof ObjectNotFoundError) throw new NotFoundException('Attachment content is unavailable');
      throw err;
    }

    res.set({
      'Content-Type': safeContentType(attachment!.mimeType),
      'Content-Disposition': contentDispositionFor(attachment!.originalName),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    body.on('error', () => res.destroy());
    body.pipe(res);
  }

  /** Only a completed attachment owned by this caller can be downloaded. */
  private isDownloadable(attachment: { anonymousUserId: string | null; status: AttachmentStatus } | null, owner: string): boolean {
    return (
      attachment !== null &&
      attachment.anonymousUserId !== null &&
      attachment.anonymousUserId === owner &&
      attachment.status === AttachmentStatus.COMPLETED
    );
  }

  /**
   * GET /attachments/:id
   * Returns attachment details only to the owner, with storage
   * identifiers stripped and record consistency verified. (#2019)
   */
  @Get(':id')
  @ApiOperation({ summary: 'Get attachment details' })
  @ApiParam({ name: 'id', description: 'Attachment UUID' })
  @ApiResponse({ status: 200, description: 'Attachment details', type: AttachmentResponseDto })
  @ApiResponse({ status: 404, description: 'Attachment unavailable' })
  async getAttachment(@Param('id') id: string, @Req() req: any): Promise<AttachmentResponseDto> {
    const attachment = await this.attachmentRepository.findById(id);
    const ownedAnonymousIds = await this.anonymousUserService.getAnonIdsForUser(req.user.id);
    return this.integrityService.assertServableAndSanitize(attachment, ownedAnonymousIds);
  }

  /**
   * DELETE /attachments/:id
   */
  @Delete(':id')
  @ApiOperation({ summary: 'Delete attachment if not referenced' })
  @ApiParam({ name: 'id', description: 'Attachment UUID' })
  @ApiResponse({ status: 200, description: 'Attachment deleted' })
  @ApiResponse({ status: 404, description: 'Attachment not found' })
  @ApiResponse({ status: 409, description: 'Attachment is still referenced' })
  async deleteAttachment(@Param('id') id: string) {
    const result = await this.cleanupService.cleanupAttachment(id);
    return result;
  }

  /**
   * POST /attachments/cleanup
   */
  @Post('cleanup')
  @ApiOperation({ summary: 'Trigger attachment cleanup job' })
  @ApiResponse({ status: 200, description: 'Cleanup completed' })
  async triggerCleanup() {
    const result = await this.cleanupService.runCleanup();
    return result;
  }

  /**
   * GET /attachments/stats
   */
  @Get('stats')
  @ApiOperation({ summary: 'Get attachment statistics' })
  @ApiResponse({ status: 200, description: 'Attachment statistics' })
  async getStats() {
    const statuses = Object.values(AttachmentStatus);
    const stats: Record<string, number> = {};

    for (const status of statuses) {
      const count = await this.attachmentRepository.find({ where: { status } });
      stats[status] = count.length;
    }

    const total = Object.values(stats).reduce((a, b) => a + b, 0);
    return { total, byStatus: stats };
  }

  private async getUserAnonymousId(userId: number): Promise<string> {
    // Placeholder — see KNOWN LIMITATION note on createAttachment above.
    return `user-${userId}`;
  }
}
