-- Server secret for signing session cookies, made at random on first use when the deployment
-- has no BETTER_AUTH_SECRET set (apps/api/src/migrate.ts). Setting BETTER_AUTH_SECRET in the
-- Pages project overrides it. Anyone who can read this table can already read the sessions.
CREATE TABLE "app_secret" ("name" text not null primary key, "value" text not null);
