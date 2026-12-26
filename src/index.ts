export { TokenSvcCoreModule, type EmbeddedTokenSvcOptions } from './embedded/token-svc-core.module.js';
export { createEmbeddedTokenSvc, wrapEmbeddedContext, type EmbeddedTokenSvc } from './embedded/embedded-client.js';
export {
  getRlsPrincipal,
  runAsAdmin,
  runUnauthenticated,
  runWithOrg,
  runWithOrgSubtree,
  runWithRlsPrincipal,
  RlsContextMismatchError,
  type RlsPrincipal,
} from './db/rls/rls-context.js';
export { installRlsOnDataSource } from './db/rls/rls-query-runner.js';
export {
  KEY_WRAPPING_PROVIDER,
  LocalAesGcmKekProvider,
  type KeyWrappingProvider,
  type WrappedKeyResult,
} from './crypto/key-wrapping.provider.js';
export { TenantCryptoService } from './crypto/tenant-crypto.service.js';
export { MIGRATIONS } from './migrations/index.js';
export { ENTITIES } from './data-source.js';
export { runMigrations } from './db/runMigrations.js';
