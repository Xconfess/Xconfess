import {
  IsBoolean,
  IsEnum,
  IsISO8601,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { ModerationStatus } from '../ai-moderation.service';

export class TransitionModerationDto {
  @IsEnum(ModerationStatus)
  nextState: ModerationStatus;

  @IsString()
  @MinLength(3, {
    message: 'A reason is required for every moderation transition.',
  })
  @MaxLength(2000)
  reason: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;

  /**
   * Issue #2554: the moderation state the moderator acted on. When it no
   * longer matches the stored state the request is rejected with 409.
   */
  @ApiPropertyOptional({
    enum: ModerationStatus,
    description:
      'State the moderator acted on. A mismatch with the stored state returns 409 (stale_version).',
  })
  @IsOptional()
  @IsEnum(ModerationStatus)
  expectedState?: ModerationStatus;

  /**
   * Issue #2554: the item's `updatedAt` as last read (optimistic version
   * token). A mismatch means someone else changed the item: 409.
   */
  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    description:
      'The item updatedAt value last read (version token). A mismatch returns 409 (stale_version).',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  expectedUpdatedAt?: string;

  /** Required to reopen a resolved, hidden or rejected item. Admin role only. */
  @IsOptional()
  @IsBoolean()
  allowReopen?: boolean;
}
