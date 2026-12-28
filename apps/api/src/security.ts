import { ForbiddenException, HttpException, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

type SecurityConfig = { mode: 'local' } | { mode: 'single-user'; digest: Buffer; origin: string | null };
const OPERATOR = 'operator';
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i;
const FORWARDED = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip'];
const WINDOW_MS = 60_000;
const FAILURE_LIMIT = 12;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest();
const invalid = () => new Error('Invalid DI_AUTH_MODE, DI_AUTH_PASSWORD or DI_HTTPS_ORIGIN configuration');
type OperatorActions = {questions:boolean;control:boolean;profile?:boolean;interrupt?:boolean;taskLink?:boolean};

export function securityConfig(env: NodeJS.ProcessEnv = process.env): SecurityConfig {
  const mode = env.DI_AUTH_MODE ?? 'local';
  if (mode === 'local') {
    // Avoid an accidental downgrade when credentials or an HTTPS origin were set.
    if (env.DI_AUTH_PASSWORD !== undefined || env.DI_HTTPS_ORIGIN !== undefined) throw invalid();
    return { mode };
  }
  if (mode !== 'single-user' || !env.DI_AUTH_PASSWORD || !/^[a-f0-9]{64}$/.test(env.DI_AUTH_PASSWORD)) throw invalid();
  let origin: string | null = null;
  if (env.DI_HTTPS_ORIGIN !== undefined) {
    try {
      const parsed = new URL(env.DI_HTTPS_ORIGIN);
      if (parsed.protocol !== 'https:' || parsed.origin !== env.DI_HTTPS_ORIGIN || parsed.username || parsed.password) throw invalid();
      origin = parsed.origin;
    } catch { throw invalid(); }
  }
  return { mode, digest: digest(`${OPERATOR}:${env.DI_AUTH_PASSWORD}`), origin };
}
function loopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}
function localAuthority(host: string): boolean {
  const match = LOCAL_HOST.exec(host);
  return !!match && (!match[2] || Number(match[2]) <= 65_535);
}
function headerCount(req: IncomingMessage, name: string): number {
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === name) count++;
  return count;
}

function allowedOrigin(origin: string, host: string, config: SecurityConfig): boolean {
  try {
    const url = new URL(origin);
    if (origin !== url.origin) return false;
    if (config.mode === 'single-user' && config.origin === origin) return url.host === host;
    return url.protocol === 'http:' && url.host.toLowerCase() === host && localAuthority(host);
  } catch { return false; }
}

function sameOriginRequest(req: IncomingMessage, config: SecurityConfig, actions:OperatorActions): boolean {
  if (!loopback(req.socket.remoteAddress) || headerCount(req, 'host') !== 1 || typeof req.headers.host !== 'string') return false;
  const host = req.headers.host.toLowerCase();
  const configuredAuthority = config.mode === 'single-user' && config.origin ? new URL(config.origin).host : null;
  if (!localAuthority(host) && host !== configuredAuthority) return false;
  // Do not trust proxy headers for identity or scheme. Local/no-auth mode is not proxyable.
  if (config.mode === 'local' && FORWARDED.some(name => req.headers[name] !== undefined)) return false;
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  if (headerCount(req, 'origin') > 1 || headerCount(req, 'referer') > 1 || headerCount(req, 'sec-fetch-site') > 1) return false;
  const origin = req.headers.origin;
  if (origin !== undefined && (typeof origin !== 'string' || !allowedOrigin(origin, host, config))) return false;
  const referer = req.headers.referer;
  if (referer !== undefined) {
    try { if (!allowedOrigin(new URL(referer).origin, host, config)) return false; }
    catch { return false; }
  }
  if(req.method==='GET'||req.method==='HEAD')return true;
  // Only explicitly configured local authenticated action routes are writable.
  // No cross-origin, URL parameters, proxy headers, chunking or simple-form CSRF.
  const length=req.headers['content-length'];
  const route=actions.questions&&req.url==='/api/agents/questions/respond'||actions.control&&req.url==='/api/agents/control/request'||
    actions.profile===true&&req.url==='/api/profile'||actions.interrupt===true&&req.url==='/api/agents/opencode/interrupt'||
    actions.taskLink===true&&req.url==='/api/agents/task-usage/link';
  return route&&config.mode==='single-user'&&config.origin===null&&req.method==='POST'&&
    localAuthority(host)&&typeof origin==='string'&&allowedOrigin(origin,host,config)&&site==='same-origin'&&
    !FORWARDED.some(name=>req.headers[name]!==undefined)&&req.headers['x-di-operator-action']==='1'&&headerCount(req,'x-di-operator-action')===1&&
    req.headers['content-type']==='application/json'&&headerCount(req,'content-type')===1&&
    typeof length==='string'&&/^[1-9]\d{0,3}$/.test(length)&&Number(length)<=4096&&headerCount(req,'content-length')===1&&req.headers['transfer-encoding']===undefined;
}

function suppliedCredential(req: IncomingMessage): Buffer | null {
  if (headerCount(req, 'authorization') !== 1 || typeof req.headers.authorization !== 'string') return null;
  const match = /^Basic ([A-Za-z0-9+/]{1,256}={0,2})$/i.exec(req.headers.authorization);
  if (!match) return null;
  const decoded = Buffer.from(match[1], 'base64');
  return decoded.toString('base64') === match[1] ? decoded : null;
}
function securityHeaders(response: ServerResponse) {
  response.removeHeader('X-Powered-By');
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
}

/**
 * Global read-only gate, except explicitly enabled authenticated fixture actions. Every controller including health is covered; neither query
 * parameters nor forwarding headers authenticate an identity. One owner per process;
 * no tenant selector, no multi-user or anonymous remote mode.
 */
export class ApiSecurityGuard implements CanActivate {
  private failedSince = 0;
  private failed = 0;

  constructor(private readonly config: SecurityConfig, private readonly clock: () => number = Date.now, private readonly actions:OperatorActions={questions:false,control:false}) {}

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const req = http.getRequest<IncomingMessage>();
    const res = http.getResponse<ServerResponse>();
    securityHeaders(res);
    if (!sameOriginRequest(req, this.config, this.actions)) throw new ForbiddenException('Request not allowed');
    if (this.config.mode === 'local') return true;
    const candidate = suppliedCredential(req);
    const matches = timingSafeEqual(digest(candidate ?? Buffer.alloc(0)), this.config.digest);
    candidate?.fill(0);
    if (matches) return true;
    // Do not count unauthenticated initial challenges as password guesses.
    if (req.headers.authorization !== undefined) {
      const now = this.clock();
      if (now - this.failedSince >= WINDOW_MS || now < this.failedSince) {
        this.failedSince = now;
        this.failed = 0;
      }
      this.failed++;
      if (this.failed > FAILURE_LIMIT) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((this.failedSince + WINDOW_MS - now) / 1000))));
        throw new HttpException('Too many rejected credentials', 429);
      }
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="Developer Intelligence", charset="UTF-8"');
    throw new UnauthorizedException('Authentication required');
  }
}
