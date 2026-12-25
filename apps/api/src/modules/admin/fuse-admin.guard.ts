import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type CanActivate,
  type ExecutionContext,
  type RawBodyRequest,
} from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { CONFIG, DB } from '../../common/di';
import { AppError } from '../../common/errors';
import type { Config } from '../../config';
import { asPlatform, type Db } from '../../db/client';
import { platformAdmins } from '../../db/schema';
import type { AdminContext } from './platform.guard';

const MIN_KEY_LENGTH = 32;
const WINDOW_MS = 5 * 60_000;
const BASE = '/fuse-admin/v1';

type FuseRequest = RawBodyRequest<FastifyRequest> & { admin?: AdminContext };

/** hex(HMAC-SHA256(chave, horário \n MÉTODO \n caminho desde /fuse-admin/v1 \n corpo cru)). */
export function signFuse(key: string, ts: string, method: string, path: string, body: string) {
  return createHmac('sha256', key).update(`${ts}\n${method}\n${path}\n${body}`).digest('hex');
}

const headerOf = (request: FastifyRequest, name: string) => {
  const value = request.headers[name];
  return typeof value === 'string' ? value : '';
};

/** Confere a assinatura do painel Fuse Control. Sem FUSE_ADMIN_KEY o conector não existe (404). */
@Injectable()
export class FuseAdminGuard implements CanActivate {
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  canActivate(context: ExecutionContext): boolean {
    const key = this.config.FUSE_ADMIN_KEY ?? '';
    if (key.length < MIN_KEY_LENGTH) {
      throw new AppError(404, 'not_found', 'Endereço não encontrado.');
    }
    const request = context.switchToHttp().getRequest<FuseRequest>();
    const ts = headerOf(request, 'x-fuse-timestamp');
    if (!/^\d{13}$/.test(ts) || Math.abs(Date.now() - Number(ts)) > WINDOW_MS) {
      throw new AppError(401, 'unauthenticated', 'Assinatura expirada ou ausente.');
    }
    // O prefixo /v1 da API não entra na assinatura.
    const path = request.url.slice(Math.max(request.url.indexOf(BASE), 0));
    const body = request.rawBody?.toString('utf8') ?? '';
    const expected = Buffer.from(signFuse(key, ts, request.method, path, body));
    const received = Buffer.from(headerOf(request, 'x-fuse-signature'));
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      throw new AppError(401, 'unauthenticated', 'Assinatura inválida.');
    }
    return true;
  }
}

/**
 * Depois da assinatura: o administrador ativo mais antigo da plataforma assina na auditoria o que
 * o Fuse Control faz. Quem agiu no Fuse Control fica no log.
 */
@Injectable()
export class FusePanelAdminGuard implements CanActivate {
  private readonly logger = new Logger('FusePanel');

  constructor(@Inject(DB) private readonly db: Db) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FuseRequest>();
    const [owner] = await asPlatform(this.db, (tx) =>
      tx
        .select({ userId: platformAdmins.userId })
        .from(platformAdmins)
        .where(and(eq(platformAdmins.role, 'owner'), eq(platformAdmins.active, true)))
        .orderBy(asc(platformAdmins.createdAt))
        .limit(1),
    );
    if (!owner) throw new AppError(503, 'no_owner', 'O Bipaê não tem um administrador ativo.');
    request.admin = { userId: owner.userId, role: 'owner', mfa: true, ip: request.ip };
    if (request.method !== 'GET') {
      const actor = JSON.stringify(headerOf(request, 'x-fuse-actor').slice(0, 100));
      this.logger.log(`${request.method} ${request.url.split('?')[0]} por ${actor}`);
    }
    return true;
  }
}
