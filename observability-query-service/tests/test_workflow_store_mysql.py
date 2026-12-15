# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

"""Round trip against a real MySQL.

Set OBS_TEST_MYSQL_DSN to ``mysql://user:password@host:3306/scratch`` of a scratch database to run it; the test
empties the workflow table of that database. The provisioning tests also create and drop a database and, when
the account may create users, a login without the right to create databases on the same server:

    python -m unittest discover -s tests
"""

import os
import unittest
from urllib.parse import quote

from observability_query_service.dbconfig import mysql_params
from observability_query_service.storage import DatabaseMissing, StorageUnavailable, WorkflowStorage
from workflow_store_contract import StoreContract

CREATE_DATABASE_TESTS = "set OBS_TEST_MYSQL_DSN to a scratch database to run this test"


@unittest.skipUnless(os.environ.get("OBS_TEST_MYSQL_DSN"), CREATE_DATABASE_TESTS)
class WorkflowStoreMySQLTests(StoreContract, unittest.TestCase):
    def setUp(self):
        self.storage = WorkflowStorage(os.environ["OBS_TEST_MYSQL_DSN"])
        self.storage.ensure_database()
        super().setUp()

    def profile_fields(self):
        fields = mysql_params(os.environ["OBS_TEST_MYSQL_DSN"])
        self.password = fields["password"]
        return dict(fields, connect_timeout=5)


@unittest.skipUnless(os.environ.get("OBS_TEST_MYSQL_DSN"), CREATE_DATABASE_TESTS)
class DatabaseProvisioningMySQLTests(unittest.TestCase):
    """The refused case creates a login of its own, which needs the right to create users."""

    CREATED = "observability_test_created"
    LIMITED = "obs_test_without_create"
    PASSWORD = "limited-account"

    def setUp(self):
        self.fields = mysql_params(os.environ["OBS_TEST_MYSQL_DSN"])
        self.drop_database(self.CREATED)
        self.addCleanup(self.drop_database, self.CREATED)
        self.drop_user()
        self.addCleanup(self.drop_user)

    def maintenance(self):
        """A connection without a default database, as the account of the test database."""
        import pymysql

        connection = pymysql.connect(**dict(self.fields, database=None, autocommit=True))
        self.addCleanup(connection.close)
        return connection

    def exists(self, database):
        with self.maintenance().cursor() as cursor:
            cursor.execute("SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = %s", (database,))
            return cursor.fetchone() is not None

    def drop_database(self, database):
        with self.maintenance().cursor() as cursor:
            cursor.execute("DROP DATABASE IF EXISTS `{}`".format(database))

    def drop_user(self):
        with self.maintenance().cursor() as cursor:
            cursor.execute("DROP USER IF EXISTS '{}'@'%'".format(self.LIMITED))

    def limited_account(self):
        """Create a login with every right on the scratch database and none elsewhere; False when that is not allowed."""
        import pymysql

        try:
            with self.maintenance().cursor() as cursor:
                cursor.execute("CREATE USER '{}'@'%' IDENTIFIED BY '{}'".format(self.LIMITED, self.PASSWORD))
                cursor.execute("GRANT ALL ON `{}`.* TO '{}'@'%'".format(self.fields["database"], self.LIMITED))
        except pymysql.MySQLError:
            self.drop_user()
            return False
        return True

    def storage(self, database, user=None, password=None):
        return WorkflowStorage(host=self.fields["host"], port=self.fields["port"], database=database,
                               user=user or self.fields["user"],
                               password=self.fields["password"] if password is None else password)

    def test_a_missing_database_is_created_once_and_gets_its_table(self):
        storage = self.storage(self.CREATED)
        storage.ensure_database()
        self.assertTrue(self.exists(self.CREATED))
        storage.ensure_database()
        storage.ensure_schema()
        storage.ensure_schema()
        self.assertEqual(storage.health(), "ready")

    def test_a_connection_url_gets_its_database_created_too(self):
        url = "mysql://{}:{}@{}:{}/{}".format(self.fields["user"], quote(self.fields["password"], safe=""),
                                              self.fields["host"], self.fields["port"], self.CREATED)
        storage = WorkflowStorage(url)
        storage.ensure_database()
        storage.ensure_schema()
        self.assertEqual(storage.health(), "ready")

    def test_an_account_that_may_not_create_databases_is_reported(self):
        if not self.limited_account():
            self.skipTest("the account of the test database may not create users")
        storage = self.storage(self.CREATED, user=self.LIMITED, password=self.PASSWORD)
        with self.assertRaises(DatabaseMissing) as raised:
            storage.ensure_database()
        self.assertIn("'{}' does not exist and the account is not allowed to create it".format(self.CREATED),
                      str(raised.exception))
        self.assertNotIn(self.PASSWORD, str(raised.exception))
        self.assertFalse(self.exists(self.CREATED))

    def test_the_limited_account_gets_its_table_in_a_database_it_was_granted(self):
        if not self.limited_account():
            self.skipTest("the account of the test database may not create users")
        storage = self.storage(self.fields["database"], user=self.LIMITED, password=self.PASSWORD)
        storage.ensure_schema()
        self.assertEqual(storage.health(), "ready")

    def test_a_refused_login_is_not_taken_for_a_missing_database(self):
        storage = self.storage(self.CREATED, password="not-the-password")
        with self.assertRaises(StorageUnavailable) as raised:
            storage.ensure_database()
        self.assertNotIsInstance(raised.exception, DatabaseMissing)
        self.assertNotIn("not-the-password", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
