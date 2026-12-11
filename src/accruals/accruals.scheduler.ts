import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { ClockService } from '../common/clock.service';
import { addDays } from '../common/dates';
import { AccrualsService } from './accruals.service';

/**
 * Daily job at 01:00 Asia/Kolkata. It accrues through the previous (completed) business day,
 * so a payment made any time on its due date is never charged. Disabled when
 * ACCRUAL_CRON_ENABLED=false (tests, replay). Missed runs are caught up by the next run.
 */
@Injectable()
export class AccrualScheduler {
  private readonly logger = new Logger(AccrualScheduler.name);
  private running = false;

  constructor(
    private readonly accruals: AccrualsService,
    private readonly clock: ClockService,
    private readonly config: ConfigService,
  ) {}

  @Cron('0 0 1 * * *', { name: 'daily-interest-penalty-accrual', timeZone: 'Asia/Kolkata' })
  async handleCron(): Promise<void> {
    if (this.config.get<string>('ACCRUAL_CRON_ENABLED') !== 'true') return;
    if (this.running) return; // in-process overlap guard only; correctness relies on DB locks
    this.running = true;
    try {
      const result = await this.accruals.run(addDays(this.clock.today(), -1), 'CRON');
      this.logger.log(`accrual run ${result.runId}: ${result.recordsCreated} records, ${result.totalPaise} paise, ${result.errorCount} errors`);
    } finally {
      this.running = false;
    }
  }
}
