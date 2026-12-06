import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve as resolvePath } from 'node:path';
import { getService, type CredentialsService, type HostContext } from '../../shared/dsh-contracts.js';
import {
  DEFAULT_CREDENTIALS_FILE_PATH,
  type CredentialsFileStatus,
  type OkxEnvironment,
} from '../../shared/types.js';

// ============================================================================
// Independent Read-Only OKX API Credentials & Request Signing
// Primary source: user-edited standalone token JSON file (hot-read per call).
// Fallback: env vars or DSH ctx.credentials.
// Strictly GET-only for REST and Login-only for WS. Never signs write requests.
// ============================================================================

export const OKX_CREDENTIAL_REFS = {
  apiKey: 'OKX_AUTOPILOT_READONLY_API_KEY',
  secretKey: 'OKX_AUTOPILOT_READONLY_SECRET_KEY',
  passphrase: 'OKX_AUTOPILOT_READONLY_PASSPHRASE',
} as const;

export const OKX_CREDENTIALS_FILE_ENV = 'OKX_AUTOPILOT_CREDENTIALS_FILE';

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
  readonly status: CredentialsFileStatus;
  readonly filePath: string;
  readonly resolvedPath: string;
  readonly maskedApiKey?: string;
  readonly source?: string;
  readonly error?: string;
}

export function expandCredentialsPath(rawPath: string): string {
  const trimmed = rawPath.trim() || DEFAULT_CREDENTIALS_FILE_PATH;
  if (trimmed === '~') {
    return homedir();
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolvePath(homedir(), trimmed.slice(2));
  }
  return resolvePath(process.cwd(), trimmed);
}

interface FileReadOutcome {
  readonly status: CredentialsFileStatus;
  readonly creds: OkxReadOnlyCredentials | null;
  readonly error?: string;
}

function readCredentialsFromFile(resolvedPath: string): FileReadOutcome {
  if (!existsSync(resolvedPath)) {
    return {
      status: 'file_not_found',
      creds: null,
      error: `令牌文件不存在: ${resolvedPath}`,
    };
  }

  let rawText: string;
  try {
    rawText = readFileSync(resolvedPath, 'utf8');
  } catch (err) {
    return {
      status: 'read_error',
      creds: null,
      error: `无法读取令牌文件: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      status: 'invalid_json',
      creds: null,
      error: `令牌文件 JSON 格式错误: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      status: 'invalid_json',
      creds: null,
      error: '令牌文件根元素必须是 JSON 对象 { apiKey, secretKey, passphrase }。',
    };
  }

  const obj = parsed as Record<string, unknown>;
  const apiKey = typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '';
  const secretKey = typeof obj.secretKey === 'string' ? obj.secretKey.trim() : '';
  const passphrase = typeof obj.passphrase === 'string' ? obj.passphrase.trim() : '';

  const missing: string[] = [];
  if (!apiKey) missing.push('apiKey');
  if (!secretKey) missing.push('secretKey');
  if (!passphrase) missing.push('passphrase');

  if (missing.length > 0) {
    return {
      status: 'missing_fields',
      creds: null,
      error: `令牌文件缺少或留空字段: ${missing.join(', ')}`,
    };
  }

  return {
    status: 'configured',
    creds: { apiKey, secretKey, passphrase },
  };
}

export interface OkxCredentialManagerOptions {
  readonly getFilePath?: () => string;
}

export class OkxCredentialManager {
  private fallbackMem: OkxReadOnlyCredentials | null = null;
  private readonly getFilePath: () => string;

  constructor(
    private readonly ctx: HostContext,
    options: OkxCredentialManagerOptions = {},
  ) {
    this.getFilePath =
      options.getFilePath ??
      (() => process.env[OKX_CREDENTIALS_FILE_ENV] || DEFAULT_CREDENTIALS_FILE_PATH);
  }

  private service(): CredentialsService | undefined {
    return getService<CredentialsService>(this.ctx, 'credentials');
  }

  getConfiguredFilePath(): { readonly filePath: string; readonly resolvedPath: string } {
    const envOverride = process.env[OKX_CREDENTIALS_FILE_ENV]?.trim();
    const filePath = envOverride || this.getFilePath().trim() || DEFAULT_CREDENTIALS_FILE_PATH;
    return {
      filePath,
      resolvedPath: expandCredentialsPath(filePath),
    };
  }

  /**
   * Resolve read-only credentials per operation (hot-reads the standalone file
   * so manual edits take effect without restarting DSH).
   */
  async resolve(): Promise<OkxReadOnlyCredentials | null> {
    // 1. Standalone user-edited token file (primary)
    const { resolvedPath } = this.getConfiguredFilePath();
    const fileRes = readCredentialsFromFile(resolvedPath);
    if (fileRes.creds) {
      return fileRes.creds;
    }

    // 2. Programmatic in-memory override (used in unit tests)
    if (this.fallbackMem) {
      return this.fallbackMem;
    }

    // 3. Optional DSH ctx.credentials / process.env fallback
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
    }

    const envKey = process.env[OKX_CREDENTIAL_REFS.apiKey]?.trim();
    const envSec = process.env[OKX_CREDENTIAL_REFS.secretKey]?.trim();
    const envPass = process.env[OKX_CREDENTIAL_REFS.passphrase]?.trim();
    if (envKey && envSec && envPass) {
      return { apiKey: envKey, secretKey: envSec, passphrase: envPass };
    }

    return null;
  }

  async describe(): Promise<CredentialsDescriptor> {
    const { filePath, resolvedPath } = this.getConfiguredFilePath();
    const fileRes = readCredentialsFromFile(resolvedPath);

    if (fileRes.creds) {
      return {
        configured: true,
        status: 'configured',
        filePath,
        resolvedPath,
        maskedApiKey: maskSecret(fileRes.creds.apiKey),
        source: 'token_file',
      };
    }

    // If the file exists but has parse/field errors, surface that diagnostic directly
    if (fileRes.status !== 'file_not_found') {
      return {
        configured: false,
        status: fileRes.status,
        filePath,
        resolvedPath,
        source: 'token_file',
        error: fileRes.error,
      };
    }

    // Check optional fallback (env / DSH credentials / test memory)
    const fallback = await this.resolve();
    if (fallback) {
      return {
        configured: true,
        status: 'configured',
        filePath,
        resolvedPath,
        maskedApiKey: maskSecret(fallback.apiKey),
        source: 'fallback_env_or_dsh',
      };
    }

    return {
      configured: false,
      status: 'file_not_found',
      filePath,
      resolvedPath,
      error: fileRes.error,
    };
  }

  /**
   * Create a blank read-only credential template file at the configured path
   * if it does not already exist (never overwrites an existing file).
   */
  initTemplateFile(): { readonly created: boolean; readonly resolvedPath: string; readonly message: string } {
    const { resolvedPath } = this.getConfiguredFilePath();
    if (existsSync(resolvedPath)) {
      return {
        created: false,
        resolvedPath,
        message: `令牌文件已存在，未覆盖：${resolvedPath}`,
      };
    }

    const dir = dirname(resolvedPath);
    mkdirSync(dir, { recursive: true });
    const template = {
      _comment: '请仅填入 OKX 只读权限 API Key / SecretKey / Passphrase；编辑保存后在面板点击「重新加载令牌文件」即可生效。',
      apiKey: '',
      secretKey: '',
      passphrase: '',
    };
    writeFileSync(resolvedPath, `${JSON.stringify(template, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    return {
      created: true,
      resolvedPath,
      message: `已生成空白只读令牌模板：${resolvedPath}，请使用文本编辑器填入只读密钥后点击重新加载。`,
    };
  }

  /**
   * Direct in-memory setter (primarily for automated unit tests).
   */
  setMemoryOverride(creds: OkxReadOnlyCredentials | null): void {
    this.fallbackMem = creds;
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
