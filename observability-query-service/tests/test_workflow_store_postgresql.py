# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

"""Round trip against a real PostgreSQL.

Set OBS_TEST_PG_DSN to the connection string of a scratch database to run it; the test empties
the workflow table of that database. The provisioning tests also create and drop a database and,
when the account may create roles, a login on the same server:

    python -m unittest discover -s tests
"""

import os
import unittest
from datetime import datetime, timezone

from observability_query_service.service import WorkflowQueryService
from observability_query_service.storage import DatabaseMissing, WorkflowStorage
from test_workflow_store import FakeRepository, run

NOW = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)
CREATE_DATABASE_TESTS = "set OBS_TEST_PG_DSN to a scratch database to run this test"


@unittest.skipUnless(os.environ.get("OBS_TEST_PG_DSN"), "set OBS_TEST_PG_DSN to a scratch database to run this test")
class WorkflowStorePostgreSQLTests(unittest.TestCase):
    def setUp(self):
        self.storage = WorkflowStorage(os.environ["OBS_TEST_PG_DSN"])
        self.storage.ensure_schema()
        with self.storage.connection() as cursor:
            cursor.execute("TRUNCATE observability_workflow_run")
        self.addCleanup(self.truncate)
        self.tasks = [
            run("run-1", "2026-12-07T08:20:39.061741Z", automated=True, stepCount=6, totalStepCount=17,
                tokens={"client": {"input": 10, "output": None}, "server": {"input": None, "output": None},
                        "scope": "observed_trace_spans", "partial": True}, summaryStatus="ready"),
            run("run-2", "2026-12-07T07:00:00Z", status="error", name="50%_done"),
            run("run-3", "2026-12-06T23:00:00Z", workflowId="wf-b", workflowType="type-b", durationMs=500),
        ]

    def truncate(self):
        with self.storage.connection() as cursor:
            cursor.execute("TRUNCATE observability_workflow_run")

    def test_rows_survive_a_round_trip_and_are_replaced_on_conflict(self):
        self.storage.upsert_runs(self.tasks, NOW)
        self.storage.upsert_runs([dict(self.tasks[1], summaryStatus="ready", automated=False)], NOW)
        self.assertEqual(self.storage.list_runs({}), [self.tasks[0], dict(self.tasks[1], summaryStatus="ready", automated=False), self.tasks[2]])
        self.assertEqual(self.storage.last_synced_at(), "2026-12-07T12:00:00Z")
        self.assertEqual(self.storage.stored_states()["run-2"]["summaryStatus"], "ready")

    def test_time_window_filters_and_lookups(self):
        self.storage.upsert_runs(self.tasks, NOW)
        self.assertEqual([task["runId"] for task in self.storage.list_runs({"from": "2026-12-07T00:00:00Z"})], ["run-1", "run-2"])
        self.assertEqual([task["runId"] for task in self.storage.list_runs({"to": "2026-12-07T07:00:00Z"})], ["run-3"])
        self.assertEqual([task["runId"] for task in self.storage.list_runs({"from": "2026-12-07T07:00:00Z", "to": "2026-12-08T00:00:00Z"})],
                         ["run-1", "run-2"])
        self.assertEqual([task["runId"] for task in self.storage.list_runs({"keyword": "%_"})], ["run-2"])
        self.assertEqual([task["runId"] for task in self.storage.list_runs({"keyword": "TYPE-B"})], ["run-3"])
        self.assertEqual([task["runId"] for task in self.storage.list_runs({"sort": "durationMs", "order": "asc"})], ["run-3", "run-1", "run-2"])
        self.assertEqual(self.storage.get_run("trace-run-1")["runId"], "run-1")
        self.assertEqual(self.storage.get_run("run-3")["runId"], "run-3")
        self.assertEqual(self.storage.get_run("wf-b")["runId"], "run-3")
        self.assertIsNone(self.storage.get_run("nope"))

    def test_profile_fields_reach_the_same_database(self):
        from psycopg2.extensions import parse_dsn

        fields = parse_dsn(os.environ["OBS_TEST_PG_DSN"])
        storage = WorkflowStorage(host=fields["host"], port=int(fields["port"]), dbname=fields["dbname"],
                                  user=fields["user"], password=fields["password"], connect_timeout=5)
        self.assertEqual(storage.health(), "ready")
        storage.upsert_runs(self.tasks[:1], NOW)
        self.assertEqual(storage.get_run("run-1")["runId"], "run-1")
        self.assertNotIn(fields["password"], storage.describe())

    def test_service_reads_pages_from_the_store(self):
        self.storage.upsert_runs(self.tasks, NOW)
        service = WorkflowQueryService(FakeRepository([]), self.storage)
        first = service.list_workflows({"from": "2026-12-06T00:00:00Z", "to": "2026-12-08T00:00:00Z", "limit": 2})
        self.assertEqual([item["runId"] for item in first["items"]], ["run-1", "run-2"])
        self.assertEqual(first["nextCursor"], "run-2")
        self.assertEqual(first["aggregates"], {"total": 3, "success": 2, "error": 1, "automatedCount": 1,
                                               "automationUnknownCount": 2, "automationRate": 1 / 3, "successRate": 2 / 3,
                                               "avgDurationMs": 833})
        second = service.list_workflows({"from": "2026-12-06T00:00:00Z", "to": "2026-12-08T00:00:00Z", "limit": 2,
                                         "cursor": first["nextCursor"]})
        self.assertEqual([item["runId"] for item in second["items"]], ["run-3"])
        self.assertIsNone(second["nextCursor"])


@unittest.skipUnless(os.environ.get("OBS_TEST_PG_DSN"), CREATE_DATABASE_TESTS)
class DatabaseProvisioningPostgreSQLTests(unittest.TestCase):
    """The refused case creates a login of its own, which needs the right to create roles."""

    CREATED = "observability_test_created"
    LIMITED = "observability_test_without_createdb"
    PASSWORD = "limited-account"

    def setUp(self):
        from psycopg2.extensions import parse_dsn

        self.fields = parse_dsn(os.environ["OBS_TEST_PG_DSN"])
        self.drop_database(self.CREATED)
        self.addCleanup(self.drop_database, self.CREATED)

    def maintenance(self):
        """A connection to the maintenance database, as the account of the test database."""
        import psycopg2

        connection = psycopg2.connect(**dict(self.fields, dbname="postgres"))
        connection.autocommit = True
        self.addCleanup(connection.close)
        return connection

    def exists(self, database):
        with self.maintenance().cursor() as cursor:
            cursor.execute("SELECT 1 FROM pg_database WHERE datname = %s", (database,))
            return cursor.fetchone() is not None

    def drop_database(self, database):
        from psycopg2 import sql

        with self.maintenance().cursor() as cursor:
            cursor.execute(sql.SQL("DROP DATABASE IF EXISTS {}").format(sql.Identifier(database)))

    def limited_account(self):
        """Create a login without the right to create databases; False when that is not allowed either."""
        import psycopg2

        try:
            with self.maintenance().cursor() as cursor:
                cursor.execute("DROP ROLE IF EXISTS {}".format(self.LIMITED))
                cursor.execute("CREATE ROLE {} LOGIN PASSWORD '{}' NOCREATEDB".format(self.LIMITED, self.PASSWORD))
        except psycopg2.Error:
            return False
        self.addCleanup(self.drop_role)
        return True

    def drop_role(self):
        with self.maintenance().cursor() as cursor:
            cursor.execute("DROP ROLE IF EXISTS {}".format(self.LIMITED))

    def storage(self, database, user=None, password=None):
        return WorkflowStorage(host=self.fields["host"], port=int(self.fields["port"]), dbname=database,
                               user=user or self.fields["user"], password=password or self.fields["password"])

    def test_a_missing_database_is_created_once_and_gets_its_table(self):
        storage = self.storage(self.CREATED)
        storage.ensure_database()
        self.assertTrue(self.exists(self.CREATED))
        storage.ensure_database()
        storage.ensure_schema()
        self.assertEqual(storage.health(), "ready")

    def test_a_connection_string_gets_its_database_created_too(self):
        from psycopg2.extensions import make_dsn

        storage = WorkflowStorage(make_dsn(**dict(self.fields, dbname=self.CREATED)))
        storage.ensure_database()
        storage.ensure_schema()
        self.assertEqual(storage.health(), "ready")

    def test_an_account_that_may_not_create_databases_is_reported(self):
        if not self.limited_account():
            self.skipTest("the account of the test database may not create roles")
        storage = self.storage(self.CREATED, user=self.LIMITED, password=self.PASSWORD)
        with self.assertRaises(DatabaseMissing) as raised:
            storage.ensure_database()
        self.assertIn("'{}' does not exist and the account is not allowed to create it".format(self.CREATED),
                      str(raised.exception))
        self.assertNotIn(self.PASSWORD, str(raised.exception))
        self.assertFalse(self.exists(self.CREATED))


if __name__ == "__main__":
    unittest.main()
