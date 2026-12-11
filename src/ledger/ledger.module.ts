import { Global, Module } from '@nestjs/common';
import { LedgerController } from './ledger.controller';
import { LedgerService } from './ledger.service';
import { ReconciliationService } from './reconciliation.service';

@Global()
@Module({ controllers: [LedgerController], providers: [LedgerService, ReconciliationService], exports: [LedgerService, ReconciliationService] })
export class LedgerModule {}
