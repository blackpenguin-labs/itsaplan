import { generateKeyPairSync, randomInt, verify } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { encryptSecret } from '@repo/crypto';
import * as net from '#shared/net';
import { evictInstallationToken, installationToken } from '../../github-app';

describe('GitHub installation tokens', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const app = {
    appId: crypto.randomUUID(),
    installationId: String(randomInt(1, 1000000)),
    ...encryptSecret(privateKey.export({ format: 'pem', type: 'pkcs1' }).toString()),
  };
  const now = Date.now();
  let origin: string;
  let requests: string[];
  let permission: string | undefined;
  let expiresAt: number;
  let transport: ReturnType<typeof spyOn<typeof net, 'pinnedFetch'>>;

  beforeEach(() => {
    setSystemTime(now);
    origin = `https://${crypto.randomUUID()}.example.com`;
    permission = 'write';
    expiresAt = now + 3_600_000;
    requests = [];
    transport = spyOn(net, 'pinnedFetch').mockImplementation(async (url, init) => {
      if (
        init?.method !== 'POST' ||
        url !== `${origin}/app/installations/${app.installationId}/access_tokens`
      ) {
        return new Response(null, { status: 404 });
      }
      requests.push(new Headers(init.headers).get('authorization') ?? '');
      return Response.json(
        {
          token: crypto.randomUUID(),
          expires_at: new Date(expiresAt).toISOString(),
          permissions: { repository_hooks: permission },
        },
        { status: 201 },
      );
    });
  });
  afterEach(() => {
    transport.mockRestore();
    setSystemTime();
  });

  it('signs the app claims with RS256 and shares a refresh one minute before expiry', async () => {
    const get = () => installationToken(origin, app);
    const [first, second] = await Promise.all([get(), get()]);
    expect(first === second).toBe(true);
    expect(requests).toHaveLength(1);
    const [header, claims, signature] = requests[0]!.slice('Bearer '.length).split('.');
    const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString());
    const seconds = Math.floor(now / 1000);
    expect(decode(header!)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decode(claims!)).toEqual({ iss: app.appId, iat: seconds - 60, exp: seconds + 540 });
    expect(
      verify(
        'sha256',
        Buffer.from(`${header}.${claims}`),
        publicKey,
        Buffer.from(signature!, 'base64url'),
      ),
    ).toBe(true);
    setSystemTime(now + 3_539_999);
    expect((await get()) === first).toBe(true);
    setSystemTime(now + 3_540_000);
    expiresAt += 3_540_000;
    const [third, fourth] = await Promise.all([get(), get()]);
    expect(third === fourth && third !== first).toBe(true);
    evictInstallationToken(origin, app, first);
    expect((await get()) === third).toBe(true);
    expect(requests).toHaveLength(2);
  });

  it('rejects expired tokens and missing hook grants', async () => {
    const get = () => installationToken(origin, app);
    expiresAt = now;
    await expect(get()).rejects.toThrow('invalid installation token');
    expiresAt += 3_600_000;
    permission = undefined;
    await expect(get()).rejects.toThrow('Webhooks');
  });

  it('refuses read-only hooks and retries a failed mint', async () => {
    permission = 'read';
    const get = () => installationToken(origin, app);
    await expect(get()).rejects.toThrow('Webhooks');
    permission = 'write';
    await get();
    expect(requests).toHaveLength(2);
  });
});
