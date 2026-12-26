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

"""Connection settings of the workflow store.

They are resolved the way orchestration-center resolves a database profile: a process variable wins over
``.env`` in the service directory, which wins over ``etc/conf/db/<profile>.json``, which wins over the
defaults. The profile file names the variable that holds the password; the password itself is never
written to it. ``OBS_PG_DSN`` and ``OBS_MYSQL_DSN`` are complete connection strings and take the place of
the profile. Without any of them the store is off.

A mistake is reported before a connection is opened. The message names the setting, never its value.
"""

import json
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlsplit

DSN_ENVS = {"postgresql": "OBS_PG_DSN", "mysql": "OBS_MYSQL_DSN"}
PROFILE_ENV = "OBS_DB_PROFILE"
CONFIG_DIR_ENV = "OBS_DB_CONFIG_DIR"
DEFAULT_PROFILE = "postgresql"
VARIABLE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
MYSQL_URL_SCHEMES = ("mysql", "mysql+pymysql")


class DatabaseConfigError(ValueError):
    """A configuration mistake; the message names the setting, never its value."""


@dataclass(frozen=True)
class DatabaseProfile:
    """The fields of one kind of database: their defaults, the variables that override them and the secrets.

    The first variable of a field belongs to this service; one of them alone switches the store on.
    """

    defaults: dict
    env: dict
    secrets: dict = field(default_factory=dict)
    required: tuple = ()
    integers: dict = field(default_factory=dict)


PROFILES = {
    "postgresql": DatabaseProfile(
        {"host": "127.0.0.1", "port": 5432, "database": "observability", "connect_timeout": 5},
        {"host": ("OBS_PG_HOST", "DB_HOST"),
         "port": ("OBS_PG_PORT", "DB_PORT"),
         "database": ("OBS_PG_DATABASE", "DB_NAME"),
         "user": ("OBS_PG_USER", "DB_USERNAME"),
         "connect_timeout": ("OBS_PG_CONNECT_TIMEOUT",)},
        {"password": ("OBS_PG_PASSWORD", "DB_PASSWORD")},
        ("user", "password"),
        {"port": (1, 65535), "connect_timeout": (1, 86400)}),
    "mysql": DatabaseProfile(
        {"host": "127.0.0.1", "port": 3306, "database": "observability", "connect_timeout": 5},
        {"host": ("OBS_MYSQL_HOST", "DB_HOST"),
         "port": ("OBS_MYSQL_PORT", "DB_PORT"),
         "database": ("OBS_MYSQL_DATABASE", "DB_NAME"),
         "user": ("OBS_MYSQL_USER", "DB_USERNAME"),
         "connect_timeout": ("OBS_MYSQL_CONNECT_TIMEOUT",)},
        {"password": ("OBS_MYSQL_PASSWORD", "DB_PASSWORD")},
        ("user", "password"),
        {"port": (1, 65535), "connect_timeout": (1, 86400)}),
}

MYSQL_FIELDS = ("host", "port", "database", "user", "password", "connect_timeout")


def mysql_params(dsn):
    """The fields of a MySQL connection URL, as ``pymysql.connect`` takes them.

    ``mysql://user:password@host[:3306]/database``; the database falls back to the default of the
    profile and ``charset`` is the only query parameter that is read. The message of a mistake never
    repeats the URL.
    """
    name = DSN_ENVS["mysql"]
    try:
        url = urlsplit(dsn.strip())
        port = url.port
    except ValueError:
        raise DatabaseConfigError("{}: expected mysql://user:password@host[:port]/database".format(name)) from None
    if url.scheme.lower() not in MYSQL_URL_SCHEMES or not url.hostname or not url.username:
        raise DatabaseConfigError("{}: expected mysql://user:password@host[:port]/database".format(name))
    query = dict(parse_qsl(url.query, keep_blank_values=True))
    if set(query) - {"charset"}:
        raise DatabaseConfigError("{}: only charset is read as a query parameter".format(name))
    charset = query.get("charset", "utf8mb4")
    if not VARIABLE.fullmatch(charset):
        raise DatabaseConfigError("{}: invalid charset".format(name))
    return {"host": url.hostname, "port": port or 3306, "user": unquote(url.username),
            "password": unquote(url.password or ""), "database": url.path.strip("/") or "observability", "charset": charset}


def service_root():
    """The directory of the package, which is the service directory in a source checkout."""
    return Path(__file__).resolve().parent.parent


def read_dotenv(path):
    """The ``KEY=VALUE`` lines of a ``.env`` file, read as written; a missing file is empty."""
    if not path.exists():
        return {}
    try:
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    except (OSError, UnicodeError):
        raise DatabaseConfigError("Cannot read .env; check its encoding and permissions") from None
    values = {}
    for number, line in enumerate(lines, 1):
        line = line.strip()
        if line.startswith("export "):
            line = line[7:]
        if not line or line.startswith("#"):
            continue
        key, separator, value = line.partition("=")
        if not separator or not VARIABLE.fullmatch(key.strip()):
            raise DatabaseConfigError(".env line {} is not KEY=VALUE".format(number))
        value = value.strip()
        if len(value) > 1 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        values[key.strip()] = value
    return values


def _first(layers, names, empty=False):
    """The value of the first of ``names`` that is set in the outermost layer that has one."""
    for layer in layers:
        for alias in names:
            if alias in layer and layer[alias] is not None and (empty or layer[alias]):
                return layer[alias]
    return None


def _layers(root):
    """The process variables and then ``.env`` of the service directory, the outer layer first."""
    return os.environ, read_dotenv(Path(root) / ".env")


def _config_directory(root, env):
    directory = Path(env.get(CONFIG_DIR_ENV, "").strip() or "etc/conf/db")
    return directory if directory.is_absolute() else Path(root) / directory


def _read_profile(path):
    """The fields of the profile; no file is an empty profile and a broken file is an error."""
    if not path.exists():
        return {}

    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise DatabaseConfigError("{}: a field is given twice".format(path.name))
            result[key] = value
        return result

    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique)
    except DatabaseConfigError:
        raise
    except (OSError, UnicodeError, ValueError):
        raise DatabaseConfigError("Cannot read {}; check the JSON syntax and the permissions".format(path.name)) from None
    if not isinstance(data, dict):
        raise DatabaseConfigError("{} must contain a JSON object".format(path.name))
    return data


def _resolve(profile, path, layers):
    """Process variables > ``.env`` > the profile file > the defaults."""
    raw = _read_profile(path)
    name = path.name
    allowed = set(profile.defaults) | set(profile.env) | {secret + "_env" for secret in profile.secrets}
    for key in raw:
        if key in profile.secrets:
            raise DatabaseConfigError("{}: {} is not allowed in the file; name the variable that holds it with {}_env"
                                      .format(name, key, key))
        if key not in allowed:
            field_name = key if isinstance(key, str) and VARIABLE.fullmatch(key) else "(unnamed)"
            raise DatabaseConfigError("{}: unsupported field {}; allowed: {}".format(name, field_name, ", ".join(sorted(allowed))))
    config = {**profile.defaults, **raw}
    for key, aliases in profile.env.items():
        value = _first(layers, aliases)
        if value is not None:
            config[key] = value
    for secret, aliases in profile.secrets.items():
        names = (raw[secret + "_env"],) if secret + "_env" in raw else aliases
        if secret + "_env" in raw and (not isinstance(names[0], str) or not VARIABLE.fullmatch(names[0])):
            raise DatabaseConfigError("{}: {}_env must name an environment variable".format(name, secret))
        value = _first(layers, names, empty=True)
        if value is None and secret in profile.required:
            raise DatabaseConfigError("{}: {} is not set".format(name, names[0]))
        config.pop(secret + "_env", None)
        if value is not None:
            config[secret] = value
    for key in ("host", "database") + tuple(key for key in profile.required if key not in profile.secrets):
        value = config.get(key)
        if not isinstance(value, str) or not value.strip() or value.startswith("<"):
            raise DatabaseConfigError("{}: configure {}".format(name, key))
        config[key] = value.strip()
    for key, (low, high) in profile.integers.items():
        value = config[key]
        try:
            if isinstance(value, bool):
                raise ValueError
            number = int(value)
            if str(number) != str(value).strip() or not low <= number <= high:
                raise ValueError
        except (TypeError, ValueError):
            raise DatabaseConfigError("{}: invalid {}".format(name, key)) from None
        config[key] = number
    return config


def connection_settings(root=None):
    """What ``WorkflowStorage`` connects to, or None when nothing configures the store.

    A connection string (``OBS_PG_DSN`` or ``OBS_MYSQL_DSN``, never both) is complete. Otherwise the
    profile named by ``OBS_DB_PROFILE`` (``postgresql`` by default) applies as soon as its file exists or
    one of its own variables is set.
    """
    root = Path(root) if root is not None else service_root()
    process, dotenv = _layers(root)
    env = {**dotenv, **process}
    dsns = {profile: env.get(variable, "").strip() for profile, variable in DSN_ENVS.items()}
    if all(dsns.values()):
        raise DatabaseConfigError("{} and {} are both set; a connection string takes the place of the profile, "
                                  "so set only one of them".format(DSN_ENVS["postgresql"], DSN_ENVS["mysql"]))
    for profile, dsn in dsns.items():
        if dsn:
            if profile == "mysql":
                mysql_params(dsn)
            return {"dsn": dsn, "profile": profile}
    name = env.get(PROFILE_ENV, "").strip() or DEFAULT_PROFILE
    if name not in PROFILES:
        raise DatabaseConfigError("Unsupported workflow store profile in {}; the workflow store supports {}"
                                  .format(PROFILE_ENV, ", ".join(sorted(PROFILES))))
    profile = PROFILES[name]
    path = _config_directory(root, env) / (name + ".json")
    own_variables = [aliases[0] for aliases in list(profile.env.values()) + list(profile.secrets.values())]
    if not path.exists() and _first((process, dotenv), own_variables) is None:
        return None
    config = _resolve(profile, path, (process, dotenv))
    if name == "mysql":
        return {**{key: config[key] for key in MYSQL_FIELDS}, "profile": name}
    return {"host": config["host"], "port": config["port"], "dbname": config["database"], "user": config["user"],
            "password": config["password"], "connect_timeout": config["connect_timeout"], "profile": name}


def describe(settings):
    """The database the settings name and the setting they come from, without any credential."""
    profile = settings.get("profile", DEFAULT_PROFILE)
    if "dsn" not in settings:
        return "database {} at {}:{} ({} profile)".format(settings.get("database", settings.get("dbname")),
                                                           settings["host"], settings["port"], profile)
    try:
        url = urlsplit(settings["dsn"]) if "://" in settings["dsn"] else None
        host, port = (url.hostname, url.port) if url else (None, None)
    except ValueError:
        host, port = None, None
    if not host:
        return DSN_ENVS[profile]
    return "database {} at {}{} ({})".format(url.path.strip("/"), host, ":" + str(port) if port else "", DSN_ENVS[profile])
