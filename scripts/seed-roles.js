import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import prisma from '../src/config/database.js';

export class RoleSeedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RoleSeedError';
  }
}

function assertAccountCanBeSeeded(existingUser, { email, role }) {
  if (existingUser && existingUser.role !== role) {
    throw new RoleSeedError(
      `${email} already belongs to a ${existingUser.role} account. Refusing to change its role.`,
    );
  }

  if (existingUser && !existingUser.isActive) {
    throw new RoleSeedError(
      `Existing ${role} account for ${email} is inactive. Refusing to update or reactivate it; an authorized operator must explicitly reactivate the account first.`,
    );
  }
}

export async function createRoleAccount({
  database = prisma,
  logger = console,
  fullName,
  email,
  password,
  role,
}) {
  const existingUser = await database.user.findUnique({
    where: { email },
    select: { id: true, email: true, role: true, isActive: true },
  });
  assertAccountCanBeSeeded(existingUser, { email, role });

  const passwordHash = await bcrypt.hash(password, 12);

  if (existingUser) {
    // Conditional update prevents a concurrent deactivation or role change
    // between the lookup and write from being overwritten by the seed run.
    const updated = await database.user.updateMany({
      where: { id: existingUser.id, role, isActive: true },
      data: { fullName, passwordHash },
    });

    if (updated.count !== 1) {
      const currentUser = await database.user.findUnique({
        where: { email },
        select: { id: true, email: true, role: true, isActive: true },
      });
      assertAccountCanBeSeeded(currentUser, { email, role });
      throw new RoleSeedError(
        `Could not safely update ${role} account for ${email}; no account state was changed.`,
      );
    }

    logger.log(`${role} account updated: ${email}`);
    return;
  }

  await database.user.create({
    data: {
      fullName,
      email,
      passwordHash,
      role,
      isActive: true,
    },
  });

  logger.log(`${role} account created: ${email}`);
}

export async function main() {
  const accounts = [
    {
      fullName: process.env.ADMIN_NAME,
      email: process.env.ADMIN_EMAIL,
      password: process.env.ADMIN_PASSWORD,
      role: 'ADMIN',
    },
    {
      fullName: process.env.DELIVERY_PARTNER_NAME,
      email: process.env.DELIVERY_PARTNER_EMAIL,
      password: process.env.DELIVERY_PARTNER_PASSWORD,
      role: 'DELIVERY_PARTNER',
    },
  ];

  for (const account of accounts) {
    if (
      !account.fullName?.trim() ||
      !account.email?.trim() ||
      !account.password ||
      account.password.length < 8
    ) {
      throw new RoleSeedError(
        `Missing or invalid environment variables for ${account.role}. Names, emails and passwords are required; passwords must contain at least 8 characters.`,
      );
    }
  }

  for (const account of accounts) {
    await createRoleAccount({ ...account, database: prisma, logger: console });
  }

  console.log('Role account seeding completed.');
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main()
    .catch((error) => {
      if (error instanceof RoleSeedError) {
        console.error('Role account seeding failed:', error.message);
      } else {
        console.error('Role account seeding failed.', {
          name: error?.name ?? 'UnknownError',
          code: error?.code,
        });
      }
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
