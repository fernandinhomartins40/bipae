import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { asPlatform } from '../src/db/client';
import { signFuse } from '../src/modules/admin/fuse-admin.guard';
import { createTestApp, signup, type TestApp } from './helpers';

const KEY = 'chave-de-teste-do-painel-0123456789abcdef';
let t: TestApp;
beforeAll(async () => {
  t = await createTestApp({ FUSE_ADMIN_KEY: KEY });
});
afterAll(async () => {
  await t.close();
});

async function panel(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  path: string,
  payload?: unknown,
  { key = KEY, ts = String(Date.now()) } = {},
) {
  const url = `/fuse-admin/v1${path}`;
  const body = payload === undefined ? '' : JSON.stringify(payload);
  return t.app.inject({
    method,
    url: `/v1${url}`,
    headers: {
      'x-fuse-timestamp': ts,
      'x-fuse-signature': signFuse(key, ts, method, url, body),
      'x-fuse-actor': 'painel',
      ...(body && { 'content-type': 'application/json' }),
    },
    ...(body && { payload: body }),
  });
}

describe('conector do painel Fuse Control', () => {
  it('sem chave configurada o conector não existe', async () => {
    const off = await createTestApp();
    const res = await off.app.inject({ method: 'GET', url: '/v1/fuse-admin/v1/capabilities' });
    expect(res.statusCode).toBe(404);
    await off.close();
  });

  it('recusa chamada sem assinatura, com chave errada ou vencida, inclusive no super admin', async () => {
    for (const path of ['/capabilities', '/users', '/internal/admin/dashboard']) {
      const bare = await t.app.inject({ method: 'GET', url: `/v1/fuse-admin/v1${path}` });
      expect(bare.statusCode).toBe(401);
      expect((await panel('GET', path, undefined, { key: `${KEY}x` })).statusCode).toBe(401);
      const old = String(Date.now() - 6 * 60_000);
      expect((await panel('GET', path, undefined, { ts: old })).statusCode).toBe(401);
    }
  });

  it('sem administrador ativo o super admin responde 503; com ele, age e fica na auditoria', async () => {
    const client = await signup(t.app);
    const id = client.me.tenant.id;
    expect((await panel('GET', '/internal/admin/dashboard')).statusCode).toBe(503);
    const owner = await signup(t.app, { plan: null });
    await asPlatform(t.database.db, (tx) =>
      tx.execute(
        sql`insert into platform_admins (user_id, role) values (${owner.me.user.id}, 'owner')`,
      ),
    );

    expect((await panel('GET', '/capabilities')).json().features).toContain('super_admin');
    expect((await panel('GET', '/health')).json()).toMatchObject({ ok: true });
    expect((await panel('GET', '/metrics/summary')).json()).toMatchObject({
      signups: 2,
      active_daily: 2,
      revenue_cents: 0,
    });
    const found = (await panel('GET', `/users?q=${client.me.user.email}`)).json();
    expect(found).toMatchObject({ total: 1, users: [{ id, status: 'active' }] });
    expect((await panel('GET', '/users?status=pending')).json().total).toBe(0);
    expect((await panel('GET', `/users/${id}`)).json().user.email).toBe(client.me.user.email);
    expect((await panel('GET', '/billing/subscriptions')).statusCode).toBe(200);

    // Todas as leituras do super admin respondem.
    for (const path of [
      'dashboard',
      'tenants',
      `tenants/${id}`,
      `tenants/${id}/billing`,
      'billing',
      'users?q=dono',
      'plans',
      'announcements',
      'admins',
      'audit',
      'audit/verify',
      'system',
      'fiscal-coverage',
    ]) {
      expect((await panel('GET', `/internal/admin/${path}`)).statusCode, path).toBe(200);
    }

    const blocked = await panel('POST', `/users/${id}/actions`, {
      action: 'block',
      reason: 'Teste do painel',
      actor: 'painel',
    });
    expect(blocked.json()).toMatchObject({ ok: true, user: { status: 'blocked' } });
    const back = await panel('POST', `/internal/admin/tenants/${id}/reactivate`, {
      reason: 'Voltou',
    });
    expect(back.json()).toEqual({ status: 'active' });
    const invalid = await panel('POST', `/internal/admin/tenants/${id}/reactivate`, {});
    expect(invalid.statusCode).toBe(400);
    const audit = (await panel('GET', `/internal/admin/audit?tenantId=${id}`)).json();
    expect(audit.items.map((a: { action: string }) => a.action)).toEqual([
      'tenant.reactivated',
      'tenant.suspended',
    ]);
    expect(audit.items[0].actorId).toBe(owner.me.user.id);
  });
});
