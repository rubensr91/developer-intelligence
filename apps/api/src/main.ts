import 'reflect-metadata';
import { getRadar } from './radar';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
@Controller('api')
class IntelligenceController {
 @Get('health') health() { return { status: 'ok' }; }
 @Get('radar') radar() { return getRadar(); }
 @Get('jobs') jobs() { return { items: [], status: 'not-configured' }; }
 @Get('skills') skills() { return { items: [], status: 'not-configured' }; }
}
@Module({controllers: [IntelligenceController]})
class AppModule {}
async function bootstrap() { const app = await NestFactory.create(AppModule); await app.listen(3000, '127.0.0.1'); }
void bootstrap();
