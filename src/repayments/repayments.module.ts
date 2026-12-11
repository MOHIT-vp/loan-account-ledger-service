import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { RepaymentsController } from './repayments.controller';
import { RepaymentsService } from './repayments.service';
import { RepaymentReversalsService } from './reversals.service';

@Module({ imports: [AuditModule], controllers: [RepaymentsController], providers: [RepaymentsService, RepaymentReversalsService] })
export class RepaymentsModule {}
