# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

"""The workflow store connection settings: profile file, .env, process variables and connection string."""

import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from observability_query_service import server
from observability_query_service.dbconfig import DatabaseConfigError, connection_settings, describe, service_root
from observability_query_service.repository import WorkflowRepository
from observability_query_service.server import main
from observability_query_service.storage import DatabaseMissing, WorkflowStorage

SERVICE_ROOT = Path(__file__).resolve().parents[1]
LOCAL = {"host": "127.0.0.1", "port": 5432, "dbname": "observability", "user": "obs", "password": "pw",
         "connect_timeout": 5, "profile": "postgresql"}
MYSQL_LOCAL = {"host": "127.0.0.1", "port": 3306, "database": "observability", "user": "obs", "password": "pw",
               "connect_timeout": 5, "profile": "mysql"}


class ScratchService(unittest.TestCase):
    """A scratch service directory and a process environment without any database setting."""

    def setUp(self):
        patcher = unittest.mock.patch.dict(os.environ, {}, clear=True)
        patcher.start()
        self.addCleanup(patcher.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def profile(self, content, name="postgresql.json"):
        path = self.root / "etc/conf/db" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content if isinstance(content, str) else json.dumps(content), encoding="utf-8")
        return path

    def dotenv(self, text):
        (self.root / ".env").write_text(text, encoding="utf-8")

    def settings(self):
        return connection_settings(self.root)

    def assertRejected(self, message):
        return self.assertRaisesRegex(DatabaseConfigError, message)


class SourceTests(ScratchService):
    def test_nothing_configured_leaves_the_store_off(self):
        self.assertIsNone(self.settings())
        self.assertEqual(service_root(), SERVICE_ROOT)
        templates = self.root / "etc/conf/db"
        templates.mkdir(parents=True)
        for template in (SERVICE_ROOT / "etc/conf/db").glob("*.template"):
            shutil.copy(template, templates / template.name)
        self.assertIsNone(connection_settings(self.root), "the templates of a checkout do not switch the store on")

    def test_profile_file_with_the_password_in_the_process_environment(self):
        self.profile({"host": "10.0.0.5", "port": 5433, "database": "obs", "user": "obs",
                      "password_env": "OBS_PG_PASSWORD", "connect_timeout": 9})
        os.environ["OBS_PG_PASSWORD"] = "pw"
        self.assertEqual(self.settings(), dict(LOCAL, host="10.0.0.5", port=5433, dbname="obs", connect_timeout=9))

    def test_process_variables_override_dotenv_which_overrides_the_file(self):
        self.profile({"host": "file", "database": "file_db", "user": "file_user", "password_env": "STORE_PASSWORD"})
        self.dotenv("export STORE_PASSWORD=\"literal${OTHER}\"\nOBS_PG_HOST=dotenv\nOBS_PG_DATABASE=dotenv_db\n")
        os.environ.update({"DB_HOST": "process", "OBS_PG_USER": "process_user", "STORE_PASSWORD": "process"})
        self.assertEqual(self.settings(), dict(LOCAL, host="process", dbname="dotenv_db", user="process_user",
                                               password="process"))

    def test_custom_password_reference_is_not_replaced_by_the_default_variable(self):
        self.profile({"user": "obs", "password_env": "AUDIT_SECRET"})
        os.environ["OBS_PG_PASSWORD"] = "other-password"
        with self.assertRejected("postgresql.json: AUDIT_SECRET is not set"):
            self.settings()

    def test_variables_alone_configure_the_store_without_writing_any_file(self):
        os.environ.update({"OBS_PG_USER": "obs", "OBS_PG_PASSWORD": ""})
        self.assertEqual(self.settings(), dict(LOCAL, password=""))
        self.assertEqual(list(self.root.iterdir()), [])

    def test_generic_variables_alone_do_not_switch_the_store_on(self):
        os.environ.update({"DB_HOST": "elsewhere", "DB_USERNAME": "obs", "DB_PASSWORD": "pw"})
        self.assertIsNone(self.settings())

    def test_connection_string_takes_the_place_of_the_profile(self):
        self.profile({"host": "file", "user": "file", "password": "do-not-print"})
        os.environ["OBS_PG_DSN"] = "  postgresql://obs:do-not-print@db:5432/observability  "
        self.assertEqual(self.settings(), {"dsn": "postgresql://obs:do-not-print@db:5432/observability",
                                           "profile": "postgresql"})

    def test_profile_directory_can_be_moved(self):
        external = self.root / "external"
        external.mkdir()
        (external / "postgresql.json").write_text(json.dumps({"user": "obs"}), encoding="utf-8")
        self.dotenv("OBS_DB_CONFIG_DIR=external\nOBS_PG_PASSWORD=pw\n")
        self.assertEqual(self.settings(), LOCAL)
        os.environ["OBS_DB_CONFIG_DIR"] = str(external)
        self.assertEqual(self.settings(), LOCAL)

    def test_other_profiles_are_rejected_and_other_files_are_not_read(self):
        os.environ["OBS_DB_PROFILE"] = "oracle"
        with self.assertRejected("Unsupported workflow store profile in OBS_DB_PROFILE"):
            self.settings()
        os.environ.update({"OBS_DB_PROFILE": "postgresql", "OBS_PG_PASSWORD": "pw"})
        self.profile({"user": "obs"})
        self.profile({"user": "obs", "password": "inactive"}, name="mysql.json")
        self.assertEqual(self.settings(), LOCAL)


class MySqlProfileTests(ScratchService):
    def mysql(self, content):
        return self.profile(content, name="mysql.json")

    def test_profile_file_with_the_password_in_the_dotenv(self):
        os.environ["OBS_DB_PROFILE"] = "mysql"
        self.mysql({"host": "10.0.0.5", "port": 3307, "database": "obs", "user": "obs",
                    "password_env": "OBS_MYSQL_PASSWORD", "connect_timeout": 9})
        self.dotenv("OBS_MYSQL_PASSWORD=pw\n")
        self.assertEqual(self.settings(), dict(MYSQL_LOCAL, host="10.0.0.5", port=3307, database="obs", connect_timeout=9))

    def test_variables_switch_the_store_on_once_the_profile_is_selected(self):
        os.environ.update({"OBS_MYSQL_USER": "obs", "OBS_MYSQL_PASSWORD": ""})
        self.assertIsNone(self.settings(), "the default profile is postgresql, whose variables are not set")
        os.environ["OBS_DB_PROFILE"] = "mysql"
        self.assertEqual(self.settings(), dict(MYSQL_LOCAL, password=""))
        self.mysql({"host": "file", "user": "file_user", "password_env": "OBS_MYSQL_PASSWORD"})
        self.assertEqual(self.settings(), dict(MYSQL_LOCAL, host="file", password=""),
                         "a process variable wins over the file")

    def test_connection_url_takes_the_place_of_the_profile(self):
        self.mysql({"host": "file", "user": "file", "password": "do-not-print"})
        os.environ["OBS_MYSQL_DSN"] = "  mysql://obs:do-not-print@db:3306/observability  "
        self.assertEqual(self.settings(), {"dsn": "mysql://obs:do-not-print@db:3306/observability", "profile": "mysql"})
        self.assertEqual(WorkflowStorage.from_environment(self.root).profile, "mysql")

    def test_two_connection_strings_are_a_mistake(self):
        os.environ.update({"OBS_PG_DSN": "postgresql://obs:pw@db/obs", "OBS_MYSQL_DSN": "mysql://obs:pw@db/obs"})
        self.assertRejected("OBS_PG_DSN and OBS_MYSQL_DSN are both set")

    def test_a_connection_url_is_checked_before_a_connection_is_opened(self):
        for dsn, message in (("postgresql://obs:do-not-print@db/obs", "OBS_MYSQL_DSN: expected mysql://"),
                             ("mysql://obs:do-not-print@db:not-a-port/obs", "OBS_MYSQL_DSN: expected mysql://"),
                             ("mysql://db/observability", "OBS_MYSQL_DSN: expected mysql://"),
                             ("mysql://obs:do-not-print@db/observability?charset=utf8;4", "OBS_MYSQL_DSN: invalid charset"),
                             ("mysql://obs:do-not-print@db/observability?ssl=do-not-print",
                              "OBS_MYSQL_DSN: only charset is read as a query parameter")):
            with self.subTest(dsn=dsn.split("@")[-1]):
                os.environ["OBS_MYSQL_DSN"] = dsn
                with self.assertRejected(message) as raised:
                    self.settings()
                self.assertNotIn("do-not-print", str(raised.exception))

    def test_mysql_fields_are_validated_without_their_values(self):
        os.environ.update({"OBS_DB_PROFILE": "mysql", "OBS_MYSQL_PASSWORD": "pw-do-not-print"})
        for fields, message in (({"password": "do-not-print"}, "mysql.json: password is not allowed in the file"),
                                ({"dbname": "do-not-print"}, "mysql.json: unsupported field dbname"),
                                ({"port": "do-not-print"}, "mysql.json: invalid port"),
                                ({"host": "<DB_HOST>"}, "mysql.json: configure host"),
                                ({"database": 3306}, "mysql.json: configure database")):
            with self.subTest(message=message):
                self.mysql({"user": "obs", **fields})
                with self.assertRejected(message) as raised:
                    self.settings()
                self.assertNotIn("do-not-print", str(raised.exception))

    def test_missing_user_and_password_are_named(self):
        os.environ["OBS_DB_PROFILE"] = "mysql"
        self.mysql({})
        os.environ["OBS_MYSQL_PASSWORD"] = "pw"
        self.assertRejected("mysql.json: configure user")
        os.environ.update({"OBS_MYSQL_USER": "obs"})
        del os.environ["OBS_MYSQL_PASSWORD"]
        self.assertRejected("mysql.json: OBS_MYSQL_PASSWORD is not set")

    def test_the_template_is_not_a_configuration(self):
        template = json.loads((SERVICE_ROOT / "etc/conf/db/mysql.json.template").read_text(encoding="utf-8"))
        self.mysql(template)
        os.environ.update({"OBS_DB_PROFILE": "mysql", "OBS_MYSQL_PASSWORD": "pw"})
        with self.assertRejected("mysql.json: configure user") as raised:
            self.settings()
        self.assertNotIn(template["user"], str(raised.exception))


class MistakeTests(ScratchService):
    def assertRejectedWithoutValues(self, message, *values):
        with self.assertRejected(message) as raised:
            self.settings()
        for value in values:
            self.assertNotIn(value, str(raised.exception))

    def test_values_never_appear_in_a_message(self):
        os.environ["OBS_PG_PASSWORD"] = "pw-do-not-print"
        for fields, message in (
                ({"password": "do-not-print"}, "password is not allowed in the file"),
                ({"dbname": "do-not-print"}, "unsupported field dbname"),
                ({"password_env": "do-not-print!"}, "password_env must name an environment variable"),
                ({"port": "do-not-print"}, "invalid port"),
                ({"port": 70000}, "invalid port"),
                ({"port": True}, "invalid port"),
                ({"connect_timeout": "2.5"}, "invalid connect_timeout"),
                ({"connect_timeout": 0}, "invalid connect_timeout"),
                ({"host": "<DB_HOST>"}, "configure host"),
                ({"database": 5432}, "configure database")):
            with self.subTest(message=message):
                self.profile({"user": "obs", **fields})
                self.assertRejectedWithoutValues(message, "do-not-print", "DB_HOST")

    def test_a_field_may_only_be_given_once(self):
        self.profile('{"user": "a", "user": "do-not-print", "password_env": "OBS_PG_PASSWORD"}')
        os.environ["OBS_PG_PASSWORD"] = "pw"
        self.assertRejectedWithoutValues("postgresql.json: a field is given twice", "do-not-print")

    def test_unreadable_profile_is_reported(self):
        os.environ["OBS_PG_PASSWORD"] = "pw"
        for content in ("{invalid", "[]", '"do-not-print"'):
            self.profile(content)
            with self.assertRejected("postgresql.json") as raised:
                self.settings()
            self.assertNotIn("do-not-print", str(raised.exception))

    def test_the_template_is_not_a_configuration(self):
        template = json.loads((SERVICE_ROOT / "etc/conf/db/postgresql.json.template").read_text(encoding="utf-8"))
        self.profile(template)
        os.environ["OBS_PG_PASSWORD"] = "pw"
        self.assertRejectedWithoutValues("postgresql.json: configure user", template["user"])

    def test_missing_user_and_password_are_named(self):
        self.profile({})
        os.environ["OBS_PG_PASSWORD"] = "pw"
        self.assertRejectedWithoutValues("postgresql.json: configure user")
        os.environ.update({"OBS_PG_USER": "obs"})
        del os.environ["OBS_PG_PASSWORD"]
        self.assertRejectedWithoutValues("postgresql.json: OBS_PG_PASSWORD is not set")

    def test_dotenv_is_read_as_written(self):
        self.dotenv("# comment\n\nexport OBS_PG_USER='obs'\nOBS_PG_PASSWORD=\"p w=$HOME\"\n")
        self.assertEqual(self.settings(), dict(LOCAL, password="p w=$HOME"))
        self.dotenv("OBS_PG_PASSWORD=pw\nthis line has no equal sign\n")
        self.assertRejectedWithoutValues(".env line 2 is not KEY=VALUE", "equal sign")


class TemplateTests(unittest.TestCase):
    def test_templates_are_secret_free_and_the_real_files_are_ignored_by_git(self):
        for name, password_env in (("postgresql", "OBS_PG_PASSWORD"), ("mysql", "OBS_MYSQL_PASSWORD")):
            template = SERVICE_ROOT / "etc/conf/db" / (name + ".json.template")
            config = json.loads(template.read_text(encoding="utf-8"))
            self.assertEqual(set(config), {"host", "port", "database", "user", "password_env", "connect_timeout"})
            self.assertEqual((config["password_env"], config["port"]), (password_env, 5432 if name == "postgresql" else 3306))
        ignored = (SERVICE_ROOT.parent / ".gitignore").read_text(encoding="utf-8").splitlines()
        for rule in ("observability-query-service/etc/conf/db/*.json", "observability-query-service/.env"):
            self.assertIn(rule, ignored)


class StorageWiringTests(ScratchService):
    def test_storage_follows_the_settings(self):
        self.assertIsNone(WorkflowStorage.from_environment(self.root))
        os.environ["OBS_PG_DSN"] = "postgresql://obs:pw@db/observability"
        self.assertEqual(WorkflowStorage.from_environment(self.root).dsn, "postgresql://obs:pw@db/observability")

    def test_connection_receives_the_profile_fields(self):
        os.environ.update({"OBS_PG_HOST": "10.0.0.5", "OBS_PG_USER": "obs", "OBS_PG_PASSWORD": "pw",
                           "OBS_PG_CONNECT_TIMEOUT": "9"})
        driver = unittest.mock.MagicMock()
        with unittest.mock.patch.dict(sys.modules, {"psycopg2": driver}):
            with WorkflowStorage.from_environment(self.root).connection():
                pass
        driver.connect.assert_called_once_with(None, host="10.0.0.5", port=5432, dbname="observability", user="obs",
                                               password="pw", connect_timeout=9)

    def test_mysql_connection_receives_the_profile_fields(self):
        os.environ.update({"OBS_DB_PROFILE": "mysql", "OBS_MYSQL_HOST": "10.0.0.5", "OBS_MYSQL_USER": "obs",
                           "OBS_MYSQL_PASSWORD": "pw", "OBS_MYSQL_CONNECT_TIMEOUT": "9"})
        driver = unittest.mock.MagicMock()
        with unittest.mock.patch.dict(sys.modules, {"pymysql": driver}):
            with WorkflowStorage.from_environment(self.root).connection():
                pass
        driver.connect.assert_called_once_with(host="10.0.0.5", port=3306, database="observability", user="obs",
                                               password="pw", charset="utf8mb4", connect_timeout=9, autocommit=False)

    def test_the_store_is_described_without_its_credentials(self):
        dsn = WorkflowStorage("postgresql://obs:secret@10.0.0.5:5432/obs?sslmode=require")
        self.assertEqual(describe(dsn.settings), "database obs at 10.0.0.5:5432 (OBS_PG_DSN)")
        for text in ("host=10.0.0.5 password=secret", "postgresql://obs:secret@10.0.0.5:99999/obs"):
            self.assertEqual(WorkflowStorage(text).describe(), "OBS_PG_DSN")
        profile = WorkflowStorage(**dict(LOCAL, password="secret"))
        self.assertEqual(profile.describe(), "database observability at 127.0.0.1:5432 (postgresql profile)")
        self.assertEqual(WorkflowStorage("mysql+pymysql://obs:secret@10.0.0.5/obs").describe(),
                         "database obs at 10.0.0.5 (OBS_MYSQL_DSN)")
        self.assertEqual(WorkflowStorage("mysql://obs:secret@db:99999/obs").describe(), "OBS_MYSQL_DSN")
        self.assertEqual(WorkflowStorage(**dict(MYSQL_LOCAL, password="secret")).describe(),
                         "database observability at 127.0.0.1:3306 (mysql profile)")


class StartupTests(unittest.TestCase):
    def test_a_configuration_mistake_stops_the_service_with_the_field_name(self):
        repository = unittest.mock.patch.object(WorkflowRepository, "from_environment")
        storage = unittest.mock.patch.object(WorkflowStorage, "from_environment",
                                             side_effect=DatabaseConfigError("postgresql.json: configure user"))
        with repository, storage:
            with self.assertRaises(SystemExit) as stopped:
                main()
        self.assertEqual(str(stopped.exception), "Workflow store configuration error: postgresql.json: configure user")

    def test_a_database_the_account_cannot_create_is_explained_and_the_service_goes_on(self):
        storage = unittest.mock.Mock()
        storage.ensure_database.side_effect = DatabaseMissing("database 'obs' does not exist and the account is not "
                                                              "allowed to create it")
        report = io.StringIO()
        with unittest.mock.patch.object(WorkflowRepository, "from_environment"), \
                unittest.mock.patch.object(WorkflowStorage, "from_environment", return_value=storage), \
                unittest.mock.patch.object(server, "WorkflowSync"), \
                unittest.mock.patch.object(server, "ThreadingHTTPServer"), \
                contextlib.redirect_stderr(report), contextlib.redirect_stdout(io.StringIO()):
            main()
        storage.ensure_schema.assert_not_called()
        self.assertIn("Workflow store database 'obs' does not exist and the account is not allowed to create it, "
                      "so the list is read live.", report.getvalue())
        self.assertIn("then restart the service.", report.getvalue())


if __name__ == "__main__":
    unittest.main()
