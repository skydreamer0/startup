import { env } from './config/env';

async function start() {
    try {
        const { checkReadiness } = await import('./lib/readiness');
        const readiness = await checkReadiness();
        if (readiness.status !== 'ready') {
            console.error('STARTUP_NOT_READY', readiness.code);
            process.exit(1);
        }
        const { basePrisma } = await import('./lib/prisma');
        if (env.NODE_ENV === 'production') {
            const { assertRuntimeRole } = await import('./platform/access/runtime-role');
            await assertRuntimeRole(basePrisma);
        }
        const { prepareRecoveryRuntime } = await import('./platform/recovery/runtime-hold');
        const recovery = await prepareRecoveryRuntime(basePrisma).catch(() => {
            // Never include connection strings, external grants or database markers in startup logs.
            console.error('STARTUP_RECOVERY_NOT_READY');
            process.exit(1);
        });
        const { createApp } = await import('./app');
        const app = createApp(recovery);
        const server = app.listen(env.PORT, () => {
            console.log(`Server running on port ${env.PORT}; liveness /health; readiness /ready`);
        });
        server.on('error', () => {
            console.error('STARTUP_LISTEN_FAILED');
            process.exit(1);
        });
    } catch {
        console.error('STARTUP_FAILED');
        process.exit(1);
    }
}

void start();
