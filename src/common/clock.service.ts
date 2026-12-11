import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { dateInTimeZone } from './dates';

/** Injectable clock so business dates are deterministic in tests (override the provider). */
@Injectable()
export class ClockService {
  constructor(private readonly config: ConfigService) {}

  now(): Date {
    return new Date();
  }

  /** Current business date in the configured time zone (default Asia/Kolkata). */
  today(): Date {
    return dateInTimeZone(this.now(), this.config.get<string>('ACCRUAL_TIMEZONE') ?? 'Asia/Kolkata');
  }
}
