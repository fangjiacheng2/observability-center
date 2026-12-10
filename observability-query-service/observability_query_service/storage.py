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

"""Workflow run summaries kept in PostgreSQL.

The store is optional. Until a database is configured (``OBS_PG_DSN``, or the profile in ``etc/conf/db``
that ``dbconfig`` resolves) the service keeps deriving the list from the run reports and the traces on
every request. With a database it reads the list from the table, which keeps the summaries of runs
whose traces have expired.
"""

import os
from contextlib import closing, contextmanager
from datetime import datetime, timezone

from .dbconfig import connection_settings, describe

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

UPSERT = """
INSERT INTO observability_workflow_run ({columns})
VALUES ({placeholders})
ON CONFLICT (run_id) DO UPDATE SET {assignments}
""".format(
    columns=", ".join(INSERT_COLUMNS),
    placeholders=", ".join(["%s"] * len(INSERT_COLUMNS)),
    assignments=", ".join(column + " = EXCLUDED." + column for column in INSERT_COLUMNS if column != "run_id"),
)

SELECT_BY_RUN = ("SELECT {columns} FROM {table} WHERE trace_id = %s OR run_id = %s "
                 "ORDER BY started_at DESC LIMIT 1")
SELECT_BY_WORKFLOW = "SELECT {columns} FROM {table} WHERE workflow_id = %s ORDER BY started_at DESC LIMIT 1"
SELECT_LAST_SYNC = "SELECT max(synced_at) FROM {table}"
SELECT_COLUMNS = "SELECT {columns} FROM {table}"
MAINTENANCE_DATABASE = "postgres"
DUPLICATE_DATABASE = "3D000"
INSUFFICIENT_PRIVILEGE = "42501"
NAME_LIMIT = 63


class StorageUnavailable(RuntimeError):
    """The workflow store did not answer a query, or refused what was asked of it.

    ``sqlstate`` is the code of the refusal when the server gave one.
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
    """
    start = parse_timestamp(query["from"]) if query.get("from") else None
    end = parse_timestamp(query["to"]) if query.get("to") else None
    if start and end and start > end:
        raise InvalidQuery("'from' must not be later than 'to'")
    return start, end


def to_iso(moment):
    """The wire format of ``startedAt``: UTC with microsecond precision and a ``Z`` suffix."""
    return moment.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def escape_like(text):
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class WorkflowStorage:
    """The store on PostgreSQL, reached by a connection string or by the fields of a profile."""

    def __init__(self, dsn=None, **params):
        self.settings = {"dsn": dsn} if dsn else dict(params)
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

        Timestamps are passed with their zone and converted to UTC on the way out, so the time zone
        of the session does not matter and no time zone database is needed.
        """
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

    def ensure_database(self):
        """Create the database of the settings when it is missing, the way orchestration-center does.

        The check runs on the maintenance database, so the account needs the right to create databases.
        A database it creates is its own, with the right to create the table in it.
        """
        from psycopg2 import sql
        database = self._database_name()
        if len(database.encode("utf-8")) > NAME_LIMIT:
            raise DatabaseMissing("cannot create database {}: the name is longer than the {} bytes PostgreSQL keeps"
                                  .format(repr(database), NAME_LIMIT))
        try:
            with self.connection(MAINTENANCE_DATABASE, autocommit=True) as cursor:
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

    def _database_name(self):
        """The database the store connects to; a connection string names it inside the string."""
        if "dbname" in self.params:
            return self.params["dbname"]
        from psycopg2.extensions import parse_dsn
        fields = parse_dsn(self.dsn)
        return fields.get("dbname") or os.environ.get("PGDATABASE") or fields.get("user", "")

    def ensure_schema(self):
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
            cursor.executemany(UPSERT, [self._row(task, now or datetime.now(timezone.utc)) for task in tasks])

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

    @staticmethod
    def _row(task, now):
        from psycopg2.extras import Json
        tokens = task.get("tokens")
        row = [task["runId"], task.get("workflowId") or "", task.get("workflowType") or "", task.get("name") or "",
               task.get("status") or "success", parse_timestamp(task["startedAt"]),
               int(task.get("durationMs") or 0), int(task.get("spanCount") or 0), task.get("traceId") or "",
               Json(task.get("agents") or [])]
        row.extend(task.get(key) for key in SUMMARY_KEYS[:3])
        row.append(Json(tokens) if tokens is not None else None)
        row.extend([task.get("summaryStatus") or "unavailable", now])
        return row

    @staticmethod
    def _task(row):
        task = dict(zip(("runId", "workflowId", "workflowType", "name", "status"), row[:5]))
        task.update({"startedAt": to_iso(row[5]), "durationMs": row[6], "spanCount": row[7],
                     "traceId": row[8], "agents": row[9] or []})
        task.update(zip(SUMMARY_KEYS, row[10:15]))
        return task
