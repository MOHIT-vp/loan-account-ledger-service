import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { LoansController } from './loans.controller';
import { LoansService } from './loans.service';

@Module({ imports: [AuditModule], controllers: [LoansController], providers: [LoansService], exports: [LoansService] })
export class LoansModule {}
