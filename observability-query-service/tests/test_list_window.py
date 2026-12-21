# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

"""The workflow list: the time window it is read for and the page it returns."""

import json
import threading
import unittest
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from observability_query_service.server import create_handler
from observability_query_service.service import InvalidQuery, WorkflowQueryService, parse_time_range

NOW = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)


def run(run_id, started_at, **fields):
    task = {"runId": run_id, "workflowId": "wf-a", "workflowType": "type-a", "name": "complaint", "status": "success",
            "startedAt": started_at, "durationMs": 1000, "spanCount": 5, "traceId": "trace-" + run_id, "agents": ["waimo"]}
    task.update(fields)
    return task


class FakeRepository:
    """The run reports on disk."""

    def __init__(self, tasks):
        self.tasks_on_disk = tasks
        self.enriched = []

    def tasks(self):
        return [dict(task) for task in self.tasks_on_disk]

    def enrich_workflow_summary(self, task):
        self.enriched.append(task["runId"])

    def health(self):
        return {"trace": "ready", "metric": "ready", "log": "ready"}


class TimeWindowTests(unittest.TestCase):
    def test_timestamps_are_compared_as_moments_whatever_their_zone(self):
        tasks = [run("run-1", "2026-12-07T08:20:39.061741Z"), run("run-2", "2026-12-07T00:30:00Z")]
        page = WorkflowQueryService(FakeRepository(tasks)).list_workflows({"from": "2026-12-07T08:00:00+00:00", "to": "2026-12-07T16:30:00+08:00"})
        self.assertEqual([item["runId"] for item in page["items"]], ["run-1"])
        self.assertEqual(page["meta"]["window"], {"from": "2026-12-07T08:00:00Z", "to": "2026-12-07T08:30:00Z"})

    def test_the_window_starts_inclusive_and_ends_exclusive(self):
        tasks = [run("before", "2026-12-06T23:59:59Z"), run("first", "2026-12-07T00:00:00Z"),
                 run("last", "2026-12-07T23:59:59.999999Z"), run("after", "2026-12-08T00:00:00Z")]
        page = WorkflowQueryService(FakeRepository(tasks)).list_workflows({"from": "2026-12-07T00:00:00Z", "to": "2026-12-08T00:00:00Z"})
        self.assertEqual([item["runId"] for item in page["items"]], ["last", "first"], "a run that starts at 'to' is outside")
        self.assertEqual(page["aggregates"]["total"], 2)

    def test_a_calendar_date_is_midnight_in_the_zone_of_the_request(self):
        tasks = [run("evening", "2026-12-14T12:00:00Z"), run("late", "2026-12-14T17:00:00Z"), run("next", "2026-12-15T02:00:00Z")]
        page = WorkflowQueryService(FakeRepository(tasks)).list_workflows({"from": "2026-12-14", "to": "2026-12-15", "timeZoneOffset": "+08:00"})
        self.assertEqual(page["meta"]["window"], {"from": "2026-12-13T16:00:00Z", "to": "2026-12-14T16:00:00Z"})
        self.assertEqual([item["runId"] for item in page["items"]], ["evening"], "17:00 UTC on the 14th is already the 15th in the zone")
        utc = WorkflowQueryService(FakeRepository(tasks)).list_workflows({"from": "2026-12-14", "to": "2026-12-15"})
        self.assertEqual([item["runId"] for item in utc["items"]], ["late", "evening"], "a date without a zone is a UTC day")

    def test_without_a_window_every_run_is_listed(self):
        page = WorkflowQueryService(FakeRepository([run("run-1", "2026-12-07T08:20:39Z")])).list_workflows({})
        self.assertEqual(page["meta"]["window"], {"from": None, "to": None})
        self.assertEqual(len(page["items"]), 1)

    def test_invalid_windows_are_rejected_with_the_name_of_the_field(self):
        for query in ({"from": "yesterday"}, {"from": "2026-13-01"}, {"from": "2026-12-08", "to": "2026-12-07"},
                      {"from": "2026-12-14", "timeZoneOffset": "8"}, {"from": "2026-12-14", "timeZoneOffset": "+25:00"}):
            with self.subTest(query=query), self.assertRaises(InvalidQuery):
                parse_time_range(query)


class PageTests(unittest.TestCase):
    TASKS = [run(f"run-{index}", f"2026-12-0{index + 4}T10:00:00Z") for index in range(4)]

    def test_limit_pages_the_list_and_is_capped_at_100(self):
        service = WorkflowQueryService(FakeRepository(self.TASKS))
        first = service.list_workflows({"limit": 2})
        self.assertEqual((len(first["items"]), first["nextCursor"]), (2, "run-2"))
        second = service.list_workflows({"limit": 2, "cursor": first["nextCursor"]})
        self.assertEqual(([item["runId"] for item in second["items"]], second["nextCursor"]), (["run-1", "run-0"], None))
        self.assertEqual(len(service.list_workflows({"limit": 1000})["items"]), 4)
        with self.assertRaises(ValueError):
            service.list_workflows({"limit": "many"})

    def test_aggregates_cover_the_whole_window_whatever_the_page(self):
        page = WorkflowQueryService(FakeRepository(self.TASKS)).list_workflows({"limit": 1})
        self.assertEqual((len(page["items"]), page["aggregates"]["total"]), (1, 4))


class HandlerTests(unittest.TestCase):
    def setUp(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), create_handler(WorkflowQueryService(FakeRepository([]))))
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

    def test_a_request_with_a_window_is_answered(self):
        status, page = self.post(json.dumps({"limit": 50, "from": "2026-12-14", "to": "2026-12-15", "timeZoneOffset": "+08:00"}))
        self.assertEqual((status, page["items"], page["nextCursor"]), (200, [], None))
        self.assertEqual(page["meta"]["window"], {"from": "2026-12-13T16:00:00Z", "to": "2026-12-14T16:00:00Z"})

    def test_invalid_arguments_get_a_400(self):
        for body in ({"limit": "many"}, {"timeZoneOffset": "8"}, {"from": "soon"}):
            with self.subTest(body=body):
                status, error = self.post(json.dumps(body))
                self.assertEqual(status, 400)
                self.assertEqual(error["error"]["code"], "INVALID_ARGUMENT")


if __name__ == "__main__":
    unittest.main()
