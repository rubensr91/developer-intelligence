import 'reflect-metadata';
import { Controller,DynamicModule,Get,Header,Inject,Injectable,Module,UseGuards,type CanActivate,type ExecutionContext } from '@nestjs/common';
import { resolve } from 'node:path';
import { ApiSecurityGuard,securityConfig } from '../security';
import { readRelayConversationHistory } from './relay-conversation-history-store';

export const HISTORY_READER=Symbol('relay-conversation-history-reader');
const HISTORY_GUARD=Symbol('relay-conversation-history-guard');
@Injectable()
class RelayHistoryGuard implements CanActivate{
 constructor(@Inject(HISTORY_GUARD) private readonly delegate:ApiSecurityGuard){}
 canActivate(ctx:ExecutionContext){return this.delegate.canActivate(ctx);}
}
export type RelayHistoryReader={snapshot:()=>ReturnType<typeof readRelayConversationHistory>&{checkedAt:string}};
export function createRelayHistoryReader(env:NodeJS.ProcessEnv,root:string,clock=()=>new Date()):RelayHistoryReader{
 const config=securityConfig(env);
 // The history is private; even a configured authenticated HTTPS origin must
 // not expose it. The operator must explicitly select a local history dir.
 const directory=config.mode==='single-user'&&config.origin!==null?undefined:env.DI_RELAY_HISTORY_DIR;
 return {snapshot(){const now=clock();return {...readRelayConversationHistory(directory,root,now),checkedAt:now.toISOString()};}};
}
@Controller('api/agents')
@UseGuards(RelayHistoryGuard)
export class RelayConversationHistoryController{
 constructor(@Inject(HISTORY_READER) private readonly reader:RelayHistoryReader){}
 @Get('relay-history')
 @Header('Cache-Control','no-store')
 history(){return this.reader.snapshot();}
}

// Registered by AppModule; can also be exercised independently over loopback.
@Module({})
export class RelayConversationHistoryModule{
 static register(env:NodeJS.ProcessEnv=process.env,root=resolve(__dirname,'../../../..'),clock=()=>new Date()):DynamicModule{
  return {module:RelayConversationHistoryModule,controllers:[RelayConversationHistoryController],providers:[
   {provide:HISTORY_READER,useValue:createRelayHistoryReader(env,root,clock)},
   {provide:HISTORY_GUARD,useValue:new ApiSecurityGuard(securityConfig(env))},RelayHistoryGuard
  ],exports:[HISTORY_READER]};
 }
}
