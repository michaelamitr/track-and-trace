#!/bin/sh
# Creates the SLA Monitoring database and its roles.
#
# The Postgres image runs scripts in /docker-entrypoint-initdb.d only on the
# first start with an empty data volume. On a volume that already has
# shipment_db and tracking_db, run this script once by hand; the existing data is kept:
#
#   docker compose up -d --wait postgres
#   docker compose exec postgres sh /docker-entrypoint-initdb.d/03-sla.sh
#
# The first command recreates the container with the new password variables
# from .env (the volume stays).
#
# Roles:
#   sla_owner   owns sla_db and schema public, runs migrations.
#   sla_service reads and writes data only, never changes the structure.
#
# Passwords are read from the environment into psql variables with \getenv,
# so they never appear on a command line or in the output.
set -eu

: "${SLA_OWNER_PASSWORD:?SLA_OWNER_PASSWORD is not set}"
: "${SLA_SERVICE_PASSWORD:?SLA_SERVICE_PASSWORD is not set}"

psql -v ON_ERROR_STOP=1 --no-psqlrc --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv owner_password SLA_OWNER_PASSWORD
\getenv service_password SLA_SERVICE_PASSWORD

CREATE ROLE sla_owner LOGIN PASSWORD :'owner_password';
CREATE ROLE sla_service LOGIN PASSWORD :'service_password';

CREATE DATABASE sla_db OWNER sla_owner;

REVOKE CONNECT ON DATABASE sla_db FROM PUBLIC;
GRANT CONNECT ON DATABASE sla_db TO sla_owner, sla_service;
SQL

psql -v ON_ERROR_STOP=1 --no-psqlrc --username "$POSTGRES_USER" --dbname sla_db <<'SQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO sla_service;

ALTER DEFAULT PRIVILEGES FOR ROLE sla_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO sla_service;
ALTER DEFAULT PRIVILEGES FOR ROLE sla_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO sla_service;
SQL
