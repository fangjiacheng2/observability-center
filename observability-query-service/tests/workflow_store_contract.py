# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0

"""The round trip every profile of the workflow store has to pass against its real server."""

from datetime import datetime, timezone

from observability_query_service.service import WorkflowQueryService
from observability_query_service.storage import WorkflowStorage
from test_workflow_store import FakeRepository, run

NOW = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)


class StoreContract:
    """The tests of a profile; the test class provides ``self.storage`` and clears the table around each one."""

    def setUp(self):
        self.storage.ensure_schema()
        self.clear()
        self.addCleanup(self.clear)
        self.tasks = [
            run("run-1", "2026-12-07T08:20:39.061741Z", automated=True, stepCount=6, totalStepCount=17,
                tokens={"client": {"input": 10, "output": None}, "server": {"input": None, "output": None},
                        "scope": "observed_trace_spans", "partial": True}, summaryStatus="ready"),
            run("run-2", "2026-12-07T07:00:00Z", status="error", name="50%_done"),
            run("run-3", "2026-12-06T23:00:00Z", workflowId="wf-b", workflowType="type-b", durationMs=500),
        ]

    def clear(self):
        with self.storage.connection() as cursor:
            cursor.execute("DELETE FROM observability_workflow_run")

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
        self.assertEqual([task["runId"] for task in self.storage.list_runs({"from": "2026-12-07", "to": "2026-12-08", "timeZoneOffset": "+08:00"})],
                         ["run-1", "run-2", "run-3"])
        self.assertEqual([task["runId"] for task in self.storage.list_runs({"keyword": "%_"})], ["run-2"])
        self.assertEqual([task["runId"] for task in self.storage.list_runs({"keyword": "TYPE-B"})], ["run-3"])
        self.assertEqual([task["runId"] for task in self.storage.list_runs({"sort": "durationMs", "order": "asc"})], ["run-3", "run-1", "run-2"])
        self.assertEqual(self.storage.get_run("trace-run-1")["runId"], "run-1")
        self.assertEqual(self.storage.get_run("run-3")["runId"], "run-3")
        self.assertEqual(self.storage.get_run("wf-b")["runId"], "run-3")
        self.assertIsNone(self.storage.get_run("nope"))

    def test_profile_fields_reach_the_same_database(self):
        storage = WorkflowStorage(**self.profile_fields())
        self.assertEqual(storage.health(), "ready")
        storage.upsert_runs(self.tasks[:1], NOW)
        self.assertEqual(storage.get_run("run-1")["runId"], "run-1")
        if self.password:
            self.assertNotIn(self.password, storage.describe())

    def test_service_reads_pages_from_the_store(self):
        self.storage.upsert_runs(self.tasks, NOW)
        service = WorkflowQueryService(FakeRepository([]), self.storage)
        first = service.list_workflows({"from": "2026-12-06T00:00:00Z", "to": "2026-12-08T00:00:00Z", "limit": 2})
        self.assertEqual([item["runId"] for item in first["items"]], ["run-1", "run-2"])
        self.assertEqual(first["nextCursor"], "run-2")
        self.assertEqual(first["aggregates"], {"total": 3, "success": 2, "error": 1, "automatedCount": 1,
                                               "automationUnknownCount": 2, "automationRate": 1 / 3, "successRate": 2 / 3,
                                               "avgDurationMs": 833})
        self.assertEqual(first["meta"]["source"], self.storage.profile)
        self.assertEqual(first["meta"]["window"], {"from": "2026-12-06T00:00:00Z", "to": "2026-12-08T00:00:00Z"})
        second = service.list_workflows({"from": "2026-12-06T00:00:00Z", "to": "2026-12-08T00:00:00Z", "limit": 2,
                                         "cursor": first["nextCursor"]})
        self.assertEqual([item["runId"] for item in second["items"]], ["run-3"])
        self.assertIsNone(second["nextCursor"])
