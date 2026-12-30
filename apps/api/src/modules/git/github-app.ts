import { createPrivateKey, sign } from 'node:crypto';
import { decryptSecret, type EncryptedSecret } from '@repo/crypto';
import { HttpError } from '#shared/lib';
import { pinnedFetch } from '#shared/net';

export interface GitHubApp extends EncryptedSecret {
  appId: string;
  installationId: string;
}

function appJwt(app: GitHubApp): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', typ: 'JWT' });
  const claims = encode({ iss: app.appId, iat: now - 60, exp: now + 540 });
  const payload = `${header}.${claims}`;
  const pem = decryptSecret(app);
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'rsa') throw new Error();
    return `${payload}.${sign('sha256', Buffer.from(payload), key).toString('base64url')}`;
  } catch {
    throw new HttpError(400, 'Enter a valid GitHub App RSA private key in PEM format.');
  }
}

interface InstallationToken {
  token: string;
  refreshAt: number;
  permissions: Record<string, string>;
  repositorySelection?: string;
}

async function mintToken(api: string, app: GitHubApp): Promise<InstallationToken> {
  const response = await pinnedFetch(
    `${api}/app/installations/${app.installationId}/access_tokens`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${appJwt(app)}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
      timeoutMs: 15_000,
    },
  ).catch(() => {
    throw new HttpError(502, 'Could not reach GitHub to authenticate the app.');
  });
  if (!response.ok) {
    throw new HttpError(
      response.status >= 500 ? 502 : 400,
      'GitHub could not issue an installation token. Check the app credentials and installation ID.',
    );
  }
  const body: {
    token?: string;
    expires_at?: string;
    permissions?: Record<string, string>;
    repository_selection?: string;
  } | null = await response.json().catch(() => null);
  const refreshAt = Date.parse(body?.expires_at ?? '') - 60_000;
  if (
    typeof body?.token !== 'string' ||
    !/^[!-~]+$/.test(body.token) ||
    !Number.isFinite(refreshAt) ||
    refreshAt <= Date.now()
  ) {
    throw new HttpError(502, 'GitHub returned an invalid installation token.');
  }
  // Repository permissions.admin describes a user role. GitHub reports app grants on the token.
  if (body.permissions?.repository_hooks !== 'write') {
    throw new HttpError(400, 'Grant the GitHub App read and write access to repository Webhooks.');
  }
  return {
    token: body.token,
    refreshAt,
    permissions: body.permissions,
    repositorySelection: body.repository_selection,
  };
}

interface TokenEntry {
  pending: Promise<InstallationToken>;
  current?: InstallationToken;
  timer?: ReturnType<typeof setTimeout>;
}

const tokens = new Map<string, TokenEntry>();

function cacheKey(api: string, app: GitHubApp): string {
  // A new encryption IV on every save isolates teams and forces key rotations to authenticate.
  return JSON.stringify([api, app.appId, app.installationId, app.iv]);
}

export function evictInstallationToken(api: string, app: GitHubApp, token: string): void {
  const key = cacheKey(api, app);
  const entry = tokens.get(key);
  // A late 401 can arrive after a refresh.
  if (entry?.current?.token !== token) return;
  clearTimeout(entry.timer);
  tokens.delete(key);
}

async function cachedInstallationToken(api: string, app: GitHubApp): Promise<InstallationToken> {
  const key = cacheKey(api, app);
  const cached = tokens.get(key);
  if (cached) {
    if (!cached.current) return cached.pending;
    if (Date.now() < cached.current.refreshAt) return cached.current;
    clearTimeout(cached.timer);
  }

  const entry: TokenEntry = { pending: mintToken(api, app) };
  tokens.set(key, entry);
  const remove = () => {
    if (tokens.get(key) === entry) tokens.delete(key);
  };
  try {
    entry.current = await entry.pending;
    entry.timer = setTimeout(remove, entry.current.refreshAt - Date.now()).unref();
    return entry.current;
  } catch (error) {
    remove();
    throw error;
  }
}

export async function installationToken(api: string, app: GitHubApp): Promise<string> {
  return (await cachedInstallationToken(api, app)).token;
}

export async function migrationInstallationToken(api: string, app: GitHubApp): Promise<string> {
  const { token, permissions, repositorySelection } = await cachedInstallationToken(api, app);
  if (repositorySelection !== 'selected') {
    throw new HttpError(400, 'Install the GitHub App on selected repositories.');
  }
  const requiredPermissions = {
    metadata: 'read',
    contents: 'read',
    actions: 'read',
    issues: 'write',
    pull_requests: 'write',
    repository_hooks: 'write',
  };
  if (Object.entries(requiredPermissions).some(([name, access]) => permissions[name] !== access)) {
    throw new HttpError(
      400,
      'Grant exactly read access for Metadata, Contents and Actions, and read and write access for Issues, Pull requests and Webhooks.',
    );
  }
  if (Object.keys(permissions).some((name) => !Object.hasOwn(requiredPermissions, name))) {
    throw new HttpError(400, 'Remove additional GitHub App permissions before migrating.');
  }
  return token;
}
