import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { IsIsoCalendarDate } from '../common/validators';
import { PaginationQuery } from '../common/pagination';

export class CreateBorrowerDto {
  @ApiPropertyOptional({ description: 'Optional client-supplied unique code; generated if omitted', example: 'BRW-000001' })
  @IsOptional()
  @Matches(/^[A-Za-z0-9-]{3,40}$/)
  borrowerCode?: string;

  @ApiProperty({ example: 'Asha Synthetic' })
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  fullName: string;

  @ApiProperty({ example: '+919800000001' })
  @Matches(/^\+?[0-9]{8,15}$/)
  phone: string;

  @ApiPropertyOptional({ example: 'asha@example.test' })
  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  email?: string;

  @ApiPropertyOptional({ example: 'Pune' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string;

  @ApiPropertyOptional({ description: 'Joint-liability group (weekly group loans)', example: 'Group-07' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  groupName?: string;

  @ApiPropertyOptional({ example: '1990-04-12' })
  @IsOptional()
  @IsIsoCalendarDate()
  dateOfBirth?: string;
}

export class BorrowerQuery extends PaginationQuery {
  @ApiPropertyOptional({ description: 'Case-insensitive name search' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}
