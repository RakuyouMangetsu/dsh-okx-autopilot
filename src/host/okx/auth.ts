import { createHmac } from 'node:crypto';
import type { CredentialsService, HostContext } from '../../shared/dsh-contracts.js';
import type { OkxEnvironment } from '../../shared/types.js';

// ============================================================================
// Independent Read-Only OKX API Credentials & Request Signing
// Strictly GET-only for REST and Login-only for WS. Never signs write requests.
// ============================================================================

export const OKX_CREDENTIAL_REFS = {
  apiKey: 'OKX_AUTOPILOT_READONLY_API_KEY',
  secretKey: 'OKX_AUTOPILOT_READONLY_SECRET_KEY',
  passphrase: 'OKX_AUTOPILOT_READONLY_PASSPHRASE',
} as const;

export interface OkxEndpoints {
  readonly restBaseUrl: string;
  readonly publicWsUrl: string;
  readonly privateWsUrl: string;
  readonly businessWsUrl: string;
  readonly simulatedHeader?: '1';
}

export function getOkxEndpoints(env: OkxEnvironment): OkxEndpoints {
  if (env === 'demo') {
    return {
      restBaseUrl: 'https://www.okx.com',
      publicWsUrl: 'wss://wspap.okx.com:8443/ws/v5/public',
      privateWsUrl: 'wss://wspap.okx.com:8443/ws/v5/private',
      businessWsUrl: 'wss://wspap.okx.com:8443/ws/v5/business',
      simulatedHeader: '1',
    };
  }
  return {
    restBaseUrl: 'https://www.okx.com',
    publicWsUrl: 'wss://ws.okx.com:8443/ws/v5/public',
    privateWsUrl: 'wss://ws.okx.com:8443/ws/v5/private',
    businessWsUrl: 'wss://ws.okx.com:8443/ws/v5/business',
  };
}

export interface OkxReadOnlyCredentials {
  readonly apiKey: string;
  readonly secretKey: string;
  readonly passphrase: string;
}

export interface CredentialsDescriptor {
  readonly configured: boolean;
  readonly maskedApiKey?: string;
  readonly source?: string;
  readonly writable: boolean;
}

export class OkxCredentialManager {
  private fallbackMem = new Map<string, string>();

  constructor(private readonly ctx: HostContext) {}

  private service(): CredentialsService | undefined {
    return this.ctx.credentials ?? this.ctx.get<CredentialsService>('credentials');
  }

  /**
   * Resolve credentials per operation (never cached across operations,
   * matching DSH CredentialsService contract).
   */
  async resolve(): Promise<OkxReadOnlyCredentials | null> {
    const svc = this.service();
    if (svc) {
      const [apiKey, secretKey, passphrase] = await Promise.all([
        svc.resolve(OKX_CREDENTIAL_REFS.apiKey),
        svc.resolve(OKX_CREDENTIAL_REFS.secretKey),
        svc.resolve(OKX_CREDENTIAL_REFS.passphrase),
      ]);
      if (apiKey?.value && secretKey?.value && passphrase?.value) {
        return {
          apiKey: apiKey.value.trim(),
          secretKey: secretKey.value.trim(),
          passphrase: passphrase.value.trim(),
        };
      }
      return null;
    }

    const apiKey = this.fallbackMem.get(OKX_CREDENTIAL_REFS.apiKey) ?? process.env[OKX_CREDENTIAL_REFS.apiKey];
    const secretKey = this.fallbackMem.get(OKX_CREDENTIAL_REFS.secretKey) ?? process.env[OKX_CREDENTIAL_REFS.secretKey];
    const passphrase = this.fallbackMem.get(OKX_CREDENTIAL_REFS.passphrase) ?? process.env[OKX_CREDENTIAL_REFS.passphrase];
    if (apiKey && secretKey && passphrase) {
      return { apiKey: apiKey.trim(), secretKey: secretKey.trim(), passphrase: passphrase.trim() };
    }
    return null;
  }

  async describe(): Promise<CredentialsDescriptor> {
    const svc = this.service();
    if (svc) {
      const [kInfo, sInfo, pInfo] = await Promise.all([
        svc.describe(OKX_CREDENTIAL_REFS.apiKey),
        svc.describe(OKX_CREDENTIAL_REFS.secretKey),
        svc.describe(OKX_CREDENTIAL_REFS.passphrase),
      ]);
      return {
        configured: kInfo.configured && sInfo.configured && pInfo.configured,
        maskedApiKey: kInfo.masked,
        source: kInfo.source,
        writable: kInfo.writable && sInfo.writable && pInfo.writable,
      };
    }

    const resolved = await this.resolve();
    return {
      configured: resolved !== null,
      maskedApiKey: resolved ? maskSecret(resolved.apiKey) : undefined,
      source: resolved ? 'memory/env' : undefined,
      writable: true,
    };
  }

  async save(creds: OkxReadOnlyCredentials): Promise<void> {
    const apiKey = creds.apiKey.trim();
    const secretKey = creds.secretKey.trim();
    const passphrase = creds.passphrase.trim();
    if (!apiKey || !secretKey || !passphrase) {
      throw new Error('OKX read-only apiKey, secretKey, and passphrase must all be non-empty.');
    }

    const svc = this.service();
    if (svc) {
      await svc.set(OKX_CREDENTIAL_REFS.apiKey, apiKey);
      await svc.set(OKX_CREDENTIAL_REFS.secretKey, secretKey);
      await svc.set(OKX_CREDENTIAL_REFS.passphrase, passphrase);
      return;
    }

    this.fallbackMem.set(OKX_CREDENTIAL_REFS.apiKey, apiKey);
    this.fallbackMem.set(OKX_CREDENTIAL_REFS.secretKey, secretKey);
    this.fallbackMem.set(OKX_CREDENTIAL_REFS.passphrase, passphrase);
  }

  async clear(): Promise<void> {
    const svc = this.service();
    if (svc) {
      await Promise.all([
        svc.unset(OKX_CREDENTIAL_REFS.apiKey),
        svc.unset(OKX_CREDENTIAL_REFS.secretKey),
        svc.unset(OKX_CREDENTIAL_REFS.passphrase),
      ]);
      return;
    }
    this.fallbackMem.clear();
  }
}

/**
 * Sign an OKX v5 GET-only REST request.
 * Method is hard-locked to 'GET' to enforce the read-only boundary at code level.
 */
export function signOkxRestGet(
  creds: OkxReadOnlyCredentials,
  requestPath: string,
  env: OkxEnvironment,
  now: Date = new Date(),
): Record<string, string> {
  if (!requestPath.startsWith('/api/v5/')) {
    throw new Error(`Refusing to sign unexpected OKX path: ${requestPath}`);
  }
  const timestamp = now.toISOString();
  const prehash = `${timestamp}GET${requestPath}`;
  const sign = createHmac('sha256', creds.secretKey).update(prehash).digest('base64');

  const headers: Record<string, string> = {
    'OK-ACCESS-KEY': creds.apiKey,
    'OK-ACCESS-SIGN': sign,
    'OK-ACCESS-TIMESTAMP': timestamp,
    'OK-ACCESS-PASSPHRASE': creds.passphrase,
    'Content-Type': 'application/json',
  };
  if (env === 'demo') {
    headers['x-simulated-trading'] = '1';
  }
  return headers;
}

/**
 * Build an OKX v5 WebSocket login payload (read-only channel authentication).
 */
export function buildOkxWsLoginMessage(
  creds: OkxReadOnlyCredentials,
  nowMs: number = Date.now(),
): {
  op: 'login';
  args: [{ apiKey: string; passphrase: string; timestamp: string; sign: string }];
} {
  const timestamp = String(Math.floor(nowMs / 1000));
  const prehash = `${timestamp}GET/users/self/verify`;
  const sign = createHmac('sha256', creds.secretKey).update(prehash).digest('base64');
  return {
    op: 'login',
    args: [
      {
        apiKey: creds.apiKey,
        passphrase: creds.passphrase,
        timestamp,
        sign,
      },
    ],
  };
}

export function maskSecret(value: string): string {
  if (value.length <= 8) return '****';
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}
