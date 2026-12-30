import { plainToInstance } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, isURL, MinLength, Min, validateSync } from 'class-validator';
import { parseAllowedHosts } from '../shared/network/allowedHosts.js';

function isDeployedNodeEnv(nodeEnv: string): boolean {
  return nodeEnv === 'production' || nodeEnv === 'staging';
}

export class EnvVars {
  @IsString()
  DATABASE_URL!: string;

  @IsOptional()
  @IsString()
  DATABASE_MIGRATION_URL?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  RLS_ENFORCE_ROLE_CHECK?: string;

  @IsOptional()
  @IsString()
  TENANT_CRYPTO_KEK?: string;

  @IsOptional()
  @IsString()
  TENANT_CRYPTO_KEK_ID?: string;

  @IsOptional()
  @IsString()
  TENANT_CRYPTO_KEK_RING?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  TENANT_CRYPTO_ENABLED?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  ORG_MAX_HIERARCHY_DEPTH?: number;

  @IsOptional()
  @IsIn(['bootstrap_only', 'legacy_full', 'disabled'])
  BOOTSTRAP_KEY_MODE?: string;

  @IsString()
  REDIS_URL!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  PORT: number = 3001;

  @IsIn(['development', 'test', 'staging', 'production'])
  NODE_ENV!: string;

  @IsString()
  @MinLength(32)
  ADMIN_BOOTSTRAP_KEY!: string;

  @IsString()
  @MinLength(32)
  EXPORT_URL_SIGNING_KEY!: string;

  @IsOptional()
  @IsString()
  CORS_ALLOWED_ORIGINS?: string;

  @IsOptional()
  @IsString()
  MAILER_PROVIDER?: string;

  @IsOptional()
  @IsString()
  AWS_REGION?: string;

  @IsOptional()
  @IsString()
  MAIL_FROM_ADDRESS?: string;

  @IsOptional()
  @IsString()
  WEBHOOK_HEADER_PREFIX?: string; // default 'X-TokenSvc'

  @IsOptional()
  @IsInt()
  @Min(1)
  WEBHOOK_TIMEOUT_MS?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  RECONCILER_SAMPLE_SIZE?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  CREDIT_RESERVATION_REAPER_INTERVAL_MS?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  CREDIT_RESERVATION_MAX_HOLD_MS?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  API_KEY_VERIFY_CACHE_TTL_MS?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  API_KEY_VERIFY_CACHE_MAX_ENTRIES?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  THROTTLE_ORG_RPS?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  THROTTLE_ADMIN_RPS?: number;

  @IsOptional()
  @IsString()
  OPS_INTEGRITY_RECIPIENTS?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  METERING_ENABLED?: string;

  @IsString()
  @MinLength(32)
  CURSOR_SIGNING_SECRET!: string;

  @IsString()
  PUBLIC_BASE_URL!: string;

  @IsOptional()
  @IsString()
  HOST?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  EXPORT_URL_TTL_SECONDS?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  CSV_STREAM_IDLE_TIMEOUT_MS?: number;

  @IsOptional()
  @IsIn(['true', 'false'])
  OTEL_ENABLED?: string;

  @IsOptional()
  @IsString()
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  OTEL_EXPORTER_OTLP_TIMEOUT?: number;

  @IsOptional()
  @IsIn(['true', 'false'])
  WEBHOOK_URL_POLICY_RELAXED?: string;

  /** Hosts on a private network that webhooks may go to; see {@link parseAllowedHosts}. */
  @IsOptional()
  @IsString()
  WEBHOOK_ALLOWED_HOSTS?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  DATABASE_SSL?: string;

  @IsOptional()
  @IsString()
  DATABASE_CA_CERT?: string;

  @IsOptional()
  @IsString()
  LOG_LEVEL?: string;

  @IsOptional()
  @IsIn(['anthropic', 'openai', 'google', 'openai-compatible'])
  AI_PROVIDER?: string;

  @IsOptional()
  @IsString()
  AI_MODEL?: string;

  @IsOptional()
  @IsString()
  AI_API_KEY?: string;

  @IsOptional()
  @IsString()
  AI_BASE_URL?: string;

  @IsOptional()
  @IsString()
  AI_ENCRYPTION_KEY?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  AI_MAX_STEPS?: number;

  @IsOptional()
  @IsInt()
  @Min(100)
  AI_MAX_TOKENS?: number;

  @IsOptional()
  @IsString()
  AI_MAX_COST_USD?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  AI_MCP_ENABLED?: string;

  @IsOptional()
  @IsIn(['auto', 'custom', 'oauth', 'standalone'])
  MCP_AUTH_MODE?: string;

  @IsOptional()
  @IsString()
  MCP_OAUTH_ISSUER?: string;

  @IsOptional()
  @IsString()
  MCP_OAUTH_JWKS_URI?: string;

  @IsOptional()
  @IsString()
  MCP_OAUTH_RESOURCE?: string;

  @IsOptional()
  @IsString()
  MCP_OAUTH_AUDIENCE?: string;

  @IsOptional()
  @IsString()
  MCP_OAUTH_SCOPES_CLAIM?: string;

  @IsOptional()
  @IsString()
  MCP_OAUTH_ROLE_CLAIM?: string;

  @IsOptional()
  @IsString()
  MCP_OAUTH_ORG_CLAIM?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  MCP_ADMIN_READONLY?: string;

  @IsOptional()
  @IsString()
  AI_SELF_METER_ORG_ID?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  THROTTLE_AI_RPM?: number;

  @IsOptional()
  @IsInt()
  @Min(1000)
  AI_TIMEOUT_MS?: number;
}

export function validateEnv(config: Record<string, unknown>) {
  const validated = plainToInstance(EnvVars, config, { enableImplicitConversion: true });
  const errors = validateSync(validated, { skipMissingProperties: false });
  if (errors.length) throw new Error(`Env validation failed: ${errors.toString()}`);

  try {
    parseAllowedHosts(validated.WEBHOOK_ALLOWED_HOSTS);
  } catch (err) {
    throw new Error(`Env validation failed: WEBHOOK_ALLOWED_HOSTS ${(err as Error).message}`, { cause: err });
  }
  if (isDeployedNodeEnv(validated.NODE_ENV) && !isURL(validated.PUBLIC_BASE_URL, { require_tld: true, protocols: ['https'], require_protocol: true })) {
    throw new Error(`Env validation failed: PUBLIC_BASE_URL must be an https URL with a TLD in production (got '${validated.PUBLIC_BASE_URL}')`);
  }
  if (isDeployedNodeEnv(validated.NODE_ENV) && (!validated.CORS_ALLOWED_ORIGINS || validated.CORS_ALLOWED_ORIGINS.trim() === '')) {
    throw new Error('Env validation failed: CORS_ALLOWED_ORIGINS must be set in production');
  }
  if (validated.NODE_ENV === 'production' && validated.DATABASE_SSL === 'true' && !validated.DATABASE_CA_CERT) {
    throw new Error('Env validation failed: DATABASE_CA_CERT must be set when DATABASE_SSL=true in production.');
  }
  if (isDeployedNodeEnv(validated.NODE_ENV) && validated.WEBHOOK_URL_POLICY_RELAXED === 'true') {
    throw new Error('Env validation failed: WEBHOOK_URL_POLICY_RELAXED must not be true in production.');
  }
  if (validated.NODE_ENV === 'production' && validated.DATABASE_SSL !== 'true') {
    throw new Error('Env validation failed: DATABASE_SSL must be "true" in production.');
  }
  if (validated.AI_ENCRYPTION_KEY && !/^[0-9a-fA-F]{64}$/.test(validated.AI_ENCRYPTION_KEY)) {
    throw new Error('Env validation failed: AI_ENCRYPTION_KEY must be a 64-char (32-byte) hex string.');
  }
  return validated;
}
