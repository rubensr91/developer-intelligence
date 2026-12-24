import 'reflect-metadata';
import { BadRequestException, Controller, DynamicModule, Get, Inject, Module, Query } from '@nestjs/common';
import { parseRadarQuery, RadarQueryError, type RadarFilters } from './radar-filters';
import { RadarService, type RadarServiceOptions } from './radar-service';

@Controller('api')
export class IntelligenceController {
  constructor(@Inject(RadarService) private readonly radarService: RadarService) {}
  @Get('health') health() { return { status: 'ok' }; }
  @Get('radar') radar(@Query() query: Record<string, unknown>) {
    let filters: RadarFilters;
    try {
      filters = parseRadarQuery(query);
    } catch (error) {
      if (error instanceof RadarQueryError) throw new BadRequestException(error.message);
      throw error;
    }
    return this.radarService.getRadar(filters);
  }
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
