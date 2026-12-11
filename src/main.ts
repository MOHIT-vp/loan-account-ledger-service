import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { buildOpenApi, configureApp } from './app.setup';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  configureApp(app);
  SwaggerModule.setup('api/docs', app, buildOpenApi(app));
  const port = Number(process.env.PORT ?? 3100);
  await app.listen(port);
  Logger.log(`Listening on http://localhost:${port} (Swagger UI: /api/docs)`, 'Bootstrap');
}
void bootstrap();
