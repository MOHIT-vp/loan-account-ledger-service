import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { AccrualsModule } from './accruals/accruals.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { BorrowersModule } from './borrowers/borrowers.module';
import { CommonModule } from './common/common.module';
import { HealthController } from './health/health.controller';
import { LedgerModule } from './ledger/ledger.module';
import { LoansModule } from './loans/loans.module';
import { PrismaModule } from './prisma/prisma.module';
import { ProductsModule } from './products/products.module';
import { ReportsModule } from './reports/reports.module';
import { RepaymentsModule } from './repayments/repayments.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: process.env.ENV_FILE ?? '.env' }),
    ScheduleModule.forRoot(),
    PrismaModule,
    CommonModule,
    AuditModule,
    AuthModule,
    LedgerModule,
    ProductsModule,
    BorrowersModule,
    LoansModule,
    RepaymentsModule,
    AccrualsModule,
    ReportsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
