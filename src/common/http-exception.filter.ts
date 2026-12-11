import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request, Response } from 'express';
import { DomainError } from './errors';
import { currentContext } from './request-context';

interface ErrorBody {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
  requestId?: string;
  path: string;
  timestamp: string;
}

/** Uniform error envelope. Internal error details (SQL, stack traces) are logged, never returned. */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('HTTP');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const { status, code, message, details } = this.map(exception);
    if (status >= 500) {
      this.logger.error(`${req.method} ${req.url} -> ${status} ${code}: ${(exception as Error)?.message ?? exception}`);
    }
    const body: ErrorBody = {
      statusCode: status,
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      requestId: currentContext()?.requestId,
      path: req.url,
      timestamp: new Date().toISOString(),
    };
    res.status(status).json(body);
  }

  map(exception: unknown): { status: number; code: string; message: string; details?: unknown } {
    if (exception instanceof DomainError) {
      return { status: exception.status, code: exception.code, message: exception.message, details: exception.details };
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const resp = exception.getResponse();
      if (typeof resp === 'object' && resp !== null && Array.isArray((resp as { message?: unknown }).message)) {
        return { status, code: 'VALIDATION_FAILED', message: 'Request validation failed', details: (resp as { message: string[] }).message };
      }
      const message = typeof resp === 'string' ? resp : ((resp as { message?: string }).message ?? exception.message);
      return { status, code: HttpStatus[status] ?? 'HTTP_ERROR', message };
    }
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') return { status: 409, code: 'UNIQUE_CONSTRAINT', message: 'A record with the same unique value already exists' };
      if (exception.code === 'P2025') return { status: 404, code: 'NOT_FOUND', message: 'Record not found' };
      if (exception.code === 'P2034') return { status: 503, code: 'RETRY_LATER', message: 'Transaction conflict, please retry' };
    }
    if (exception instanceof Error && /LEDGER_UNBALANCED|REPAYMENT_ALLOCATION_MISMATCH|IMMUTABLE_RECORD|IMMUTABLE_CONTRACT/.test(exception.message)) {
      return { status: 500, code: 'LEDGER_INVARIANT_VIOLATION', message: 'Financial integrity check failed; the operation was rolled back' };
    }
    return { status: 500, code: 'INTERNAL_ERROR', message: 'Internal server error; the operation was rolled back' };
  }
}
