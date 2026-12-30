import 'reflect-metadata';
import { validateEnv } from './env.validation.js';

const base = {
  DATABASE_URL: 'postgres://x',
  REDIS_URL: 'redis://x',
  NODE_ENV: 'test',
  ADMIN_BOOTSTRAP_KEY: 'k'.repeat(32),
  EXPORT_URL_SIGNING_KEY: 'j'.repeat(32),
  CURSOR_SIGNING_SECRET: 's'.repeat(32),
  PUBLIC_BASE_URL: 'http://localhost:3001',
};

const prodTls = { DATABASE_SSL: 'true', DATABASE_CA_CERT: 'base64-ca-cert-placeholder' };

describe('validateEnv', () => {
  it('passes with only the required vars set (no Stripe or SVC vars needed)', () => {
    expect(() => validateEnv({ ...base })).not.toThrow();
  });

  it('passes in production with HTTPS PUBLIC_BASE_URL, CORS, and TLS (no Stripe or SVC vars needed)', () => {
    const prod = {
      ...base,
      NODE_ENV: 'production',
      PUBLIC_BASE_URL: 'https://billing.example.com',
      CORS_ALLOWED_ORIGINS: 'https://app.example.com',
      ...prodTls,
    };
    expect(() => validateEnv(prod)).not.toThrow();
  });

  it('accepts optional WEBHOOK_HEADER_PREFIX', () => {
    expect(() => validateEnv({ ...base, WEBHOOK_HEADER_PREFIX: 'X-Acme' })).not.toThrow();
  });

  it('enforces METERING_ENABLED values', () => {
    expect(() => validateEnv({ ...base, METERING_ENABLED: 'true' })).not.toThrow();
    expect(() => validateEnv({ ...base, METERING_ENABLED: 'false' })).not.toThrow();
    expect(() => validateEnv({ ...base, METERING_ENABLED: 'maybe' })).toThrow(/Env validation failed/);
  });

  it('requires >= 32 char secrets', () => {
    expect(() => validateEnv({ ...base, ADMIN_BOOTSTRAP_KEY: 'short' })).toThrow(/Env validation failed/);
    expect(() => validateEnv({ ...base, EXPORT_URL_SIGNING_KEY: 'short' })).toThrow(/Env validation failed/);
    expect(() => validateEnv({ ...base, CURSOR_SIGNING_SECRET: 'short' })).toThrow(/Env validation failed/);
  });

  it('requires HTTPS PUBLIC_BASE_URL with TLD and CORS_ALLOWED_ORIGINS in prod/staging', () => {
    for (const env of ['production', 'staging']) {
      const deployed = { ...base, NODE_ENV: env, CORS_ALLOWED_ORIGINS: 'https://app.example.com', ...prodTls };
      expect(() => validateEnv({ ...deployed, PUBLIC_BASE_URL: 'http://localhost:3001' })).toThrow(/PUBLIC_BASE_URL/);
      expect(() => validateEnv({ ...base, NODE_ENV: env, PUBLIC_BASE_URL: 'https://billing.example.com', ...prodTls })).toThrow(/CORS_ALLOWED_ORIGINS/);
    }
  });

  it('rejects WEBHOOK_URL_POLICY_RELAXED=true in prod/staging', () => {
    for (const env of ['production', 'staging']) {
      const deployed = { ...base, NODE_ENV: env, PUBLIC_BASE_URL: 'https://billing.example.com', CORS_ALLOWED_ORIGINS: 'https://app.example.com', ...prodTls, WEBHOOK_URL_POLICY_RELAXED: 'true' };
      expect(() => validateEnv(deployed)).toThrow(/WEBHOOK_URL_POLICY_RELAXED/);
    }
  });

  it('takes WEBHOOK_ALLOWED_HOSTS in production, and stops at an entry it cannot read', () => {
    const prod = { ...base, NODE_ENV: 'production', PUBLIC_BASE_URL: 'https://billing.example.com', CORS_ALLOWED_ORIGINS: 'https://app.example.com', ...prodTls };
    expect(() => validateEnv({ ...prod, WEBHOOK_ALLOWED_HOSTS: 'app:3000,10.0.0.5' })).not.toThrow();
    expect(() => validateEnv({ ...prod, WEBHOOK_ALLOWED_HOSTS: '' })).not.toThrow();
    for (const bad of ['*.corp', 'http://app', '10.0.0.0/8', '169.254.169.254']) {
      expect(() => validateEnv({ ...prod, WEBHOOK_ALLOWED_HOSTS: `app,${bad}` })).toThrow(`WEBHOOK_ALLOWED_HOSTS '${bad}'`);
    }
  });

  it('requires DATABASE_SSL=true and DATABASE_CA_CERT in production', () => {
    const prod = { ...base, NODE_ENV: 'production', PUBLIC_BASE_URL: 'https://billing.example.com', CORS_ALLOWED_ORIGINS: 'https://app.example.com' };
    expect(() => validateEnv({ ...prod, DATABASE_SSL: 'false' })).toThrow(/DATABASE_SSL/);
    expect(() => validateEnv(prod)).toThrow(/DATABASE_SSL/);
    expect(() => validateEnv({ ...prod, DATABASE_SSL: 'true' })).toThrow(/DATABASE_CA_CERT/);
  });

  it.each(['Production', 'PRODUCTION', 'prod', 'staging ', 'live', ''])('refuses invalid NODE_ENV %j', (NODE_ENV) => {
    expect(() => validateEnv({ ...base, NODE_ENV })).toThrow(/NODE_ENV.*isIn/s);
  });
});
