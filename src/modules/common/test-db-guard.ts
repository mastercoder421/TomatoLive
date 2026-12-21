export function normalizeDbIdentity(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port || '5432';
  const dbPath = parsed.pathname.replace(/\/+$/, '') || '/';
  return `${host}:${port}${dbPath}`;
}

/**
 * Resolves TEST_DATABASE_URL and refuses to proceed if it is missing or points
 * at the same database as DATABASE_URL / DATABASE_URL_DIRECT.
 */
export function resolveTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const testUrl = env['TEST_DATABASE_URL']?.trim();
  if (!testUrl) {
    throw new Error(
      'TEST_DATABASE_URL is required for integration tests. ' +
        'Set TEST_DATABASE_URL in .env to a dedicated test database (e.g. a Neon test branch). ' +
        'Integration tests will never fall back to DATABASE_URL or skip silently.',
    );
  }

  let testIdentity: string;
  try {
    testIdentity = normalizeDbIdentity(testUrl);
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid PostgreSQL connection URL.');
  }

  const prodCandidates = [
    ['DATABASE_URL', env['DATABASE_URL']?.trim()],
    ['DATABASE_URL_DIRECT', env['DATABASE_URL_DIRECT']?.trim()],
  ] as const;

  for (const [name, prodUrl] of prodCandidates) {
    if (!prodUrl) continue;
    let prodIdentity: string;
    try {
      prodIdentity = normalizeDbIdentity(prodUrl);
    } catch {
      continue;
    }
    if (testUrl === prodUrl || testIdentity === prodIdentity) {
      throw new Error(
        `Refusing to run against ${name}: TEST_DATABASE_URL points to the same database (${testIdentity}). ` +
          'Use a separate test database or Neon branch.',
      );
    }
  }

  return testUrl;
}
