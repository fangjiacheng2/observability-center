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

"""Copy run summaries into the workflow store before their traces expire."""

import sys
import threading
import time
import traceback
from datetime import datetime, timedelta, timezone

from .storage import StorageUnavailable, parse_timestamp


class WorkflowSync:
    """Refreshes the workflow store from the run reports and their traces.

    A summary is read from the trace while the trace still exists. A complete summary is read
    again only during a short grace period, because a finished run may still receive late
    spans. An incomplete one is retried for longer, because its trace may not have been
    exported yet.
    """

    GRACE = timedelta(minutes=10)
    RETRY = timedelta(hours=72)

    def __init__(self, repository, storage, interval_seconds):
        self.repository = repository
        self.storage = storage
        self.interval = max(int(interval_seconds), 0)
        self._running = threading.Lock()

    def start(self):
        """Sync at once and then every interval seconds; returns None while the sync is off."""
        if self.storage is None or self.interval == 0:
            return None
        thread = threading.Thread(target=self._loop, name="workflow-sync", daemon=True)
        thread.start()
        return thread

    def _loop(self):
        while True:
            try:
                self.run_once()
            except StorageUnavailable as error:
                print("Workflow store is not reachable, the sync retries in {} seconds: {}".format(self.interval, error),
                      file=sys.stderr)
            except Exception:  # keep the thread alive; the next cycle retries
                traceback.print_exc(file=sys.stderr)
            time.sleep(self.interval)

    def run_once(self, now=None):
        """Store every run that is due.

        Returns the number of rows written, or None when the trace storage is unreachable or
        when an earlier cycle is still running: no run should have to wait for a timeout.
        """
        if self.storage is None or not self._running.acquire(blocking=False):
            return None
        try:
            if not self.repository.trace_available():
                return None
            now = now or datetime.now(timezone.utc)
            states = self.storage.stored_states()
            fresh = []
            for task in self.repository.tasks():
                state = states.get(task["runId"])
                if not self.is_due(task, state, now):
                    continue
                self.repository.enrich_workflow_summary(task)
                if state and state["summaryStatus"] == "ready" and task["summaryStatus"] != "ready":
                    continue
                fresh.append(task)
            if fresh:
                self.storage.upsert_runs(fresh, now)
            return len(fresh)
        finally:
            self._running.release()

    @classmethod
    def is_due(cls, task, state, now):
        """Whether the run is new, still incomplete, or recent enough to receive late spans."""
        if state is None:
            return True
        age = now - parse_timestamp(task["startedAt"])
        if state["summaryStatus"] == "ready":
            return age < cls.GRACE
        return age < cls.RETRY
