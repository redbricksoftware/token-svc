-- Creates the dedicated non-superuser, NOBYPASSRLS runtime role for token-svc.
-- Migrations run as the owner/migrator role (DATABASE_MIGRATION_URL); runtime
-- connections use token_svc_app (DATABASE_URL) so PostgreSQL RLS is enforced.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'token_svc_app') THEN
    CREATE ROLE token_svc_app LOGIN PASSWORD 'token_svc_app_dev_password'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO token_svc_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO token_svc_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO token_svc_app;
