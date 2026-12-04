import { PrismaClient } from '@prisma/client';
import { assertDatabaseWriteOpen } from './runtime-hold';

async function verifyNormalBootstrap() {
  // Explicitly configured recovery is never a normal migration/grant workflow,
  // even on a replica whose owner marker is absent or still being checked.
  if (process.env.PHARMACY_RECOVERY_GENERATION !== undefined ||
      process.env.PHARMACY_RECOVERY_READ_GRANTS !== undefined) {
    throw new Error('RECOVERY_CONFIGURATION_PRESENT');
  }
  const database = new PrismaClient({log: []});
  try {
    await database.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await assertDatabaseWriteOpen(tx);
    }, {maxWait: 3_000, timeout: 3_000});
  } finally {
    await database.$disconnect();
  }
}

if (require.main === module) {
  verifyNormalBootstrap().catch(() => {
    // Never print a connection string, backup marker or grant document.
    console.error('NORMAL_DATABASE_BOOTSTRAP_BLOCKED');
    process.exitCode = 1;
  });
}
