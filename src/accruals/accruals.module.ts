import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AccrualsController } from './accruals.controller';
import { AccrualScheduler } from './accruals.scheduler';
import { AccrualsService } from './accruals.service';

@Module({ imports: [AuditModule], controllers: [AccrualsController], providers: [AccrualsService, AccrualScheduler], exports: [AccrualsService] })
export class AccrualsModule {}
