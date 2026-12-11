#!/bin/sh
# Creates the Notification database and its roles.
#
# The Postgres image runs scripts in /docker-entrypoint-initdb.d only on the
# first start with an empty data volume. On a volume that already has the
# other databases, run this script once by hand; the existing data is kept:
#
#   docker compose up -d --wait postgres
#   docker compose exec postgres sh /docker-entrypoint-initdb.d/04-notification.sh
#
# The first command recreates the container with the new password variables
# from .env (the volume stays).
#
# Roles:
#   notification_owner   owns notification_db and schema public, runs migrations.
#   notification_service reads and writes data only, never changes the structure.
#
# Passwords are read from the environment into psql variables with \getenv,
# so they never appear on a command line or in the output.
set -eu

: "${NOTIFICATION_OWNER_PASSWORD:?NOTIFICATION_OWNER_PASSWORD is not set}"
: "${NOTIFICATION_SERVICE_PASSWORD:?NOTIFICATION_SERVICE_PASSWORD is not set}"

psql -v ON_ERROR_STOP=1 --no-psqlrc --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv owner_password NOTIFICATION_OWNER_PASSWORD
\getenv service_password NOTIFICATION_SERVICE_PASSWORD

CREATE ROLE notification_owner LOGIN PASSWORD :'owner_password';
CREATE ROLE notification_service LOGIN PASSWORD :'service_password';

CREATE DATABASE notification_db OWNER notification_owner;

REVOKE CONNECT ON DATABASE notification_db FROM PUBLIC;
GRANT CONNECT ON DATABASE notification_db TO notification_owner, notification_service;
SQL

psql -v ON_ERROR_STOP=1 --no-psqlrc --username "$POSTGRES_USER" --dbname notification_db <<'SQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO notification_service;

ALTER DEFAULT PRIVILEGES FOR ROLE notification_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO notification_service;
ALTER DEFAULT PRIVILEGES FOR ROLE notification_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO notification_service;
SQL
