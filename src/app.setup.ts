import { INestApplication, ValidationPipe, VersioningType } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { GlobalExceptionFilter } from './common/http-exception.filter';
import { requestContextMiddleware } from './common/request-context';
import { SerializeInterceptor } from './common/serialize.interceptor';
import { addDocumentation } from './openapi-docs';

/** Shared HTTP configuration for main.ts, tests and the OpenAPI exporter. */
export function configureApp(app: INestApplication): void {
  const express = app as NestExpressApplication;
  // Client IPs (rate limiting, audit) come from X-Forwarded-For only when the hop is a trusted proxy
  // (default: loopback, i.e. the bundled frontend on the same host).
  express.set('trust proxy', process.env.TRUST_PROXY ?? 'loopback');
  express.disable('x-powered-by');
  app.use(
    helmet({
      // Swagger UI (served by this API at /api/docs) needs inline styles/scripts.
      contentSecurityPolicy: { directives: { 'script-src': ["'self'", "'unsafe-inline'"], 'style-src': ["'self'", "'unsafe-inline'"] } },
    }),
  );
  app.use(requestContextMiddleware);
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalInterceptors(new SerializeInterceptor());
  app.enableShutdownHooks();
}

export function buildOpenApi(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Loan Account & Ledger Service')
    .setDescription(
      'Borrowers, loans (flat & reducing-balance EMI), disbursement, idempotent repayments, double-entry ledger, ' +
        'interest/penalty accrual, RBAC and audit trail. All monetary values are integer paise (INR) serialised as strings.',
    )
    .setVersion('1.0.0')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' })
    .addServer('http://localhost:3100', 'Local development')
    .addServer('http://localhost:3200', 'Docker Compose')
    .build();
  return addDocumentation(SwaggerModule.createDocument(app, config));
}
