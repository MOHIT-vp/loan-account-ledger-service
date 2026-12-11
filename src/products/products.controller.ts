import { Controller, Get, Param } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '../auth/roles.decorator';
import { notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';

@ApiTags('loan-products')
@ApiBearerAuth()
@Controller({ path: 'loan-products', version: '1' })
export class ProductsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'All loan products (synthetic terms)' })
  list() {
    return this.prisma.loanProduct.findMany({ orderBy: { code: 'asc' } });
  }

  @Get(':idOrCode')
  @Roles('LOAN_OFFICER', 'MANAGER', 'AUDITOR')
  @ApiOkResponse({ description: 'One loan product by id or code' })
  async get(@Param('idOrCode') idOrCode: string) {
    const isUuid = /^[0-9a-f-]{36}$/i.test(idOrCode);
    const product = await this.prisma.loanProduct.findFirst({ where: isUuid ? { id: idOrCode } : { code: idOrCode } });
    if (!product) throw notFound('LoanProduct', idOrCode);
    return product;
  }
}
