import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsISO8601, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { PaginationQuery } from '../common/pagination';
import { IsPositivePaise } from '../common/validators';

export class PostRepaymentDto {
  @ApiProperty({ example: '250000', description: 'Amount in paise (string or integer). 250000 = INR 2,500.00' })
  @IsPositivePaise()
  amountPaise: string | number;

  @ApiProperty({ example: 'evt-2026-000123', description: 'Unique id of the repayment event from the source system (globally unique)' })
  @Matches(/^[A-Za-z0-9._:-]{1,100}$/)
  eventId: string;

  @ApiProperty({ example: '2026-03-02T10:15:00.000Z', description: 'When the payment actually happened at the source (ISO-8601 with offset)' })
  @IsISO8601({ strict: true })
  occurredAt: string;

  @ApiPropertyOptional({ example: 'UPI-REF-8812', description: 'Free-text channel reference' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;
}

export class ReverseRepaymentDto {
  @ApiProperty({ example: 'Payment bounced: bank returned the UPI credit', minLength: 10, maxLength: 500, description: 'Why the repayment is being reversed (recorded in the audit trail)' })
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason: string;
}

const toBool = ({ value }: { value: unknown }) => (value === 'true' ? true : value === 'false' ? false : value);

export class RepaymentQuery extends PaginationQuery {
  @ApiPropertyOptional() @IsOptional() @IsUUID() loanId?: string;
  @ApiPropertyOptional() @IsOptional() @Transform(toBool) @IsBoolean() reversed?: boolean;
  @ApiPropertyOptional() @IsOptional() @Transform(toBool) @IsBoolean() outOfOrder?: boolean;
  @ApiPropertyOptional({ description: 'Prefix match on the source eventId' }) @IsOptional() @Matches(/^[A-Za-z0-9._:-]{1,100}$/) eventId?: string;
}
