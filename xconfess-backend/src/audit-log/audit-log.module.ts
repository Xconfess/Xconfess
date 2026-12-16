import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditLog } from './audit-log.entity';
import { AuditLogService } from './audit-log.service';
import { AuditLogRedactionService } from './audit-log-redaction.service';
import { AuditLogRetentionService } from './audit-log-retention.service';

@Module({
  imports: [TypeOrmModule.forFeature([AuditLog])],
  providers: [
    AuditLogService,
    AuditLogRedactionService,
    AuditLogRetentionService,
  ],
  exports: [
    AuditLogService,
    AuditLogRedactionService,
    AuditLogRetentionService,
  ],
})
export class AuditLogModule {}
