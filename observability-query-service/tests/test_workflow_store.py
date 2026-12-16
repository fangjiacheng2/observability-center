# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

import json
import sys
import threading
import unittest
import unittest.mock
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from observability_query_service.server import create_handler
from observability_query_service.service import WorkflowQueryService
from observability_query_service.storage import (SCHEMA_MYSQL, UPSERT, UPSERT_MYSQL, DatabaseMissing, InvalidQuery,
                                                 StorageUnavailable, UtcCursor, WorkflowStorage, parse_time_range,
                                                 parse_timestamp)
from observability_query_service.sync import WorkflowSync

NOW = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)


def driver_answering(existing=False, execute=None):
    """Enough of a driver to see which statements the storage sends, and to refuse one of them."""
    driver = unittest.mock.MagicMock()
    driver.Error = type("Error", (Exception,), {"pgcode": None})
    driver.MySQLError = type("MySQLError", (Exception,), {})
    cursor = driver.connect.return_value.cursor.return_value.__enter__.return_value
    cursor.fetchone.return_value = (1,) if existing else None
    cursor.execute.side_effect = execute
    return driver, cursor


def refusal(driver, code, message):
    """The refusal of a server: a SQLSTATE on PostgreSQL, an error number on MySQL."""
    if isinstance(code, int):
        return driver.MySQLError(code, message)
    error = driver.Error(message)
    error.pgcode = code
    return error


def run(run_id, started_at, **fields):
    task = {"runId": run_id, "workflowId": "wf-a", "workflowType": "type-a", "name": "complaint", "status": "success",
            "startedAt": started_at, "durationMs": 1000, "spanCount": 5, "traceId": "trace-" + run_id, "agents": ["waimo"],
            "automated": None, "stepCount": None, "totalStepCount": None, "tokens": None, "summaryStatus": "unavailable"}
    task.update(fields)
    return task


class FakeRepository:
    """The run reports on disk, with traces that answer unless told otherwise."""

    def __init__(self, tasks):
        self.tasks_on_disk = tasks
        self.traces = {"trace": "ready", "metric": "ready", "log": "ready"}
        self.enriched = []

    def tasks(self):
        return [dict(task) for task in self.tasks_on_disk]

    def find(self, identifier):
        return next((dict(task) for task in self.tasks_on_disk
                     if identifier in (task.get("traceId"), task["runId"], task["workflowId"])), None)

    def enrich_workflow_summary(self, task):
        self.enriched.append(task["runId"])
        task.update(automated=True, stepCount=3, totalStepCount=4, tokens={"client": {"input": 1, "output": 2}},
                    summaryStatus="ready")

    def trace_available(self):
        return self.traces["trace"] == "ready"

    def health(self):
        return dict(self.traces)

    def psop_for(self, workflow_id):
        return {"id": workflow_id, "steps": []}


class FakeStorage:
    """Workflow store semantics in memory; the SQL itself is covered by the select tests."""

    profile = "postgresql"
    unavailable = False

    def __init__(self):
        self.rows = {}
        self.writes = []

    def list_runs(self, query):
        self.guard()
        start, end = parse_time_range(query)
        tasks = [dict(task) for task in self.rows.values() if WorkflowQueryService.started_within(task, start, end)]
        if query.get("status") and query["status"] != "all":
            tasks = [task for task in tasks if task["status"] == query["status"]]
        if query.get("workflowType"):
            tasks = [task for task in tasks if task["workflowType"] == query["workflowType"]]
        if query.get("keyword"):
            keyword = query["keyword"].lower()
            keys = ("runId", "workflowId", "workflowType", "name")
            tasks = [task for task in tasks if any(keyword in str(task[key]).lower() for key in keys)]
        reverse = query.get("order", "desc") == "desc"
        sort = query.get("sort", "startedAt")
        tasks.sort(key=lambda task: (task[sort if sort == "durationMs" else "startedAt"], task["runId"]), reverse=reverse)
        return tasks

    def get_run(self, identifier):
        self.guard()
        tasks = sorted(self.rows.values(), key=lambda task: task["startedAt"], reverse=True)
        return next((dict(task) for task in tasks if identifier in (task["traceId"], task["runId"])), None) \
            or next((dict(task) for task in tasks if task["workflowId"] == identifier), None)

    def stored_states(self):
        self.guard()
        return {run_id: {"summaryStatus": row["summaryStatus"], "syncedAt": None} for run_id, row in self.rows.items()}

    def upsert_runs(self, tasks, now=None):
        self.guard()
        for task in tasks:
            self.rows[task["runId"]] = dict(task)
        self.writes.append([task["runId"] for task in tasks])

    def last_synced_at(self):
        return "2026-12-07T12:00:00Z"

    def health(self):
        return "unavailable" if self.unavailable else "ready"

    def guard(self):
        if self.unavailable:
            raise StorageUnavailable("workflow store: connection refused")


class TimestampTests(unittest.TestCase):
    def test_timestamps_are_read_with_their_own_offset(self):
        self.assertEqual(parse_timestamp("2026-12-07T08:20:39.061741Z"), datetime(2026, 12, 7, 8, 20, 39, 61741, tzinfo=timezone.utc))
        self.assertEqual(parse_timestamp("2026-12-07T16:20:39+08:00"), parse_timestamp("2026-12-07T08:20:39Z"))
        self.assertEqual(parse_timestamp("2026-12-07").tzinfo, timezone.utc)

    def test_time_range_is_inclusive_at_the_start_and_exclusive_at_the_end(self):
        start, end = parse_time_range({"from": "2026-12-07T00:00:00Z", "to": "2026-12-08T00:00:00Z"})
        self.assertEqual((start.day, end.day), (7, 8))
        self.assertEqual(parse_time_range({}), (None, None))

    def test_invalid_values_are_rejected(self):
        for query in ({"from": "yesterday"}, {"to": 20261207}, {"from": "2026-12-08", "to": "2026-12-07"}):
            with self.assertRaises(InvalidQuery):
                parse_time_range(query)

    def test_a_calendar_date_starts_at_midnight_in_the_zone_of_the_request(self):
        start, end = parse_time_range({"from": "2026-12-14", "to": "2026-12-16", "timeZoneOffset": "+08:00"})
        self.assertEqual((start.isoformat(), end.isoformat()), ("2026-12-14T00:00:00+08:00", "2026-12-16T00:00:00+08:00"))
        self.assertEqual(end - start, timedelta(days=2))
        self.assertEqual(parse_time_range({"from": "2026-12-14"})[0], datetime(2026, 12, 14, tzinfo=timezone.utc),
                         "a date without a zone is a UTC day")
        self.assertEqual(parse_time_range({"from": "2026-12-14", "timeZoneOffset": "-05:00"})[0].isoformat(),
                         "2026-12-14T00:00:00-05:00")
        self.assertEqual(parse_time_range({"from": "2026-12-14T00:00:00+08:00", "timeZoneOffset": "-05:00"})[0].isoformat(),
                         "2026-12-14T00:00:00+08:00", "a timestamp keeps its own zone")

    def test_an_impossible_date_or_zone_is_rejected(self):
        for query in ({"from": "2026-13-01"}, {"from": "2026-02-30"}, {"from": "2026-12-14", "timeZoneOffset": "8"},
                      {"from": "2026-12-14", "timeZoneOffset": "+25:00"}, {"from": "2026-12-14", "timeZoneOffset": "+08:60"}):
            with self.subTest(query=query), self.assertRaises(InvalidQuery):
                parse_time_range(query)


class StorageStatementTests(unittest.TestCase):
    def test_select_filters_by_time_range_and_the_other_terms(self):
        sql, params = WorkflowStorage._select({"from": "2026-12-07T00:00:00Z", "to": "2026-12-08T00:00:00Z",
                                               "status": "error", "workflowType": "type-a", "keyword": "50%_x",
                                               "sort": "durationMs", "order": "asc"})
        self.assertIn("started_at >= %s", sql)
        self.assertIn("started_at < %s", sql)
        self.assertIn("status = %s", sql)
        self.assertIn("workflow_type = %s", sql)
        self.assertEqual(sql.count("LIKE %s"), 4)
        self.assertIn("%50\\%\\_x%", params)
        self.assertTrue(sql.endswith("ORDER BY duration_ms ASC, run_id ASC"), sql)

    def test_select_without_a_window_reads_every_run_newest_first(self):
        sql, params = WorkflowStorage._select({})
        self.assertNotIn("WHERE", sql)
        self.assertEqual(params, [])
        self.assertTrue(sql.endswith("ORDER BY started_at DESC, run_id DESC"), sql)

    def test_row_and_task_are_inverse(self):
        now = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)
        task = run("run-1", "2026-12-07T08:20:39.061741Z", automated=True, stepCount=6, totalStepCount=17,
                   tokens={"client": {"input": 10, "output": None}, "partial": True}, summaryStatus="ready")
        row = WorkflowStorage("postgresql://user@localhost/db")._row(task, now)
        values = [value.adapted if hasattr(value, "adapted") else value for value in row]
        self.assertEqual(values[5], datetime(2026, 12, 7, 8, 20, 39, 61741, tzinfo=timezone.utc))
        self.assertEqual(values[-1], now)
        restored = WorkflowStorage("postgresql://user@localhost/db")._task(values)
        self.assertEqual(restored, task)

    def test_upsert_replaces_every_column_but_the_key(self):
        self.assertIn("ON CONFLICT (run_id) DO UPDATE SET", UPSERT)
        assignments = UPSERT.split("DO UPDATE SET")[1]
        self.assertIn("summary_status = EXCLUDED.summary_status", assignments)
        self.assertNotIn("run_id = EXCLUDED.run_id", assignments)

    def test_missing_driver_is_reported_as_unavailable(self):
        storage = WorkflowStorage("postgresql://user@localhost/db")
        with unittest.mock.patch.dict("sys.modules", {"psycopg2": None}):
            self.assertEqual(storage.health(), "unavailable")
        storage = WorkflowStorage("mysql://user@localhost/db")
        with unittest.mock.patch.dict("sys.modules", {"pymysql": None}):
            self.assertEqual(storage.health(), "unavailable")


class DatabaseProvisioningTests(unittest.TestCase):
    FIELDS = {"host": "10.0.0.5", "port": 5432, "dbname": "obs", "user": "obs", "password": "do-not-print"}

    def provision(self, driver, **fields):
        with unittest.mock.patch.dict(sys.modules, {"psycopg2": driver}):
            WorkflowStorage(**dict(self.FIELDS, **fields)).ensure_database()

    def test_a_missing_database_is_created_on_the_maintenance_database(self):
        driver, cursor = driver_answering()
        self.provision(driver)
        driver.connect.assert_called_once_with(None, connect_timeout=5, dbname="postgres", host="10.0.0.5", port=5432,
                                               user="obs", password="do-not-print")
        self.assertTrue(driver.connect.return_value.autocommit, "CREATE DATABASE cannot run inside a transaction")
        self.assertEqual(cursor.execute.call_args_list[0].args, ("SELECT 1 FROM pg_database WHERE datname = %s", ("obs",)))
        driver.sql.SQL.assert_called_once_with("CREATE DATABASE {}")
        driver.sql.Identifier.assert_called_once_with("obs")

    def test_an_existing_database_is_left_alone(self):
        driver, cursor = driver_answering(existing=True)
        self.provision(driver)
        self.assertEqual(cursor.execute.call_count, 1)

    def test_an_account_without_the_right_to_create_is_named_without_the_password(self):
        driver, cursor = driver_answering()
        cursor.execute.side_effect = [None, refusal(driver, "42501", "permission denied to create database")]
        with self.assertRaises(DatabaseMissing) as raised:
            self.provision(driver)
        self.assertEqual(str(raised.exception),
                         "database 'obs' does not exist and the account is not allowed to create it")

    def test_a_database_created_by_another_process_in_the_meantime_is_taken_as_done(self):
        driver, cursor = driver_answering()
        cursor.execute.side_effect = [None, refusal(driver, "3D000", "database already exists")]
        self.provision(driver)

    def test_any_other_refusal_is_still_an_unavailable_store(self):
        driver, cursor = driver_answering()
        cursor.execute.side_effect = [None, refusal(driver, "53100", "cannot create temporary file")]
        with self.assertRaises(StorageUnavailable) as raised:
            self.provision(driver)
        self.assertNotIsInstance(raised.exception, DatabaseMissing)
        self.assertEqual(str(raised.exception), "workflow store: cannot create temporary file")

    def test_a_name_postgresql_would_shorten_is_not_created(self):
        driver, _ = driver_answering()
        with self.assertRaises(DatabaseMissing) as raised:
            self.provision(driver, dbname="x" * 64)
        self.assertEqual(driver.connect.call_count, 0)
        self.assertIn("longer than the 63 bytes", str(raised.exception))


MYSQL_FIELDS = {"host": "10.0.0.5", "port": 3306, "database": "obs", "user": "obs", "password": "do-not-print"}


class MySqlStorageTests(unittest.TestCase):
    """The MySQL side of the store, with a driver that only records."""

    def connect(self, driver, **fields):
        """A MySQL store whose driver is ``driver`` for the rest of the test."""
        patcher = unittest.mock.patch.dict(sys.modules, {"pymysql": driver})
        patcher.start()
        self.addCleanup(patcher.stop)
        return WorkflowStorage(**dict(MYSQL_FIELDS, **fields))

    def test_the_profile_follows_the_fields_or_the_connection_url(self):
        self.assertEqual(WorkflowStorage(**MYSQL_FIELDS).profile, "mysql")
        self.assertEqual(WorkflowStorage("mysql+pymysql://obs:pw@db/obs").profile, "mysql")
        self.assertEqual(WorkflowStorage("postgresql://obs@db/obs").profile, "postgresql")
        with self.assertRaises(ValueError):
            WorkflowStorage(profile="oracle")
        self.assertEqual(WorkflowStorage("mysql://obs:pw@db:3307/obs").describe(), "database obs at db:3307 (OBS_MYSQL_DSN)")
        self.assertEqual(WorkflowStorage(**dict(MYSQL_FIELDS, password="secret")).describe(),
                         "database obs at 10.0.0.5:3306 (mysql profile)")
        self.assertNotIn("secret", WorkflowStorage(**dict(MYSQL_FIELDS, password="secret")).describe())

    def test_connection_receives_the_fields_and_the_default_charset(self):
        driver, _ = driver_answering()
        with self.connect(driver, connect_timeout=9).connection():
            pass
        driver.connect.assert_called_once_with(host="10.0.0.5", port=3306, database="obs", user="obs",
                                               password="do-not-print", charset="utf8mb4", connect_timeout=9,
                                               autocommit=False)
        driver.connect.return_value.commit.assert_called_once()

    def test_connection_url_is_parsed_for_the_driver(self):
        driver, _ = driver_answering()
        with unittest.mock.patch.dict(sys.modules, {"pymysql": driver}):
            with WorkflowStorage("mysql+pymysql://obs:p%40w@db:3307/obs?charset=utf8").connection():
                pass
        driver.connect.assert_called_once_with(host="db", port=3307, user="obs", password="p@w", database="obs",
                                               charset="utf8", connect_timeout=5, autocommit=False)

    def test_cursor_writes_utc_without_a_zone_and_reads_it_back_as_utc(self):
        raw = unittest.mock.MagicMock()
        raw.fetchone.return_value = (datetime(2026, 12, 7, 8, 20, 39, 61741), None)
        cursor = UtcCursor(raw, ValueError)
        plus8 = timezone(timedelta(hours=8))
        cursor.execute("UPDATE t SET started_at = %s WHERE synced_at = %s", (datetime(2026, 12, 7, 16, 20, 39, tzinfo=plus8), None))
        raw.execute.assert_called_once_with("UPDATE t SET started_at = %s WHERE synced_at = %s",
                                            (datetime(2026, 12, 7, 8, 20, 39), None))
        cursor.executemany("INSERT INTO t VALUES (%s, %s)", [("a", datetime(2026, 12, 7, 16, 20, 39, tzinfo=plus8))])
        raw.executemany.assert_called_once_with("INSERT INTO t VALUES (%s, %s)", [("a", datetime(2026, 12, 7, 8, 20, 39))])
        self.assertEqual(cursor.fetchone(), (datetime(2026, 12, 7, 8, 20, 39, 61741, tzinfo=timezone.utc), None))
        raw.fetchone.return_value = None
        self.assertIsNone(cursor.fetchone())

    def test_a_refusal_is_reported_with_its_number(self):
        driver, raw = driver_answering()
        raw.execute.side_effect = refusal(driver, 1142, "CREATE command denied to user 'obs'@'%' for table 't'")
        with self.assertRaises(StorageUnavailable) as raised:
            with self.connect(driver).connection() as cursor:
                cursor.execute("CREATE TABLE t (a int)")
        self.assertEqual((str(raised.exception), raised.exception.sqlstate),
                         ("workflow store: CREATE command denied to user 'obs'@'%' for table 't'", 1142))

    def test_a_connection_that_is_refused_leaves_the_store_unavailable(self):
        driver, _ = driver_answering()
        driver.connect.side_effect = refusal(driver, 2003, "Can't connect to MySQL server on '10.0.0.5'")
        self.assertEqual(self.connect(driver).health(), "unavailable")

    def test_row_and_task_are_inverse_through_the_json_and_tinyint_columns(self):
        now = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)
        task = run("run-1", "2026-12-07T08:20:39.061741Z", automated=False, stepCount=6, totalStepCount=17,
                   tokens={"client": {"input": 10, "output": None}, "partial": True}, summaryStatus="ready")
        storage = WorkflowStorage(**MYSQL_FIELDS)
        row = storage._row(task, now)
        self.assertEqual((row[9], row[13]), (json.dumps(["waimo"]), json.dumps(task["tokens"])))
        self.assertEqual((row[10], row[5]), (False, datetime(2026, 12, 7, 8, 20, 39, 61741, tzinfo=timezone.utc)))
        served = row[:5] + [row[5]] + row[6:9] + ['["waimo"]', 0, 6, 17, row[13], "ready", now]
        self.assertEqual(storage._task(served), task)
        plain = run("run-2", "2026-12-07T07:00:00Z")
        row = storage._row(plain, now)
        served = row[:5] + [row[5]] + row[6:9] + ['["waimo"]', None, None, None, None, "unavailable", now]
        self.assertEqual(storage._task(served), plain)

    def test_upsert_and_schema_are_mysql_statements(self):
        self.assertIn("ON DUPLICATE KEY UPDATE", UPSERT_MYSQL)
        assignments = UPSERT_MYSQL.split("ON DUPLICATE KEY UPDATE")[1]
        self.assertIn("summary_status = VALUES(summary_status)", assignments)
        self.assertNotIn("run_id = VALUES(run_id)", assignments)
        driver, raw = driver_answering()
        self.connect(driver).ensure_schema()
        self.assertEqual([call.args[0].strip().upper().split(" OBSERVABILITY")[0] for call in raw.execute.call_args_list],
                         ["CREATE TABLE IF NOT EXISTS", "CREATE INDEX", "CREATE INDEX", "CREATE INDEX"])
        self.assertTrue(driver.connect.call_args.kwargs["autocommit"], "each DDL statement stands on its own")

    def test_an_index_that_exists_already_is_left_alone(self):
        driver, raw = driver_answering()
        raw.execute.side_effect = [None, refusal(driver, 1061, "Duplicate key name 'observability_workflow_run_started_at'"),
                                   None, None]
        self.connect(driver).ensure_schema()
        driver, raw = driver_answering()
        raw.execute.side_effect = [None, refusal(driver, 1142, "CREATE command denied to user 'obs'@'%' for table 't'")]
        with self.assertRaises(StorageUnavailable):
            self.connect(driver).ensure_schema()


class DatabaseProvisioningMySqlTests(unittest.TestCase):
    FIELDS = dict(MYSQL_FIELDS, connect_timeout=5)

    def provision(self, driver, **fields):
        with unittest.mock.patch.dict(sys.modules, {"pymysql": driver}):
            WorkflowStorage(**dict(self.FIELDS, **fields)).ensure_database()

    def test_a_missing_database_is_created_on_the_maintenance_database(self):
        driver, raw = driver_answering()
        self.provision(driver)
        driver.connect.assert_called_once_with(host="10.0.0.5", port=3306, database="information_schema", user="obs",
                                               password="do-not-print", charset="utf8mb4", connect_timeout=5,
                                               autocommit=True)
        self.assertEqual(raw.execute.call_args_list[0].args,
                         ("SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = %s", ("obs",)))
        self.assertEqual(raw.execute.call_args_list[1].args, ("CREATE DATABASE `obs` CHARACTER SET utf8mb4", None))
        self.assertEqual(raw.execute.call_count, 2)

    def test_an_existing_database_is_left_alone(self):
        driver, raw = driver_answering(existing=True)
        self.provision(driver)
        self.assertEqual(raw.execute.call_count, 1)

    def test_a_name_with_a_backtick_is_quoted(self):
        driver, raw = driver_answering()
        self.provision(driver, database="o`bs")
        self.assertEqual(raw.execute.call_args_list[1].args, ("CREATE DATABASE `o``bs` CHARACTER SET utf8mb4", None))

    def test_an_account_without_the_right_to_create_is_named_without_the_password(self):
        driver, raw = driver_answering()
        raw.execute.side_effect = [None, refusal(driver, 1044, "Access denied for user 'obs'@'%' to database 'obs'")]
        with self.assertRaises(DatabaseMissing) as raised:
            self.provision(driver)
        self.assertEqual(str(raised.exception),
                         "database 'obs' does not exist and the account is not allowed to create it")

    def test_a_database_created_by_another_process_in_the_meantime_is_taken_as_done(self):
        driver, raw = driver_answering()
        raw.execute.side_effect = [None, refusal(driver, 1007, "Can't create database 'obs'; database exists")]
        self.provision(driver)

    def test_a_refused_login_is_not_mistaken_for_a_missing_privilege(self):
        driver, _ = driver_answering()
        driver.connect.side_effect = refusal(driver, 1045, "Access denied for user 'obs'@'10.0.0.1' (using password: YES)")
        with self.assertRaises(StorageUnavailable) as raised:
            self.provision(driver)
        self.assertNotIsInstance(raised.exception, DatabaseMissing)
        self.assertEqual(str(raised.exception), "workflow store: Access denied for user 'obs'@'10.0.0.1' (using password: YES)")

    def test_any_other_refusal_is_still_an_unavailable_store(self):
        driver, raw = driver_answering()
        raw.execute.side_effect = [None, refusal(driver, 13, "Can't get hostname for the given address")]
        with self.assertRaises(StorageUnavailable) as raised:
            self.provision(driver)
        self.assertNotIsInstance(raised.exception, DatabaseMissing)
        self.assertEqual(str(raised.exception), "workflow store: Can't get hostname for the given address")

    def test_a_name_mysql_would_refuse_is_not_created(self):
        driver, _ = driver_answering()
        with self.assertRaises(DatabaseMissing) as raised:
            self.provision(driver, database="x" * 65)
        self.assertEqual(driver.connect.call_count, 0)
        self.assertIn("longer than the 64 characters", str(raised.exception))


class StoredListTests(unittest.TestCase):
    def setUp(self):
        self.repository = FakeRepository([])
        self.storage = FakeStorage()
        self.service = WorkflowQueryService(self.repository, self.storage)
        for index, hour in enumerate((23, 10, 9, 8)):
            self.storage.rows[f"run-{index}"] = run(f"run-{index}", f"2026-12-0{index + 4}T{hour:02d}:00:00Z",
                                                    status="error" if index == 1 else "success")

    def test_list_comes_from_the_store_with_aggregates_over_every_matching_run(self):
        page = self.service.list_workflows({"from": "2026-12-04T00:00:00Z", "to": "2026-12-06T00:00:00Z", "limit": 1})
        self.assertEqual([item["runId"] for item in page["items"]], ["run-1"])
        self.assertEqual(page["nextCursor"], "run-1")
        self.assertEqual(page["aggregates"]["total"], 2)
        self.assertEqual(page["aggregates"]["error"], 1)
        self.assertEqual(page["meta"]["source"], "postgresql")
        self.assertEqual(page["meta"]["syncedAt"], "2026-12-07T12:00:00Z")
        self.assertEqual(page["sourceStatus"], {"storage": {"status": "ready"}})
        self.assertTrue(page["partial"])
        self.assertEqual(self.repository.enriched, [], "a stored list must not read any trace")

    def test_the_window_is_returned_in_utc_and_half_open(self):
        page = self.service.list_workflows({"from": "2026-12-04T08:00:00+08:00", "to": "2026-12-05T07:00:00+08:00"})
        self.assertEqual(page["meta"]["window"], {"from": "2026-12-04T00:00:00Z", "to": "2026-12-04T23:00:00Z"})
        self.assertEqual([item["runId"] for item in page["items"]], [], "a run that starts at 'to' is outside the window")
        self.assertEqual(self.service.list_workflows({})["meta"]["window"], {"from": None, "to": None})

    def test_a_calendar_date_window_resolves_to_the_midnights_of_that_zone(self):
        page = self.service.list_workflows({"from": "2026-12-05", "to": "2026-12-06", "timeZoneOffset": "+08:00"})
        self.assertEqual(page["meta"]["window"], {"from": "2026-12-04T16:00:00Z", "to": "2026-12-05T16:00:00Z"})
        self.assertEqual([item["runId"] for item in page["items"]], ["run-1", "run-0"],
                         "run-0 started at 23:00 UTC on the 4th, which is already the 5th in the zone")

    def test_pages_follow_the_cursor(self):
        query = {"from": "2026-12-04T00:00:00Z", "to": "2026-12-08T00:00:00Z", "limit": 3}
        first = self.service.list_workflows(query)
        second = self.service.list_workflows({**query, "cursor": first["nextCursor"]})
        self.assertEqual([item["runId"] for item in first["items"]], ["run-3", "run-2", "run-1"])
        self.assertEqual([item["runId"] for item in second["items"]], ["run-0"])
        self.assertIsNone(second["nextCursor"])
        self.assertEqual(self.service.list_workflows({**query, "cursor": "missing"})["items"], [])

    def test_without_a_limit_every_matching_run_is_returned(self):
        page = self.service.list_workflows({})
        self.assertEqual([item["runId"] for item in page["items"]], ["run-3", "run-2", "run-1", "run-0"])
        self.assertIsNone(page["nextCursor"])
        self.assertIsNone(self.service.list_workflows({"limit": None})["nextCursor"])

    def test_a_limit_is_honoured_without_an_upper_bound(self):
        self.assertEqual(len(self.service.list_workflows({"limit": 1000})["items"]), 4)
        self.assertEqual(self.service.list_workflows({"limit": 2})["nextCursor"], "run-2")
        with self.assertRaises(InvalidQuery):
            self.service.list_workflows({"limit": 0})

    def test_the_other_filters_and_the_sort_are_passed_to_the_store(self):
        page = self.service.list_workflows({"status": "error"})
        self.assertEqual([item["runId"] for item in page["items"]], ["run-1"])
        page = self.service.list_workflows({"workflowType": "type-b"})
        self.assertEqual(page["items"], [])
        page = self.service.list_workflows({"keyword": "COMPLAINT"})
        self.assertEqual(len(page["items"]), 4)
        page = self.service.list_workflows({"sort": "durationMs", "order": "asc"})
        self.assertEqual(len(page["items"]), 4)

    def test_a_complete_store_is_not_partial(self):
        for row in self.storage.rows.values():
            row["summaryStatus"] = "ready"
        self.assertFalse(self.service.list_workflows({})["partial"])

    def test_unavailable_store_falls_back_to_the_live_list(self):
        self.repository = FakeRepository([run("live-1", "2026-12-07T10:00:00Z")])
        self.storage.unavailable = True
        self.service = WorkflowQueryService(self.repository, self.storage)
        page = self.service.list_workflows({"from": "2026-12-07T00:00:00Z"})
        self.assertEqual([item["runId"] for item in page["items"]], ["live-1"])
        self.assertEqual(page["meta"]["source"], "demo-runtime")
        self.assertEqual(page["meta"]["window"], {"from": "2026-12-07T00:00:00Z", "to": None})
        self.assertEqual(page["sourceStatus"]["storage"], {"status": "unavailable"})
        self.assertTrue(page["partial"])

    def test_store_that_was_never_synced_does_not_serve_an_empty_list(self):
        self.repository = FakeRepository([run("live-1", "2026-12-07T10:00:00Z")])
        self.storage.rows.clear()
        self.storage.last_synced_at = lambda: None
        page = WorkflowQueryService(self.repository, self.storage).list_workflows({})
        self.assertEqual([item["runId"] for item in page["items"]], ["live-1"])
        self.assertEqual(page["sourceStatus"]["storage"], {"status": "empty"})

    def test_invalid_queries_are_not_hidden_by_the_fallback(self):
        self.storage.unavailable = True
        for query in ({"from": "soon"}, {"limit": "many"}):
            with self.assertRaises(InvalidQuery):
                self.service.list_workflows(query)

    def test_health_reports_the_store(self):
        self.assertEqual(self.service.health()["sources"]["storage"], {"status": "ready"})
        self.storage.unavailable = True
        health = self.service.health()
        self.assertEqual(health["status"], "degraded")
        self.assertEqual(health["sources"]["storage"], {"status": "unavailable"})


class LiveListTests(unittest.TestCase):
    def test_live_list_keeps_the_half_open_window(self):
        tasks = [run("before", "2026-12-06T23:59:59Z"), run("first", "2026-12-07T00:00:00Z"),
                 run("last", "2026-12-07T23:59:59.999999Z"), run("after", "2026-12-08T00:00:00Z")]
        service = WorkflowQueryService(FakeRepository(tasks))
        page = service.list_workflows({"from": "2026-12-07T00:00:00Z", "to": "2026-12-08T00:00:00Z"})
        self.assertEqual([item["runId"] for item in page["items"]], ["last", "first"])
        self.assertEqual(service.list_workflows({"to": "2026-12-08T08:00:00+08:00"})["aggregates"]["total"], 3)


class StoredDetailTests(unittest.TestCase):
    def setUp(self):
        self.stored = run("run-1", "2026-12-07T08:00:00Z", automated=True, stepCount=6, totalStepCount=17,
                          tokens={"client": {"input": 1}}, summaryStatus="ready")
        self.storage = FakeStorage()
        self.storage.rows["run-1"] = dict(self.stored)

    def test_complete_stored_summary_replaces_an_unavailable_live_one(self):
        repository = FakeRepository([run("run-1", "2026-12-07T08:00:00Z")])
        repository.enrich_workflow_summary = lambda task: task.update(summaryStatus="unavailable")
        detail = WorkflowQueryService(repository, self.storage).get_workflow("trace-run-1")
        self.assertEqual((detail["stepCount"], detail["automated"], detail["summaryStatus"]), (6, True, "ready"))

    def test_live_summary_wins_when_it_is_complete(self):
        repository = FakeRepository([run("run-1", "2026-12-07T08:00:00Z")])
        detail = WorkflowQueryService(repository, self.storage).get_workflow("run-1")
        self.assertEqual(detail["stepCount"], 3)

    def test_stored_summary_of_another_run_is_not_mixed_in(self):
        repository = FakeRepository([run("run-2", "2026-12-06T08:00:00Z")])
        repository.enrich_workflow_summary = lambda task: task.update(summaryStatus="unavailable")
        detail = WorkflowQueryService(repository, self.storage).get_workflow("run-2")
        self.assertIsNone(detail["stepCount"])

    def test_run_whose_report_is_gone_is_served_from_the_store(self):
        detail = WorkflowQueryService(FakeRepository([]), self.storage).get_workflow("run-1")
        self.assertEqual(detail["runId"], "run-1")
        self.assertEqual(detail["psop"], {"id": "wf-a", "steps": []})
        self.assertTrue(detail["partial"])

    def test_unknown_run_is_not_found(self):
        self.assertIsNone(WorkflowQueryService(FakeRepository([]), self.storage).get_workflow("nope"))


class SyncTests(unittest.TestCase):
    def test_due_rules(self):
        recent = run("recent", "2026-12-07T11:55:00Z")
        old = run("old", "2026-12-05T11:55:00Z")
        expired = run("expired", "2026-11-01T11:55:00Z")
        due = WorkflowSync.is_due
        self.assertTrue(due(recent, None, NOW))
        self.assertTrue(due(recent, {"summaryStatus": "ready"}, NOW), "late spans")
        self.assertFalse(due(old, {"summaryStatus": "ready"}, NOW))
        self.assertTrue(due(old, {"summaryStatus": "unavailable"}, NOW), "the trace may arrive later")
        self.assertFalse(due(expired, {"summaryStatus": "unavailable"}, NOW))

    def test_cycle_stores_new_and_incomplete_runs_only(self):
        tasks = [run("new", "2026-12-07T11:00:00Z"), run("pending", "2026-12-07T10:00:00Z"),
                 run("settled", "2026-12-06T10:00:00Z"), run("expired", "2026-11-01T10:00:00Z")]
        repository, storage = FakeRepository(tasks), FakeStorage()
        storage.rows = {"pending": run("pending", "2026-12-07T10:00:00Z"),
                        "settled": run("settled", "2026-12-06T10:00:00Z", summaryStatus="ready"),
                        "expired": run("expired", "2026-11-01T10:00:00Z")}
        written = WorkflowSync(repository, storage, 60).run_once(NOW)
        self.assertEqual(written, 2)
        self.assertEqual(storage.writes, [["new", "pending"]])
        self.assertEqual(sorted(repository.enriched), ["new", "pending"])
        self.assertEqual(storage.rows["new"]["summaryStatus"], "ready")

    def test_complete_summary_is_never_replaced_by_a_degraded_one(self):
        tasks = [run("recent", "2026-12-07T11:59:00Z")]
        repository, storage = FakeRepository(tasks), FakeStorage()
        storage.rows = {"recent": run("recent", "2026-12-07T11:59:00Z", stepCount=6, summaryStatus="ready")}
        repository.enrich_workflow_summary = lambda task: task.update(stepCount=None, summaryStatus="unavailable")
        self.assertEqual(WorkflowSync(repository, storage, 60).run_once(NOW), 0)
        self.assertEqual(storage.writes, [])
        self.assertEqual(storage.rows["recent"]["stepCount"], 6)

    def test_cycle_is_skipped_while_the_trace_storage_is_away(self):
        repository, storage = FakeRepository([run("new", "2026-12-07T11:00:00Z")]), FakeStorage()
        repository.traces["trace"] = "unavailable"
        self.assertIsNone(WorkflowSync(repository, storage, 60).run_once(NOW))
        self.assertEqual(repository.enriched, [])
        self.assertEqual(storage.rows, {})

    def test_sync_thread_starts_only_with_a_store_and_an_interval(self):
        repository, storage = FakeRepository([]), FakeStorage()
        self.assertIsNone(WorkflowSync(repository, None, 60).start())
        self.assertIsNone(WorkflowSync(repository, storage, 0).start())
        self.assertEqual(storage.rows, {})


class HandlerTests(unittest.TestCase):
    def setUp(self):
        service = WorkflowQueryService(FakeRepository([run("live-1", "2026-12-07T10:00:00Z")]))
        server = ThreadingHTTPServer(("127.0.0.1", 0), create_handler(service))
        self.url = "http://127.0.0.1:{}/api/v1/observability/workflows".format(server.server_address[1])
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def post(self, body):
        request = Request(self.url, data=body.encode("utf-8"), headers={"content-type": "application/json"})
        try:
            with urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            return error.code, json.loads(error.read().decode("utf-8"))

    def test_valid_request_is_answered(self):
        status, page = self.post(json.dumps({"from": "2026-12-07T00:00:00Z"}))
        self.assertEqual(status, 200)
        self.assertEqual([item["runId"] for item in page["items"]], ["live-1"])

    def test_invalid_request_gets_a_400_instead_of_a_closed_connection(self):
        for body in (json.dumps({"from": "soon"}), json.dumps({"limit": "many"}), json.dumps({"from": "2026-12-14", "timeZoneOffset": "8"}),
                     "not json", "[1, 2]"):
            status, error = self.post(body)
            self.assertEqual(status, 400, body)
            self.assertEqual(error["error"]["code"], "INVALID_ARGUMENT", body)

    def test_metric_window_route_still_rejects_invalid_input(self):
        url = self.url.replace("/workflows", "/metrics/window")
        for body in ("{}", "not json"):
            request = Request(url, data=body.encode("utf-8"), headers={"content-type": "application/json"})
            try:
                with urlopen(request, timeout=5) as response:
                    status, payload = response.status, json.loads(response.read().decode("utf-8"))
            except HTTPError as error:
                status, payload = error.code, json.loads(error.read().decode("utf-8"))
            self.assertEqual(status, 400, body)
            self.assertEqual(payload["error"]["code"], "INVALID_ARGUMENT", body)


if __name__ == "__main__":
    unittest.main()
