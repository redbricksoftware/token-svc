-- The two roles of the service. Run this once in the database of the service, before the first
-- migration, as a role that may create roles and that owns the database (or as a superuser).
-- Then give both roles a password, for example with \password in psql.
--
-- The names are examples, but see STANDALONE.md if the runtime role has another one.

-- Owns the tables and runs the migrations: DATABASE_MIGRATION_URL.
CREATE ROLE token_svc_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;

-- The running service: DATABASE_URL. Never a member of the owner.
CREATE ROLE token_svc_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;

-- The first migration runs CREATE EXTENSION IF NOT EXISTS pgcrypto, which needs CREATE on the
-- database unless the extension is there already.
DO $$ BEGIN EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO token_svc_owner', current_database()); END $$;
DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO token_svc_app', current_database()); END $$;
GRANT USAGE, CREATE ON SCHEMA public TO token_svc_owner;
GRANT USAGE ON SCHEMA public TO token_svc_app;
