import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from './app';
import { redactSecrets } from './db/config';

async function bootstrap() {
  let app: INestApplication | undefined;
  try {
    app = await NestFactory.create(AppModule.register());
    app.enableShutdownHooks();
    await app.listen(3000, '127.0.0.1');
  } catch (error) {
    if (app) await app.close().catch(() => undefined);
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'API failed to start';
  console.error(redactSecrets(message));
  process.exitCode = 1;
});
