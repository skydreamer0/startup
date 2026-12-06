import { grantFixtureRole, clearFixtureRoles } from './helpers/live-role-fixture';
import { randomUUID } from 'node:crypto';
import { signAccessToken } from '../lib/jwt';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '../app';
import { basePrisma } from '../lib/prisma';

// Ensure DB is seeded before tests
beforeAll(async () => {
    const admin = await basePrisma.user.findFirst({ where: { email: 'admin@system.local' } });
    if (!admin) {
        throw new Error('Database is not seeded. Run `npm run db:seed` first.');
    }
});

afterAll(async () => {
    await basePrisma.$disconnect();
});

describe('Shift opening and protected history over HTTP', () => {
    const tenantId = crypto.randomUUID();
    const path = '/api/v1/admin/shifts';
    let staffId: string;
    let auth: { Authorization: string };
    beforeAll(async () => {
        const { signAccessToken } = await import('../lib/jwt');
        await basePrisma.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Synthetic shifts' } });
        const staff = await basePrisma.user.create({ data: { tenantId, email: tenantId + '@example.test',
            fullName: 'Synthetic shift operator', passwordHash: 'unused' } });
        staffId = staff.id;
        await grantFixtureRole(basePrisma, tenantId, staffId, ['manage:shifts']);
        auth = { Authorization: 'Bearer ' + signAccessToken({ tenantId, userId: staffId, email: staff.email,
            permissions: ['manage:shifts'] }) };
    });
    afterAll(async () => {
        await clearFixtureRoles(basePrisma, [tenantId]);
        await basePrisma.tenant.deleteMany({ where: { id: tenantId } });
    });

    it('opens only one shift when two terminals submit for the same employee', async () => {
        const open = () => request(app).post(path).set(auth).send({ staffId, openingCash: 100 });
        const pair = await Promise.all([open(), open()]);
        expect(pair.map(result => result.status).sort()).toEqual([201, 400]);
        const opened = await basePrisma.shift.findMany({ where: { tenantId, staffId, status: 'OPEN' } });
        expect(opened).toHaveLength(1);
        const [shift] = opened;
        expect(shift.id).toBe(pair.find(result => result.status === 201)!.body.data.id);
        expect((await request(app).delete(path + '/' + shift.id).set(auth)).status).toBe(400);
    });

    it('requires an active staff member to open a shift', async () => {
        const former = await basePrisma.user.create({ data: { tenantId, fullName: 'Former staff',
            email: crypto.randomUUID() + '@example.test', passwordHash: 'unused', status: 'suspended' } });
        expect((await request(app).post(path).set(auth).send({ staffId: former.id, openingCash: 0 })).status).toBe(404);
        expect(await basePrisma.shift.count({ where: { tenantId, staffId: former.id } })).toBe(0);
    });

    it('retains orders and day-end history on closed shifts and allows deleting an unused closed shift', async () => {
        const closed = () => basePrisma.shift.create({ data: { tenantId, staffId, status: 'CLOSED', closedAt: new Date() } });
        const [sales, dayEnd, empty] = await Promise.all([closed(), closed(), closed()]);
        const customer = await basePrisma.customer.create({ data: { tenantId, name: 'Synthetic customer' } });
        const order = await basePrisma.order.create({ data: { customerId: customer.id, tenantId,
            shiftId: sales.id, totalAmount: 10, paymentStatus: 'paid', status: 'completed' } });
        const report = await basePrisma.dailySettlement.create({ data: { shiftId: dayEnd.id, tenantId, date: new Date() } });
        for (const shift of [sales, dayEnd]) {
            expect((await request(app).delete(path + '/' + shift.id).set(auth)).status).toBe(409);
        }
        expect((await basePrisma.order.findUniqueOrThrow({ where: { id: order.id } })).shiftId).toBe(sales.id);
        expect((await basePrisma.dailySettlement.findUniqueOrThrow({ where: { id: report.id } })).shiftId).toBe(dayEnd.id);
        expect((await request(app).delete(path + '/' + empty.id).set(auth)).status).toBe(200);
        expect(await basePrisma.shift.findUnique({ where: { id: empty.id } })).toBeNull();
    });
});

describe('Auth API (Integration)', () => {
    let accessToken: string;
    let refreshToken: string;

    describe('POST /api/v1/admin/auth/login', () => {
        it('should login with valid credentials', async () => {
            const res = await request(app)
                .post('/api/v1/admin/auth/login')
                .send({ email: 'admin@system.local', password: 'Admin@123!' });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.accessToken).toBeDefined();
            expect(res.body.data.refreshToken).toBeDefined();
            expect(res.body.data.user.email).toBe('admin@system.local');

            accessToken = res.body.data.accessToken;
            refreshToken = res.body.data.refreshToken;
        });

        it('should reject invalid password', async () => {
            const res = await request(app)
                .post('/api/v1/admin/auth/login')
                .send({ email: 'admin@system.local', password: 'wrongpassword' });

            expect(res.status).toBe(401);
            expect(res.body.success).toBe(false);
        });

        it('should reject non-existent email', async () => {
            const res = await request(app)
                .post('/api/v1/admin/auth/login')
                .send({ email: 'notexist@test.com', password: 'password123' });

            expect(res.status).toBe(401);
            expect(res.body.success).toBe(false);
        });

        it('should reject invalid email format (Zod validation)', async () => {
            const res = await request(app)
                .post('/api/v1/admin/auth/login')
                .send({ email: 'not-an-email', password: 'password123' });

            expect(res.status).toBe(400);
            expect(res.body.error.code).toBe('VALIDATION_FAILED');
        });
    });

    describe('POST /api/v1/admin/auth/refresh', () => {
        it('should issue a new access token', async () => {
            const res = await request(app)
                .post('/api/v1/admin/auth/refresh')
                .send({ refreshToken });

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.accessToken).toBeDefined();
        });

        it('should reject invalid refresh token', async () => {
            const res = await request(app)
                .post('/api/v1/admin/auth/refresh')
                .send({ refreshToken: 'invalid-token' });

            expect(res.status).toBe(401);
            expect(res.body.success).toBe(false);
        });
    });

    describe('GET /api/v1/admin/auth/me', () => {
        it('should return user profile with permissions', async () => {
            const res = await request(app)
                .get('/api/v1/admin/auth/me')
                .set('Authorization', `Bearer ${accessToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(res.body.data.email).toBe('admin@system.local');
            expect(res.body.data.roles).toContain('SUPER_ADMIN');
            expect(res.body.data.permissions.length).toBeGreaterThan(0);
        });

        it('should reject request without token', async () => {
            const res = await request(app).get('/api/v1/admin/auth/me');

            expect(res.status).toBe(401);
        });
    });

    describe('POST /api/v1/admin/auth/logout', () => {
        it('should logout successfully', async () => {
            const res = await request(app)
                .post('/api/v1/admin/auth/logout')
                .set('Authorization', `Bearer ${accessToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
        });
    });
});

describe('Users API (Integration)', () => {
    let accessToken: string;

    beforeAll(async () => {
        const loginRes = await request(app)
            .post('/api/v1/admin/auth/login')
            .send({ email: 'admin@system.local', password: 'Admin@123!' });
        accessToken = loginRes.body.data.accessToken;
    });

    describe('GET /api/v1/admin/users', () => {
        it('should return paginated user list', async () => {
            const res = await request(app)
                .get('/api/v1/admin/users')
                .set('Authorization', `Bearer ${accessToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(Array.isArray(res.body.data)).toBe(true);
            expect(res.body.meta).toBeDefined();
            expect(res.body.meta.page).toBe(1);
            expect(res.body.meta.total).toBeGreaterThanOrEqual(1);
        });

        it('should reject without auth', async () => {
            const res = await request(app).get('/api/v1/admin/users');
            expect(res.status).toBe(401);
        });
    });

    describe('POST /api/v1/admin/users (Create)', () => {
        const testEmail = `testuser-${Date.now()}@test.com`;

        it('should create a new user', async () => {
            const res = await request(app)
                .post('/api/v1/admin/users')
                .set('Authorization', `Bearer ${accessToken}`)
                .send({
                    email: testEmail,
                    password: 'TestPassword123!',
                    fullName: 'Test User',
                });

            expect(res.status).toBe(201);
            expect(res.body.success).toBe(true);
            expect(res.body.data.email).toBe(testEmail);
        });

        it('should reject duplicate email', async () => {
            const res = await request(app)
                .post('/api/v1/admin/users')
                .set('Authorization', `Bearer ${accessToken}`)
                .send({
                    email: testEmail,
                    password: 'AnotherPass123!',
                    fullName: 'Duplicate User',
                });

            expect(res.status).toBe(409);
            expect(res.body.success).toBe(false);
        });
    });
});

describe('Roles API (Integration)', () => {
    let accessToken: string;

    beforeAll(async () => {
        const loginRes = await request(app)
            .post('/api/v1/admin/auth/login')
            .send({ email: 'admin@system.local', password: 'Admin@123!' });
        accessToken = loginRes.body.data.accessToken;
    });

    describe('GET /api/v1/admin/roles', () => {
        it('should return roles with permissions', async () => {
            const res = await request(app)
                .get('/api/v1/admin/roles')
                .set('Authorization', `Bearer ${accessToken}`);

            expect(res.status).toBe(200);
            expect(res.body.success).toBe(true);
            expect(Array.isArray(res.body.data)).toBe(true);

            const superAdmin = res.body.data.find((r: { name: string }) => r.name === 'SUPER_ADMIN');
            expect(superAdmin).toBeDefined();
            const catalog = await basePrisma.permission.findMany({ select: { action: true, resource: true } });
            const key = (permission: { action: string; resource: string }) => permission.action + ':' + permission.resource;
            const explicitGrants = ['read:receipt_originals', 'upload:receipt_originals', 'register:refund', 'release:product_batches'];
            const catalogKeys = catalog.map(key);
            expect(catalogKeys).toEqual(expect.arrayContaining(explicitGrants));
            expect(superAdmin.permissions.map(key).sort()).toEqual(catalogKeys.filter(k => !explicitGrants.includes(k)).sort());
        });
    });
});

describe('POS Customers API (Integration)', () => {
    let accessToken: string;
    const uniquePhone = `09${Date.now().toString().slice(-8)}`;

    beforeAll(async () => {
        const loginRes = await request(app)
            .post('/api/v1/admin/auth/login')
            .send({ email: 'admin@system.local', password: 'Admin@123!' });
        accessToken = loginRes.body.data.accessToken;
    });

    describe('POST /api/v1/admin/pos/customers', () => {
        it('should create a new customer and return PosCustomerLookup shape', async () => {
            const res = await request(app)
                .post('/api/v1/admin/pos/customers')
                .set('Authorization', `Bearer ${accessToken}`)
                .send({ phone: uniquePhone, name: '測試新客' });

            expect(res.status).toBe(201);
            expect(res.body.success).toBe(true);
            expect(res.body.data.phone).toBe(uniquePhone);
            expect(res.body.data.name).toBe('測試新客');
            expect(res.body.data.rfmSegment).toBe('new');
            expect(res.body.data.totalSpent).toBe(0);
            expect(res.body.data.purchaseCount).toBe(0);
            expect(Array.isArray(res.body.data.recentPurchases)).toBe(true);
            expect(Array.isArray(res.body.data.supplementDueItems)).toBe(true);
        });

        it('should reject duplicate phone with 409', async () => {
            const res = await request(app)
                .post('/api/v1/admin/pos/customers')
                .set('Authorization', `Bearer ${accessToken}`)
                .send({ phone: uniquePhone });

            expect(res.status).toBe(409);
            expect(res.body.success).toBe(false);
        });

        it('returns a phone conflict when another registration commits while the insert is waiting', async () => {
            const admin = await basePrisma.user.findFirstOrThrow({ where: { email: 'admin@system.local' } });
            const phone = 'AR01-' + uniquePhone;
            let response: Promise<request.Response> | undefined;
            try {
                await basePrisma.$transaction(async tx => {
                    const [blocker] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
                    await tx.customer.create({ data: { tenantId: admin.tenantId, phone, name: '先登錄' } });
                    response = request(app).post('/api/v1/admin/pos/customers')
                        .set('Authorization', `Bearer ${accessToken}`).send({ phone, name: '同時登錄' }).then(res => res);
                    // The other connection has reached its INSERT while this registration is still invisible.
                    let waiting = false;
                    for (let poll = 0; !waiting && poll < 100; poll++) {
                        const [locks] = await tx.$queryRaw<{ waiting: boolean }[]>`
                            SELECT EXISTS (SELECT FROM pg_locks l WHERE NOT l.granted
                              AND ${blocker.pid}::int = ANY(pg_blocking_pids(l.pid))) AS waiting`;
                        waiting = locks.waiting;
                        if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
                    }
                    expect(waiting).toBe(true);
                });
                const res = await response!;
                expect(res.status).toBe(409);
                expect(res.body.error.code).toBe('CONFLICT');
                expect(await basePrisma.customer.count({ where: { tenantId: admin.tenantId, phone } })).toBe(1);
            } finally {
                await response;
                await basePrisma.customer.deleteMany({ where: { tenantId: admin.tenantId, phone } });
            }
        });

        it('should reject missing phone with 400 (Zod validation)', async () => {
            const res = await request(app)
                .post('/api/v1/admin/pos/customers')
                .set('Authorization', `Bearer ${accessToken}`)
                .send({ name: '只有名字' });

            expect(res.status).toBe(400);
            expect(res.body.success).toBe(false);
            expect(res.body.error.code).toBe('VALIDATION_FAILED');
        });

        it('should reject request without auth token with 401', async () => {
            const res = await request(app)
                .post('/api/v1/admin/pos/customers')
                .send({ phone: '0900000001' });

            expect(res.status).toBe(401);
            expect(res.body.success).toBe(false);
        });
    });
});

describe('Inventory supplier forms (Integration)', () => {
    const tenantIds = [randomUUID(), randomUUID()];
    const tokens: string[] = [];
    const path = '/api/v1/admin/inventory/suppliers';

    beforeAll(async () => {
        for (const tenantId of tenantIds) {
            await basePrisma.tenant.create({ data: { id: tenantId, slug: tenantId, name: 'Synthetic supplier tenant' } });
            const actor = await basePrisma.user.create({ data: { tenantId, email: `${tenantId}@example.test`,
                fullName: 'Synthetic supplier clerk', passwordHash: 'unused' } });
            await grantFixtureRole(basePrisma, tenantId, actor.id, ['read:suppliers', 'create:suppliers', 'update:suppliers']);
            tokens.push(signAccessToken({ userId: actor.id, email: actor.email, tenantId,
                permissions: ['read:suppliers', 'create:suppliers', 'update:suppliers'] }));
        }
    });

    afterAll(async () => {
        await clearFixtureRoles(basePrisma, tenantIds);
        await basePrisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    });

    const form = { name: 'Synthetic wholesale', address: 'Test address', email: '',
        deliveryReliability: 95.5, defectRate: 0 };

    it('creates a supplier from the flat Admin form and persists its tenant and both percentages', async () => {
        const created = await request(app).post(path).set('Authorization', `Bearer ${tokens[0]}`).send(form);
        expect(created.status).toBe(201);
        expect(await basePrisma.supplier.findUniqueOrThrow({ where: { id: created.body.data.id } }))
            .toMatchObject({ ...form, tenantId: tenantIds[0] });
    });

    it('edits an existing supplier, preserves zero and scopes validation and writes to its tenant', async () => {
        const { id } = await basePrisma.supplier.create({ data: { ...form, tenantId: tenantIds[0] } });
        const auth = { Authorization: `Bearer ${tokens[0]}` };
        const changes = { name: 'Synthetic wholesale revised', address: null, deliveryReliability: null };
        const updated = await request(app).put(`${path}/${id}`).set(auth).send(changes);
        expect(updated.status).toBe(200);
        expect((await request(app).get(`${path}/${id}`).set(auth)).body.data)
            .toMatchObject({ ...form, ...changes, id, tenantId: tenantIds[0] });
        const stored = await basePrisma.supplier.findUniqueOrThrow({ where: { id } });
        expect(stored).toMatchObject({ ...form, ...changes, tenantId: tenantIds[0] });

        const otherScope = await request(app).put(`${path}/${id}`).set('Authorization', `Bearer ${tokens[1]}`)
            .send({ name: 'Other store' });
        expect(otherScope.status).toBe(404);
        for (const invalid of [{}, { body: { name: 'Wrong envelope' } }, { name: 'Partial', adress: 'Typo' }, { defectRate: 101 }]) {
            const response = await request(app).put(`${path}/${id}`).set(auth).send(invalid);
            expect(response.status).toBe(400);
            expect(response.body.error.code).toBe('VALIDATION_FAILED');
        }
        expect(await basePrisma.supplier.findUniqueOrThrow({ where: { id } })).toEqual(stored);
    });
});

describe('404 Handler', () => {
    it('should return 404 for unknown routes', async () => {
        const res = await request(app).get('/api/v1/admin/nonexistent');

        expect(res.status).toBe(404);
        expect(res.body.success).toBe(false);
        expect(res.body.error.code).toBe('NOT_FOUND');
    });
});
