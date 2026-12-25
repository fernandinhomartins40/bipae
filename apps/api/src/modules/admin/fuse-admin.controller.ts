import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { TenantStatus } from '@bipae/domain';
import { and, count, eq, gt, gte, inArray, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { Public } from '../../common/auth';
import { DB } from '../../common/di';
import { AppError, notFound, parse } from '../../common/errors';
import { asPlatform, type Db } from '../../db/client';
import { planInvoices, plans, tenantBilling, tenants } from '../../db/schema';
import { API_VERSION } from '../../version';
import { AdminTenantsService } from './admin-tenants.service';
import { AdminController } from './admin.controller';
import { FuseAdminGuard, FusePanelAdminGuard } from './fuse-admin.guard';
import { Admin, type AdminContext } from './platform.guard';

const DAY_MS = 86_400_000;

/** No contrato do painel só existem três situações; conta cancelada também aparece bloqueada. */
const STATUS: Record<TenantStatus, 'active' | 'blocked'> = {
  active: 'active',
  trial: 'active',
  suspended: 'blocked',
  cancelled: 'blocked',
};

const listQuery = z.object({
  q: z.string().trim().max(120).optional(),
  status: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  per_page: z.coerce
    .number()
    .int()
    .min(1)
    .default(50)
    .transform((n) => Math.min(n, 200)),
});
const periodQuery = z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() });
const actionInput = z.object({
  action: z.string(),
  plan: z.string().trim().min(1).max(40).optional(),
  reason: z.string().trim().min(3, 'Informe o motivo').max(500),
  actor: z.string().trim().min(1).max(200),
});

/**
 * Conector Fuse Admin v1: o painel Fuse Control (do dono das startups) lê e administra o Bipaê por
 * chamadas assinadas. Aqui "usuário" é a conta do cliente (tenant), representada pelo dono dela.
 */
@Public()
@UseGuards(FuseAdminGuard)
@Controller('fuse-admin/v1')
export class FuseAdminController {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(AdminTenantsService) private readonly tenants: AdminTenantsService,
  ) {}

  @Get('capabilities')
  capabilities() {
    return {
      version: '1',
      app: 'bipae',
      features: ['health', 'metrics', 'users', 'actions', 'billing', 'super_admin'],
    };
  }

  @Get('health')
  async health() {
    const ok = await this.db.execute(sql`select 1`).then(
      () => true,
      () => false,
    );
    return { ok, version: API_VERSION, checks: { db: ok ? 'ok' : 'fail' } };
  }

  @Get('metrics/summary')
  metrics(@Query() query: unknown) {
    const input = parse(periodQuery, query);
    const to = input.to ?? new Date();
    const from = input.from ?? new Date(to.getTime() - 30 * DAY_MS);
    return asPlatform(this.db, async (tx) => {
      const [signups] = await tx
        .select({ n: count() })
        .from(tenants)
        .where(and(gte(tenants.createdAt, from), lt(tenants.createdAt, to)));
      // Conta em uso: alguém entrou no sistema ou um caixa mandou vendas no período.
      const active = async (days: number) => {
        const since = new Date(to.getTime() - days * DAY_MS).toISOString();
        const until = to.toISOString();
        const [row] = await tx
          .select({ n: count() })
          .from(tenants)
          .where(
            sql`exists (select 1 from sessions s where s.tenant_id = ${tenants.id} and s.created_at between ${since}::timestamptz and ${until}::timestamptz)
              or exists (select 1 from sync_events e where e.tenant_id = ${tenants.id} and e.received_at between ${since}::timestamptz and ${until}::timestamptz)`,
          );
        return Number(row?.n ?? 0);
      };
      const [paying] = await tx
        .select({ n: count() })
        .from(tenants)
        .innerJoin(plans, eq(plans.id, tenants.planId))
        .innerJoin(tenantBilling, eq(tenantBilling.tenantId, tenants.id))
        .where(
          and(
            eq(tenants.status, 'active'),
            gt(plans.priceCents, 0),
            gt(tenantBilling.paidUntil, to),
          ),
        );
      const [revenue] = await tx
        .select({ cents: sql<string>`coalesce(sum(${planInvoices.amountCents}), 0)::text` })
        .from(planInvoices)
        .where(
          and(
            eq(planInvoices.status, 'paid'),
            gte(planInvoices.paidAt, from),
            lt(planInvoices.paidAt, to),
          ),
        );
      return {
        signups: Number(signups?.n ?? 0),
        active_daily: await active(1),
        active_monthly: await active(30),
        paying: Number(paying?.n ?? 0),
        revenue_cents: Number(revenue?.cents ?? 0),
        currency: 'BRL',
      };
    });
  }

  @Get('users')
  async users(@Query() query: unknown) {
    const input = parse(listQuery, query);
    const wanted = (Object.keys(STATUS) as TenantStatus[]).filter(
      (s) => !input.status || STATUS[s] === input.status,
    );
    return asPlatform(this.db, async (tx) => {
      const term = input.q ? `%${input.q.replace(/[%_\\]/g, '\\$&')}%` : null;
      const where = and(
        // Sem nenhuma situação correspondente (ex.: "pending"), a lista sai vazia.
        wanted.length ? inArray(tenants.status, wanted) : sql`false`,
        term
          ? sql`(${tenants.name} ilike ${term} or exists (select 1 from memberships m join users u on u.id = m.user_id where m.tenant_id = ${tenants.id} and u.email ilike ${term}))`
          : undefined,
      );
      const [total] = await tx.select({ n: count() }).from(tenants).where(where);
      const rows = await tx
        .select(this.columns())
        .from(tenants)
        .where(where)
        .orderBy(sql`${tenants.createdAt} desc`, tenants.id)
        .limit(input.per_page)
        .offset((input.page - 1) * input.per_page);
      return { total: Number(total?.n ?? 0), page: input.page, users: rows.map(toUser) };
    });
  }

  @Get('users/:id')
  async user(@Param('id', new ParseUUIDPipe()) id: string) {
    const [user, detail] = await Promise.all([this.find(id), this.tenants.detail(id)]);
    return { user, extra: { status: detail.tenant.status, usage: detail.usage } };
  }

  @Post('users/:id/actions')
  @HttpCode(200)
  @UseGuards(FusePanelAdminGuard)
  async act(
    @Admin() admin: AdminContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: unknown,
  ) {
    const input = parse(actionInput, body);
    const reason = `${input.reason} (Fuse Control: ${input.actor})`.slice(0, 700);
    if (input.action === 'block') await this.tenants.setStatus(admin, id, 'suspended', reason);
    else if (input.action === 'unblock') await this.tenants.setStatus(admin, id, 'active', reason);
    else if (input.action === 'set_plan') {
      if (!input.plan) throw new AppError(400, 'validation', 'Informe o plano.');
      await this.tenants.changePlan(admin, id, { planId: input.plan, reason });
    } else throw new AppError(400, 'validation', 'Ação não suportada neste app.');
    return { ok: true, user: await this.find(id) };
  }

  @Get('billing/subscriptions')
  subscriptions(@Query('status') status?: string) {
    return asPlatform(this.db, async (tx) => {
      const now = new Date().toISOString();
      const rows = await tx
        .select({
          id: tenants.id,
          status: tenants.status,
          plan: tenants.planId,
          priceCents: plans.priceCents,
          paidUntil: tenantBilling.paidUntil,
          trialEndsAt: tenants.trialEndsAt,
          overdue: sql<boolean>`exists (select 1 from plan_invoices i where i.tenant_id = ${tenants.id} and i.status = 'open' and i.due_at < ${now}::timestamptz)`,
        })
        .from(tenants)
        .innerJoin(plans, eq(plans.id, tenants.planId))
        .leftJoin(tenantBilling, eq(tenantBilling.tenantId, tenants.id))
        .where(gt(plans.priceCents, 0))
        .orderBy(sql`${tenants.createdAt} desc`)
        .limit(1000);
      const subscriptions = rows
        .map((r) => ({
          user_id: r.id,
          plan: r.plan,
          status:
            r.status === 'cancelled'
              ? 'canceled'
              : r.status === 'trial'
                ? 'trialing'
                : r.overdue || r.status === 'suspended'
                  ? 'past_due'
                  : 'active',
          amount_cents: Number(r.priceCents ?? 0),
          currency: 'BRL',
          interval: 'month',
          current_period_end:
            (r.status === 'trial' ? r.trialEndsAt : r.paidUntil)?.toISOString() ?? null,
        }))
        .filter((s) => !status || s.status === status);
      return { subscriptions };
    });
  }

  private columns() {
    const owner = (column: 'name' | 'email') =>
      sql<
        string | null
      >`(select u.${sql.raw(column)} from memberships m join roles r on r.id = m.role_id join users u on u.id = m.user_id where m.tenant_id = "tenants"."id" and r.system_key = 'owner' order by m.created_at limit 1)`;
    return {
      id: tenants.id,
      business: tenants.name,
      status: tenants.status,
      planId: tenants.planId,
      createdAt: tenants.createdAt,
      ownerName: owner('name'),
      ownerEmail: owner('email'),
    };
  }

  private find(id: string) {
    return asPlatform(this.db, async (tx) => {
      const [row] = await tx.select(this.columns()).from(tenants).where(eq(tenants.id, id));
      if (!row) throw notFound('Cliente');
      return toUser(row);
    });
  }
}

function toUser(row: {
  id: string;
  business: string;
  status: TenantStatus;
  planId: string;
  createdAt: Date;
  ownerName: string | null;
  ownerEmail: string | null;
}) {
  return {
    id: row.id,
    name: row.ownerName ? `${row.business} (${row.ownerName})` : row.business,
    email: row.ownerEmail ?? '',
    phone: null,
    plan: row.planId,
    status: STATUS[row.status],
    created_at: row.createdAt.toISOString(),
  };
}

/**
 * O painel super admin inteiro para o Fuse Control: herda todas as rotas de AdminController, com a
 * assinatura no lugar do login com 2FA. SetMetadata (e não UseGuards) porque UseGuards somaria aos
 * guards herdados, que exigem o login.
 */
@SetMetadata(GUARDS_METADATA, [FuseAdminGuard, FusePanelAdminGuard])
@Controller('fuse-admin/v1/internal/admin')
export class FusePanelController extends AdminController {}
