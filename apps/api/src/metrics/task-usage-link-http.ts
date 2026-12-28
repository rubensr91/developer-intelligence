import 'reflect-metadata';
import {
  BadRequestException, ConflictException, Controller, DynamicModule, ForbiddenException, Get, Header,
  HttpCode, HttpException, Inject, Injectable, Module, Post, Req, UseGuards,
  type CanActivate, type ExecutionContext,
} from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { resolve } from 'node:path';
import { ApiSecurityGuard, securityConfig } from '../security';
import { readAgentAction } from '../delivery/agent-interaction';
import { createTaskUsageLinkService, type TaskUsageLinkService } from './task-usage-link-service';

const SERVICE = Symbol('task-usage-link-service');
const GUARD = Symbol('task-usage-link-guard');
const invalidRequest = () => new BadRequestException({ status: 'rejected', reason: 'invalid-request' });
function rejection(reason: string): HttpException {
  const body = { status: 'rejected', reason };
  if (reason === 'invalid-request' || reason === 'selection-invalid') return new BadRequestException(body);
  if (reason === 'fixture-not-allowed') return new ForbiddenException(body);
  if (['not-configured', 'remote-disabled', 'inventory-unavailable', 'source-unavailable'].includes(reason)) {
    return new HttpException({ ...body, message: 'Task usage link unavailable' }, 503);
  }
  if (reason === 'inventory-full') return new HttpException({ ...body, message: 'Task usage link inventory full' }, 507);
  return new ConflictException(body);
}

@Injectable()
class TaskUsageLinkGuard implements CanActivate {
  constructor(@Inject(GUARD) private readonly delegate: ApiSecurityGuard) {}
  canActivate(context: ExecutionContext) { return this.delegate.canActivate(context); }
}

@Controller('api/agents')
@UseGuards(TaskUsageLinkGuard)
class TaskUsageLinkController {
  constructor(@Inject(SERVICE) private readonly service: TaskUsageLinkService) {}

  @Get('task-usage/link')
  @Header('Cache-Control', 'no-store')
  link(@Req() req: IncomingMessage) {
    if (req.url?.includes('?')) throw new BadRequestException('Query parameters not supported');
    return this.service.snapshot();
  }

  @Post('task-usage/link')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async act(@Req() req: IncomingMessage) {
    let value: unknown;
    try { value = await readAgentAction(req); } catch { throw invalidRequest(); }
    try {
      const result = this.service.act(value);
      if (!result.ok) throw rejection(result.reason);
      return result;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw rejection('inventory-unavailable');
    }
  }
}

@Module({})
export class TaskUsageLinkModule {
  static register(
    env: NodeJS.ProcessEnv = process.env,
    root = resolve(__dirname, '../../../..'),
    clock: () => Date = () => new Date(),
  ): DynamicModule {
    const config = securityConfig(env);
    const authenticated = config.mode === 'single-user' && config.origin === null;
    const enabled = authenticated && !!env.DI_TASK_USAGE_LINK_DIR;
    return {
      module: TaskUsageLinkModule,
      controllers: [TaskUsageLinkController],
      providers: [
        { provide: SERVICE, useValue: createTaskUsageLinkService(env, root, clock) },
        { provide: GUARD, useValue: new ApiSecurityGuard(config, Date.now, { questions: false, control: false, taskLink: enabled }) },
        TaskUsageLinkGuard,
      ],
    };
  }
}
