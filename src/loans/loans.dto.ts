import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { LoanStatus } from '@prisma/client';
import { IsEnum, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { PaginationQuery } from '../common/pagination';
import { IsIsoCalendarDate, IsPositivePaise } from '../common/validators';

export class CreateLoanDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  borrowerId: string;

  @ApiProperty({ example: 'MONTHLY_EMI', description: 'Loan product code (or id)' })
  @IsString()
  @MaxLength(40)
  productCode: string;

  @ApiProperty({ example: '5000000', description: 'Principal in paise (string or integer). 5000000 = INR 50,000.00' })
  @IsPositivePaise()
  principalPaise: string | number;

  @ApiProperty({ example: 12, description: 'Number of instalments (weeks or months per product frequency)' })
  @IsInt()
  @Min(1)
  @Max(520)
  termCount: number;
}

export class DisburseLoanDto {
  @ApiPropertyOptional({
    example: '2026-01-15',
    description: 'Business date of disbursement (defaults to today in Asia/Kolkata). May be back-dated up to 400 days (e.g. data migration); never in the future.',
  })
  @IsOptional()
  @IsIsoCalendarDate()
  disbursementDate?: string;
}

export class LoanQuery extends PaginationQuery {
  @ApiPropertyOptional({ enum: LoanStatus }) @IsOptional() @IsEnum(LoanStatus) status?: LoanStatus;
  @ApiPropertyOptional() @IsOptional() @IsUUID() borrowerId?: string;
  @ApiPropertyOptional({ description: 'Loan number prefix or case-insensitive borrower name match' })
  @IsOptional() @IsString() @MaxLength(100) search?: string;
}
