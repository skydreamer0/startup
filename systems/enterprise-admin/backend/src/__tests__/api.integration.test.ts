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
            const allPerms = await basePrisma.permission.count();
            expect(superAdmin.permissions.length).toBe(allPerms);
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
            tokens.push(signAccessToken({ userId: actor.id, email: actor.email, tenantId,
                permissions: ['read:suppliers', 'create:suppliers', 'update:suppliers'] }));
        }
    });

    afterAll(async () => {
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
