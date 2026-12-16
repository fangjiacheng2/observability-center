# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0
#
#    Licensed under the Apache License, Version 2.0 (the "License"); you may
#    not use this file except in compliance with the License. You may obtain
#    a copy of the License at
#
#         http://www.apache.org/licenses/LICENSE-2.0
#
#    Unless required by applicable law or agreed to in writing, software
#    distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
#    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
#    License for the specific language governing permissions and limitations
#    under the License.

"""Workflow run summaries kept in a relational database.

The store is optional. Until a database is configured (``OBS_PG_DSN`` or ``OBS_MYSQL_DSN``, or the profile in
``etc/conf/db`` that ``dbconfig`` resolves) the service keeps deriving the list from the run reports and the traces on
every request. With a database it reads the list from the table, which keeps the summaries of runs whose traces have expired.

PostgreSQL (``psycopg2``) and MySQL (``pymysql``) are supported. They differ in the statements that create the table and save a row, in the way JSON and booleans are written and read, and in where timestamps keep their zone: PostgreSQL stores the zone with the timestamp, MySQL stores UTC without one. The queries are standard SQL and shared. The store offers the same methods for both.
"""

import json
import os
import re
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone

from .dbconfig import connection_settings, describe, mysql_params

TABLE = "observability_workflow_run"
SUMMARY_KEYS = ("automated", "stepCount", "totalStepCount", "tokens", "summaryStatus")
INSERT_COLUMNS = ("run_id", "workflow_id", "workflow_type", "name", "status", "started_at", "duration_ms",
                   "span_count", "trace_id", "agents", "automated", "step_count", "total_step_count", "tokens",
                   "summary_status", "synced_at")

SCHEMA = """
CREATE TABLE IF NOT EXISTS observability_workflow_run (
    run_id           text PRIMARY KEY,
    workflow_id      text NOT NULL,
    workflow_type    text NOT NULL,
    name             text NOT NULL,
    status           text NOT NULL,
    started_at       timestamptz NOT NULL,
    duration_ms      bigint NOT NULL,
    span_count       integer NOT NULL,
    trace_id         text NOT NULL,
    agents           jsonb NOT NULL,
    automated        boolean,
    step_count       integer,
    total_step_count integer,
    tokens           jsonb,
    summary_status   text NOT NULL,
    synced_at        timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS observability_workflow_run_started_at ON observability_workflow_run (started_at);
CREATE INDEX IF NOT EXISTS observability_workflow_run_trace_id ON observability_workflow_run (trace_id);
CREATE INDEX IF NOT EXISTS observability_workflow_run_workflow_id ON observability_workflow_run (workflow_id);
"""

SCHEMA_MYSQL = (
    """
    CREATE TABLE IF NOT EXISTS observability_workflow_run (
        run_id           varchar(128) PRIMARY KEY,
        workflow_id      varchar(255) NOT NULL,
        workflow_type    varchar(255) NOT NULL,
        name             varchar(512) NOT NULL,
        status           varchar(64) NOT NULL,
        started_at       datetime(6) NOT NULL,
        duration_ms      bigint NOT NULL,
        span_count       integer NOT NULL,
        trace_id         varchar(128) NOT NULL,
        agents           json NOT NULL,
        automated        tinyint(1),
        step_count       integer,
        total_step_count integer,
        tokens           json,
        summary_status   varchar(64) NOT NULL,
        synced_at        datetime(6) NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    """,
    "CREATE INDEX observability_workflow_run_started_at ON observability_workflow_run (started_at)",
    "CREATE INDEX observability_workflow_run_trace_id ON observability_workflow_run (trace_id)",
    "CREATE INDEX observability_workflow_run_workflow_id ON observability_workflow_run (workflow_id)",
)

UPSERT = """
INSERT INTO observability_workflow_run ({columns})
VALUES ({placeholders})
ON CONFLICT (run_id) DO UPDATE SET {assignments}
""".format(
    columns=", ".join(INSERT_COLUMNS),
    placeholders=", ".join(["%s"] * len(INSERT_COLUMNS)),
    assignments=", ".join(column + " = EXCLUDED." + column for column in INSERT_COLUMNS if column != "run_id"),
)
UPSERT_MYSQL = """
INSERT INTO observability_workflow_run ({columns})
VALUES ({placeholders})
ON DUPLICATE KEY UPDATE {assignments}
""".format(
    columns=", ".join(INSERT_COLUMNS),
    placeholders=", ".join(["%s"] * len(INSERT_COLUMNS)),
    assignments=", ".join(column + " = VALUES(" + column + ")" for column in INSERT_COLUMNS if column != "run_id"),
)

SCHEMAS = {"postgresql": SCHEMA, "mysql": SCHEMA_MYSQL}
UPSERTS = {"postgresql": UPSERT, "mysql": UPSERT_MYSQL}

SELECT_BY_RUN = ("SELECT {columns} FROM {table} WHERE trace_id = %s OR run_id = %s "
                 "ORDER BY started_at DESC LIMIT 1")
SELECT_BY_WORKFLOW = "SELECT {columns} FROM {table} WHERE workflow_id = %s ORDER BY started_at DESC LIMIT 1"
SELECT_LAST_SYNC = "SELECT max(synced_at) FROM {table}"
SELECT_COLUMNS = "SELECT {columns} FROM {table}"
MAINTENANCE_DATABASES = {"postgresql": "postgres", "mysql": "information_schema"}
NAME_LIMITS = {"postgresql": (63, "bytes"), "mysql": (64, "characters")}
DUPLICATE_DATABASE = "3D000"
INSUFFICIENT_PRIVILEGE = "42501"
MYSQL_DATABASE_EXISTS = 1007
MYSQL_ACCESS_DENIED = 1044
MYSQL_INDEX_EXISTS = 1061


class StorageUnavailable(RuntimeError):
    """The workflow store did not answer a query, or refused what was asked of it.

    ``sqlstate`` is the code of the refusal when the server gave one: the SQLSTATE on PostgreSQL, the
    error number on MySQL.
    """

    def __init__(self, message, sqlstate=None):
        super().__init__(message)
        self.sqlstate = sqlstate


class DatabaseMissing(StorageUnavailable):
    """The database of the store does not exist and the service could not create it."""


class InvalidQuery(ValueError):
    """A list request carries a value the service cannot interpret."""


def parse_timestamp(value):
    """ISO 8601 timestamp to an aware datetime; a timestamp without a zone is taken as UTC."""
    text = str(value).strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as error:
        raise InvalidQuery("invalid timestamp: {!r}".format(value)) from error
    return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed


def parse_time_range(query):
    """The requested window: ``from`` is inclusive and ``to`` is exclusive.

    Adjacent periods therefore never share a run, whichever side of midnight it started on.
    A bound may be a calendar date (``2026-12-14``) instead of a timestamp: it is midnight of that
    day in the zone named by ``timeZoneOffset`` (``+08:00``; UTC when the request does not name one).
    """
    zone = parse_zone_offset(query.get("timeZoneOffset"))
    start = parse_time_bound(query["from"], zone) if query.get("from") else None
    end = parse_time_bound(query["to"], zone) if query.get("to") else None
    if start and end and start > end:
        raise InvalidQuery("'from' must not be later than 'to'")
    return start, end


def parse_zone_offset(value):
    """The zone of a calendar date: ``+08:00``, ``-0500`` or ``Z``; absent or empty means UTC."""
    text = str(value or "").strip()
    if not text:
        return timezone.utc
    if not re.fullmatch(r"(?:Z|[+-]\d{2}:?\d{2})", text):
        raise InvalidQuery("'timeZoneOffset' must look like +08:00")
    if text == "Z":
        return timezone.utc
    digits = text[1:].replace(":", "")
    hours, minutes = int(digits[:2]), int(digits[2:])
    if hours > 23 or minutes > 59:
        raise InvalidQuery("'timeZoneOffset' must look like +08:00")
    return timezone((-1 if text[0] == "-" else 1) * timedelta(hours=hours, minutes=minutes))


def parse_time_bound(value, zone):
    """A bound of the window: an ISO 8601 timestamp, or a calendar date that starts at midnight in ``zone``."""
    text = str(value).strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        try:
            return datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=zone)
        except ValueError as error:
            raise InvalidQuery("invalid date: {!r}".format(value)) from error
    return parse_timestamp(value)


def to_iso(moment):
    """The wire format of ``startedAt``: UTC with microsecond precision and a ``Z`` suffix."""
    return moment.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def escape_like(text):
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def refusal(error):
    """A MySQL error as the store reports it: the message of the server and its error number."""
    return StorageUnavailable("workflow store: {}".format(str(error.args[1] if len(error.args) > 1 else error).strip()),
                              error.args[0] if error.args and isinstance(error.args[0], int) else None)


class UtcCursor:
    """The cursor of a MySQL connection: timestamps go in and come out as UTC, refusals are reported.

    MySQL keeps a timestamp without its zone, so an aware value is written as its UTC wall time and a
    value that is read is taken as UTC, whatever the zone of the server or of the session is.
    """

    def __init__(self, cursor, error_type):
        self._cursor = cursor
        self._error_type = error_type

    def execute(self, sql, params=None):
        try:
            return self._cursor.execute(sql, self._without_zone(params))
        except self._error_type as error:
            raise refusal(error) from error

    def executemany(self, sql, rows):
        try:
            return self._cursor.executemany(sql, [self._without_zone(row) for row in rows])
        except self._error_type as error:
            raise refusal(error) from error

    def fetchone(self):
        return self._with_zone(self._cursor.fetchone())

    def fetchall(self):
        return [self._with_zone(row) for row in self._cursor.fetchall()]

    def __getattr__(self, name):
        return getattr(self._cursor, name)

    @staticmethod
    def _without_zone(values):
        if not values:
            return values
        return type(values)(value.astimezone(timezone.utc).replace(tzinfo=None)
                            if isinstance(value, datetime) and value.tzinfo else value for value in values)

    @staticmethod
    def _with_zone(row):
        if row is None:
            return None
        return tuple(value.replace(tzinfo=timezone.utc) if isinstance(value, datetime) and value.tzinfo is None
                     else value for value in row)


class WorkflowStorage:
    """The store on PostgreSQL or on MySQL, reached by a connection string or by the fields of a profile."""

    def __init__(self, dsn=None, **params):
        profile = params.pop("profile", None)
        if profile is None:
            if dsn:
                profile = "mysql" if dsn.strip().lower().startswith("mysql") else "postgresql"
            else:
                profile = "mysql" if "database" in params else "postgresql"
        if profile not in SCHEMAS:
            raise ValueError("unsupported workflow store profile {!r}; the store supports {}".format(
                profile, ", ".join(sorted(SCHEMAS))))
        self.profile = profile
        self.settings = dict({"dsn": dsn} if dsn else params, profile=profile)
        self.dsn = dsn
        self.params = params
        self.connect_timeout = self.params.pop("connect_timeout", 5)

    @classmethod
    def from_environment(cls, root=None):
        """The store the service is configured for, or None when no database is configured."""
        settings = connection_settings(root)
        return cls(**settings) if settings else None

    def describe(self):
        return describe(self.settings)

    @contextmanager
    def connection(self, database=None, autocommit=False):
        """A connection that commits, or rolls back on any error.

        ``database`` replaces the configured one, for the maintenance database; with ``autocommit``
        every statement stands on its own, which creating a database requires.

        Timestamps are passed with their zone and come back with UTC on them, so the time zone of the
        session or of the server does not matter and no time zone database is needed.
        """
        if self.profile == "mysql":
            with self._mysql_connection(database, autocommit) as cursor:
                yield cursor
            return
        try:
            import psycopg2
        except ImportError as error:
            raise StorageUnavailable("psycopg2 is not installed") from error
        params = dict(self.params, dbname=database) if database else self.params
        try:
            with closing(psycopg2.connect(self.dsn, connect_timeout=self.connect_timeout, **params)) as connection:
                connection.autocommit = autocommit
                with connection.cursor() as cursor:
                    yield cursor
                connection.commit()
        except psycopg2.Error as error:
            reason = getattr(getattr(error, "diag", None), "message_primary", None) or str(error).strip()
            raise StorageUnavailable("workflow store: {}".format(reason), getattr(error, "pgcode", None)) from error

    @contextmanager
    def _mysql_connection(self, database, autocommit):
        try:
            import pymysql
        except ImportError as error:
            raise StorageUnavailable("pymysql is not installed") from error
        params = dict(mysql_params(self.dsn) if self.dsn else self.params, connect_timeout=self.connect_timeout)
        params.setdefault("charset", "utf8mb4")
        if database:
            params["database"] = database
        try:
            with closing(pymysql.connect(autocommit=autocommit, **params)) as connection:
                with connection.cursor() as cursor:
                    yield UtcCursor(cursor, pymysql.MySQLError)
                connection.commit()
        except pymysql.MySQLError as error:
            raise refusal(error) from error

    def ensure_database(self):
        """Create the database of the settings when it is missing, the way orchestration-center does.

        The check runs on the maintenance database, so the account needs the right to create databases.
        On PostgreSQL a database it creates is its own, with the right to create the table in it; on
        MySQL the table needs the privileges the account holds on the database it created.
        """
        if self.profile == "mysql":
            return self._ensure_mysql_database()
        from psycopg2 import sql
        database = self._database_name()
        if len(database.encode("utf-8")) > NAME_LIMITS["postgresql"][0]:
            raise DatabaseMissing("cannot create database {}: the name is longer than the {} bytes PostgreSQL keeps"
                                  .format(repr(database), NAME_LIMITS["postgresql"][0]))
        try:
            with self.connection(MAINTENANCE_DATABASES["postgresql"], autocommit=True) as cursor:
                cursor.execute("SELECT 1 FROM pg_database WHERE datname = %s", (database,))
                if cursor.fetchone() is None:
                    cursor.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(database)))
        except StorageUnavailable as error:
            if error.sqlstate == DUPLICATE_DATABASE:
                return
            if error.sqlstate == INSUFFICIENT_PRIVILEGE:
                raise DatabaseMissing("database {!r} does not exist and the account is not allowed to create it"
                                      .format(database)) from error
            raise

    def _ensure_mysql_database(self):
        database = self._database_name()
        limit, unit = NAME_LIMITS["mysql"]
        if len(database) > limit:
            raise DatabaseMissing("cannot create database {}: the name is longer than the {} {} MySQL keeps"
                                  .format(repr(database), limit, unit))
        with self.connection(MAINTENANCE_DATABASES["mysql"], autocommit=True) as cursor:
            cursor.execute("SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = %s", (database,))
            if cursor.fetchone() is not None:
                return
            try:
                cursor.execute("CREATE DATABASE `{}` CHARACTER SET utf8mb4".format(database.replace("`", "``")))
            except StorageUnavailable as error:
                if error.sqlstate == MYSQL_DATABASE_EXISTS:
                    return
                if error.sqlstate == MYSQL_ACCESS_DENIED:
                    raise DatabaseMissing("database {!r} does not exist and the account is not allowed to create it"
                                          .format(database)) from error
                raise

    def _database_name(self):
        """The database the store connects to; a connection string names it inside the string."""
        if self.profile == "mysql":
            return mysql_params(self.dsn)["database"] if self.dsn else self.params["database"]
        if "dbname" in self.params:
            return self.params["dbname"]
        from psycopg2.extensions import parse_dsn
        fields = parse_dsn(self.dsn)
        return fields.get("dbname") or os.environ.get("PGDATABASE") or fields.get("user", "")

    def ensure_schema(self):
        if self.profile == "mysql":
            with self.connection(autocommit=True) as cursor:
                for statement in SCHEMA_MYSQL:
                    try:
                        cursor.execute(statement)
                    except StorageUnavailable as error:
                        if error.sqlstate != MYSQL_INDEX_EXISTS:
                            raise
            return
        with self.connection() as cursor:
            cursor.execute(SCHEMA)

    def health(self):
        try:
            with self.connection() as cursor:
                cursor.execute("SELECT 1")
            return "ready"
        except StorageUnavailable:
            return "unavailable"

    def upsert_runs(self, tasks, now=None):
        """Insert the runs, or replace the stored row of a run that is already known."""
        if not tasks:
            return
        with self.connection() as cursor:
            cursor.executemany(UPSERTS[self.profile], [self._row(task, now or datetime.now(timezone.utc)) for task in tasks])

    def stored_states(self):
        """``runId`` to the summary status and the last sync time of every stored run."""
        with self.connection() as cursor:
            cursor.execute("SELECT run_id, summary_status, synced_at FROM {}".format(TABLE))
            return {run_id: {"summaryStatus": status, "syncedAt": synced_at}
                    for run_id, status, synced_at in cursor.fetchall()}

    def list_runs(self, query):
        """Every stored run that matches the query, in the requested order."""
        sql, params = self._select(query)
        with self.connection() as cursor:
            cursor.execute(sql, params)
            return [self._task(row) for row in cursor.fetchall()]

    def get_run(self, identifier):
        """The run with this traceId or runId; a workflowId resolves to its latest execution."""
        columns = ", ".join(INSERT_COLUMNS)
        with self.connection() as cursor:
            cursor.execute(SELECT_BY_RUN.format(columns=columns, table=TABLE), (identifier, identifier))
            row = cursor.fetchone()
            if row is None:
                cursor.execute(SELECT_BY_WORKFLOW.format(columns=columns, table=TABLE), (identifier,))
                row = cursor.fetchone()
        return self._task(row) if row else None

    def last_synced_at(self):
        """When the most recent sync wrote to the store, or None when the store is empty."""
        with self.connection() as cursor:
            cursor.execute(SELECT_LAST_SYNC.format(table=TABLE))
            moment = cursor.fetchone()[0]
        return to_iso(moment) if moment else None

    @staticmethod
    def _select(query):
        clauses, params = [], []
        start, end = parse_time_range(query)
        if start:
            clauses.append("started_at >= %s")
            params.append(start)
        if end:
            clauses.append("started_at < %s")
            params.append(end)
        if query.get("status") and query["status"] != "all":
            clauses.append("status = %s")
            params.append(query["status"])
        if query.get("workflowType"):
            clauses.append("workflow_type = %s")
            params.append(query["workflowType"])
        if query.get("keyword"):
            pattern = "%" + escape_like(str(query["keyword"]).lower()) + "%"
            clauses.append("(lower(run_id) LIKE %s OR lower(workflow_id) LIKE %s "
                           "OR lower(workflow_type) LIKE %s OR lower(name) LIKE %s)")
            params.extend([pattern] * 4)
        order = "ASC" if query.get("order", "desc") == "asc" else "DESC"
        sort = "duration_ms" if query.get("sort") == "durationMs" else "started_at"
        sql = SELECT_COLUMNS.format(columns=", ".join(INSERT_COLUMNS), table=TABLE)
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)
        sql += " ORDER BY {} {}, run_id {}".format(sort, order, order)
        return sql, params

    def _row(self, task, now):
        tokens = task.get("tokens")
        row = [task["runId"], task.get("workflowId") or "", task.get("workflowType") or "", task.get("name") or "",
               task.get("status") or "success", parse_timestamp(task["startedAt"]),
               int(task.get("durationMs") or 0), int(task.get("spanCount") or 0), task.get("traceId") or "",
               self._json(task.get("agents") or [])]
        row.extend(task.get(key) for key in SUMMARY_KEYS[:3])
        row.append(self._json(tokens) if tokens is not None else None)
        row.extend([task.get("summaryStatus") or "unavailable", now])
        return row

    def _json(self, value):
        """A JSON column as the database takes it: PostgreSQL adapts the object, MySQL reads its text."""
        if self.profile == "mysql":
            return json.dumps(value)
        from psycopg2.extras import Json
        return Json(value)

    def _task(self, row):
        row = list(row)
        if self.profile == "mysql":
            for index in (9, 13):
                row[index] = json.loads(row[index]) if isinstance(row[index], (str, bytes)) else row[index]
            row[10] = None if row[10] is None else bool(row[10])
        task = dict(zip(("runId", "workflowId", "workflowType", "name", "status"), row[:5]))
        task.update({"startedAt": to_iso(row[5]), "durationMs": row[6], "spanCount": row[7],
                     "traceId": row[8], "agents": row[9] or []})
        task.update(zip(SUMMARY_KEYS, row[10:15]))
        return task
