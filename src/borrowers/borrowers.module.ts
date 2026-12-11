import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { BorrowersController } from './borrowers.controller';

@Module({ imports: [AuditModule], controllers: [BorrowersController] })
export class BorrowersModule {}
