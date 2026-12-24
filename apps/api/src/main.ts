import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { AppModule } from './app';

async function bootstrap() {
  let app: INestApplication | undefined;
  try {
    app = await NestFactory.create(AppModule.register(), { logger: false, abortOnError: false, bodyParser: false });
    app.enableShutdownHooks();
    // Never bind to a non-loopback interface, even when authentication is configured.
    await app.listen(3000, '127.0.0.1');
    console.log('Developer Intelligence API listening on loopback');
  } catch (error) {
    if (app) await app.close().catch(() => undefined);
    throw error;
  }
}

void bootstrap().catch(() => {
  // Driver/provider/config errors may contain private values. Do not log them.
  console.error('API failed to start; verify server configuration and port.');
  process.exitCode = 1;
});
