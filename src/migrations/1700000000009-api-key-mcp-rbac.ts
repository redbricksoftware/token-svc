import { MigrationInterface, QueryRunner } from 'typeorm';

export class ApiKeyMcpRbac1700000000009 implements MigrationInterface {
  name = 'ApiKeyMcpRbac1700000000009';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "mcp_role" varchar(32) NULL;`);
    await q.query(`ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "mcp_scopes" text[] NULL;`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "api_keys" DROP COLUMN IF EXISTS "mcp_scopes";`);
    await q.query(`ALTER TABLE "api_keys" DROP COLUMN IF EXISTS "mcp_role";`);
  }
}
