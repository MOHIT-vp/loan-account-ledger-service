import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { randomBytes } from 'node:crypto';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { Roles } from '../auth/roles.decorator';
import { parseIsoDate } from '../common/dates';
import { DomainError, notFound } from '../common/errors';
import { pageArgs } from '../common/pagination';
import type { AuthUser } from '../common/request-context';
import { inTransaction } from '../common/tx';
import { PrismaService } from '../prisma/prisma.service';
import { BorrowerQuery, CreateBorrowerDto } from './borrowers.dto';

@ApiTags('borrowers')
@ApiBearerAuth()
@Controller({ path: 'borrowers', version: '1' })
export class BorrowersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @Roles('LOAN_OFFICER', 'MANAGER')
  @ApiCreatedResponse({ description: 'Borrower created' })
  async create(@Body() dto: CreateBorrowerDto, @CurrentUser() user: AuthUser) {
    const borrowerCode = dto.borrowerCode ?? `BRW-${randomBytes(5).toString('hex').toUpperCase()}`;
    const existing = await this.prisma.borrower.findUnique({ where: { borrowerCode } });
    if (existing) throw new DomainError(409, 'BORROWER_CODE_EXISTS', `Borrower code ${borrowerCode} already exists`);
    return inTransaction(this.prisma, async (tx) => {
      const borrower = await tx.borrower.create({
        data: {
          borrowerCode,
          fullName: dto.fullName,
          phone: dto.phone,
          email: dto.email?.toLowerCase(),
          city: dto.city,
          groupName: dto.groupName,
          dateOfBirth: dto.dateOfBirth ? parseIsoDate(dto.dateOfBirth) : null,
          createdById: user.id,
        },
      });
      await this.audit.record(tx, { action: 'BORROWER_CREATED', entityType: 'Borrower', entityId: borrower.id, after: borrower });
      return borrower;
    });
  }

  @Get()
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Paginated borrowers' })
  async list(@Query() q: BorrowerQuery) {
    const where = q.search ? { fullName: { contains: q.search, mode: 'insensitive' as const } } : {};
    const [data, total] = await Promise.all([
      this.prisma.borrower.findMany({ where, orderBy: { createdAt: 'desc' }, ...pageArgs(q) }),
      this.prisma.borrower.count({ where }),
    ]);
    return { data, page: q.page, pageSize: q.pageSize, total };
  }

  @Get(':id')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'Borrower with loan summaries' })
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const borrower = await this.prisma.borrower.findUnique({
      where: { id },
      include: { loans: { select: { id: true, loanNumber: true, status: true, principalPaise: true }, orderBy: { createdAt: 'asc' } } },
    });
    if (!borrower) throw notFound('Borrower', id);
    return borrower;
  }
}
