import {
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

export class BulkResolveDto {
  @IsArray()
  @IsUUID('4', { each: true })
  reportIds: string[];

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  /**
   * Optional client-chosen ID for this operator action. Sending the same ID
   * again replays the original result instead of acting twice; reusing it
   * for a different request is rejected (409). Generated when omitted.
   */
  @IsOptional()
  @IsUUID('4')
  operationId?: string;
}
