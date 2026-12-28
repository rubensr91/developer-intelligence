import 'reflect-metadata';
import {
  BadRequestException, ConflictException, Controller, DynamicModule, Get, Header, HttpCode, HttpException,
  Inject, Injectable, Module, Post, Req, UseGuards, type CanActivate, type ExecutionContext,
} from '@nestjs/common';
import type { IncomingMessage } from 'node:http';
import { resolve } from 'node:path';
import { ApiSecurityGuard, securityConfig } from '../security';
import { readAgentAction } from '../delivery/agent-interaction';
import { createTaskUsageLinkService, type TaskUsageLinkService } from './task-usage-link-service';

const SERVICE = Symbol('task-usage-link-service');
const GUARD = Symbol('task-usage-link-guard');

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
    try { value = await readAgentAction(req); } catch { throw new BadRequestException('Invalid task usage link action'); }
    try {
      const result = this.service.act(value);
      if (!result.ok) throw new ConflictException('Task usage link action rejected');
      return result;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ConflictException('Task usage link action rejected');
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
