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

from observability_query_service.storage import DatabaseMissing, WorkflowStorage
from workflow_store_contract import StoreContract

CREATE_DATABASE_TESTS = "set OBS_TEST_PG_DSN to a scratch database to run this test"


@unittest.skipUnless(os.environ.get("OBS_TEST_PG_DSN"), "set OBS_TEST_PG_DSN to a scratch database to run this test")
class WorkflowStorePostgreSQLTests(StoreContract, unittest.TestCase):
    def setUp(self):
        self.storage = WorkflowStorage(os.environ["OBS_TEST_PG_DSN"])
        super().setUp()

    def profile_fields(self):
        from psycopg2.extensions import parse_dsn

        fields = parse_dsn(os.environ["OBS_TEST_PG_DSN"])
        self.password = fields["password"]
        return {"host": fields["host"], "port": int(fields["port"]), "dbname": fields["dbname"], "user": fields["user"],
                "password": fields["password"], "connect_timeout": 5}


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
