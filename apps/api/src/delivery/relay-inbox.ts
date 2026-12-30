import { z } from 'zod';
import { RELAY_MAILBOX_LIMIT } from './relay-limits';
import { parseRelayBinding, parseRelayEnvelope, type RelayEnvelopeV1 } from './relay';
import { relayEnvelopeConfirmation } from './relay-github';
import { readRelaySpool } from './relay-watch';

const digest=z.string().regex(/^[a-f0-9]{64}$/);
const snapshotSchema=z.object({mode:z.enum(['github-provider-observation','synthetic-http-fixture']),privateMailboxVerified:z.literal(true),executionAuthorized:z.literal(false),messages:z.array(z.object({messageId:z.string(),commentId:z.string().regex(/^[1-9][0-9]{0,20}$/),digest,envelope:z.unknown()})).max(RELAY_MAILBOX_LIMIT)});
export type RelayInboxMessage={messageId:string;commentId:string;digest:string;envelope:RelayEnvelopeV1};
export function readValidatedRelayInbox(path:string,bindingInput:unknown,now:Date=new Date()){
  const b=parseRelayBinding(bindingInput),local=readRelaySpool(path,now),messages:RelayInboxMessage[]=[];
  if(local.stale||local.currentSnapshot===null)return {state:local.state,stale:true as const,messages};
  const snapshot=snapshotSchema.parse(local.currentSnapshot),ids=new Set<string>(),comments=new Set<string>(),t=now.toISOString();
  for(const row of snapshot.messages){
    const body=JSON.stringify(row.envelope),m=parseRelayEnvelope(body);
    if(m.schemaVersion!==1||m.mailboxId!==b.mailboxId||m.sessionId!==b.sessionId||m.taskId!==b.taskId||m.runId!==b.runId||m.attempt!==b.attempt||m.receiver!=='agent'||m.sender!=='dot'||m.messageId!==row.messageId||row.digest!==relayEnvelopeConfirmation(body)||ids.has(m.messageId)||comments.has(row.commentId)||m.createdAt>t)throw new Error('Invalid relay inbox snapshot');
    ids.add(m.messageId);comments.add(row.commentId);
    if(m.expiresAt>t)messages.push({messageId:m.messageId,commentId:row.commentId,digest:row.digest,envelope:m});
  }
  return {state:'observed' as const,stale:false as const,mode:snapshot.mode,checkedAt:local.checkedAt,messages};
}
