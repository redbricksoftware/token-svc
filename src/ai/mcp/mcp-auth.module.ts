import { Module, type DynamicModule, type Provider, type Type } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module.js';
import { McpAuthService } from './mcp-auth.service.js';
import { MCP_AUTH_VALIDATOR, type McpAuthValidator } from './mcp-auth.types.js';
import { McpScopeGuard } from './mcp-scope.guard.js';

@Module({
  imports: [AuthModule],
  providers: [McpAuthService, McpScopeGuard],
  exports: [McpAuthService, McpScopeGuard],
})
export class McpAuthModule {
  static register(authValidator?: McpAuthValidator | Type<McpAuthValidator>): DynamicModule {
    const validatorProviders: Provider[] = [];
    if (authValidator) {
      if (typeof authValidator === 'function') {
        validatorProviders.push({ provide: MCP_AUTH_VALIDATOR, useClass: authValidator });
      } else {
        validatorProviders.push({ provide: MCP_AUTH_VALIDATOR, useValue: authValidator });
      }
    }

    return {
      module: McpAuthModule,
      global: true,
      imports: [AuthModule],
      providers: [...validatorProviders, McpAuthService, McpScopeGuard],
      exports: [...validatorProviders, McpAuthService, McpScopeGuard],
    };
  }
}
