import 'reflect-metadata';
import { Controller, DynamicModule, Get, Inject, Module } from '@nestjs/common';
import { RadarService, type RadarServiceOptions } from './radar-service';

@Controller('api')
export class IntelligenceController {
  constructor(@Inject(RadarService) private readonly radarService: RadarService) {}
  @Get('health') health() { return { status: 'ok' }; }
  @Get('radar') radar() { return this.radarService.getRadar(); }
  @Get('jobs') jobs() { return { items: [], status: 'not-configured' }; }
  @Get('skills') skills() { return { items: [], status: 'not-configured' }; }
}

@Module({})
export class AppModule {
  static register(options: RadarServiceOptions = {}): DynamicModule {
    return {
      module: AppModule,
      controllers: [IntelligenceController],
      providers: [
        {
          provide: RadarService,
          useFactory: () => new RadarService(options),
        },
      ],
    };
  }
}
