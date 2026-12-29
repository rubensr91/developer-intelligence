import { createHash } from 'node:crypto';

export const OPEN_CODE_SESSION_ID = /^ses_[A-Za-z0-9]{1,96}$/;

export function autoOpenCodeSessionKey(instanceId: string, openCodeSessionId: string): string {
  const digest = createHash('sha256').update(`di-opencode-auto-session-v1\0${instanceId}:${openCodeSessionId}`).digest('hex');
  return `SESSION-${digest.slice(0, 40).toUpperCase()}`;
}
