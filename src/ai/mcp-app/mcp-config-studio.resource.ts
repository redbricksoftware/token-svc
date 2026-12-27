import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Injectable, UseGuards } from '@nestjs/common';
import { Resource } from '@nestjs/mcp';
import { McpScopes } from '../mcp/mcp-auth.types.js';
import { McpScopeGuard } from '../mcp/mcp-scope.guard.js';

export const CONFIG_STUDIO_RESOURCE_URI = 'ui://token-svc/config-studio.html';

const DEFAULT_ASSET_PATH = fileURLToPath(new URL('./assets/config-studio.html', import.meta.url));

@Injectable()
@UseGuards(McpScopeGuard)
export class McpConfigStudioResource {
  @McpScopes('token:admin:read')
  @Resource({
    uri: CONFIG_STUDIO_RESOURCE_URI,
    name: 'Token Service Configuration Studio',
    description:
      'Interactive draft configuration review, before/after diff, and authoritative Gross-to-Net pricing & discount calculator.',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: { prefersBorder: false },
      'com.google.antigravity/ui': { scrollable: true },
    },
  })
  async getConfigStudioHtml(): Promise<string> {
    const overridePath = process.env.TOKEN_SVC_MCP_APP_HTML_PATH?.trim();
    const targetPath = overridePath || DEFAULT_ASSET_PATH;
    return readFile(targetPath, 'utf8');
  }
}
