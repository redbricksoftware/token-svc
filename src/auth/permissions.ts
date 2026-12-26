import {
  ALL_API_KEY_PERMISSIONS,
  ApiKeyClassENUM,
  ApiKeyScopeModeENUM,
  type ApiKeyPermission,
} from '@redbricksoftware/token-svc-sdk/types';

export { ALL_API_KEY_PERMISSIONS, type ApiKeyPermission };

export const ORG_RUNTIME_DEFAULT_PERMISSIONS: readonly ApiKeyPermission[] = [
  'usage:write',
  'usage:read',
  'meters:write',
  'meters:read',
  'credit:reserve',
  'credit:read',
  'entitlements:read',
];

export const ORG_ADMIN_DEFAULT_PERMISSIONS: readonly ApiKeyPermission[] = [
  ...ORG_RUNTIME_DEFAULT_PERMISSIONS,
  'org:manage',
  'org:keys:manage',
  'org:caps:write',
  'org:webhooks:write',
  'org:exports:read',
  'org:children:manage',
  'org:crypto:manage',
];

export const BOOTSTRAP_ONLY_PERMISSIONS: readonly ApiKeyPermission[] = [
  'orgs:provision',
  'platform:keys:manage',
];

export const FULL_PLATFORM_PERMISSIONS: readonly ApiKeyPermission[] = [
  ...ALL_API_KEY_PERMISSIONS,
];

export function defaultPermissionsForKeyClass(keyClass: ApiKeyClassENUM): ApiKeyPermission[] {
  switch (keyClass) {
    case ApiKeyClassENUM.ORG_RUNTIME:
      return [...ORG_RUNTIME_DEFAULT_PERMISSIONS];
    case ApiKeyClassENUM.ORG_ADMIN:
      return [...ORG_ADMIN_DEFAULT_PERMISSIONS];
    case ApiKeyClassENUM.PLATFORM_OPS:
      return [...FULL_PLATFORM_PERMISSIONS];
  }
}

export function defaultScopeModeForKeyClass(keyClass: ApiKeyClassENUM): ApiKeyScopeModeENUM {
  switch (keyClass) {
    case ApiKeyClassENUM.ORG_RUNTIME:
      return ApiKeyScopeModeENUM.SINGLE_ORG;
    case ApiKeyClassENUM.ORG_ADMIN:
      return ApiKeyScopeModeENUM.ORG_SUBTREE;
    case ApiKeyClassENUM.PLATFORM_OPS:
      return ApiKeyScopeModeENUM.PLATFORM;
  }
}

export const PERMISSION_PRESETS: Record<string, readonly ApiKeyPermission[]> = {
  runtime: ORG_RUNTIME_DEFAULT_PERMISSIONS,
  org_admin: ORG_ADMIN_DEFAULT_PERMISSIONS,
  billing_ops: ['billing:submit', 'billing:read', 'org:exports:read'],
  catalog_ops: ['catalog:write', 'plans:write'],
  org_provisioner: ['orgs:provision', 'org:manage', 'org:children:manage'],
  recon_auditor: ['recon:read', 'billing:read', 'usage:read'],
  key_manager: ['platform:keys:manage', 'org:keys:manage'],
  bootstrap_only: BOOTSTRAP_ONLY_PERMISSIONS,
};
