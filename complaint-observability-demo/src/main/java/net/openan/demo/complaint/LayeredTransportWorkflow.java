/*
 * Copyright (c) 2026 Huawei Technologies Co., Ltd.
 * All Rights Reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 *
 *    Licensed under the Apache License, Version 2.0 (the "License"); you may
 *    not use this file except in compliance with the License. You may obtain
 *    a copy of the License at
 *
 *         http://www.apache.org/licenses/LICENSE-2.0
 *
 *    Unless required by applicable law or agreed to in writing, software
 *    distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
 *    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
 *    License for the specific language governing permissions and limitations
 *    under the License.
 */

package net.openan.demo.complaint;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.openan.workflow.engine.client.WorkflowEngineClient;
import dev.openan.workflow.engine.model.ExecutionResult;
import dev.openan.workflow.engine.model.MessageContent;
import dev.openan.workflow.engine.model.SendMessageResult;
import dev.openan.workflow.engine.model.Workflow;
import dev.openan.workflow.engine.runner.ExecutePsop;
import java.io.IOException;
import java.io.InputStream;
import java.util.Map;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Set;
import net.openan.observability.Observability;

/** Executes the Transport-view PSOP after WAIMO dispatches a diagnosis task. */
final class LayeredTransportWorkflow {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String RESOURCE = "/scenario/psop_Complaint_Handling_Transport.json";

    private final String caseName;
    private final Observability observe;
    private final TaskTCodec taskT;
    private final WorkflowEngineClient client;
    private final String selectedOmcAgent;

    enum Phase { DIAGNOSIS, RESTORATION }
    private static final Set<String> DIAGNOSIS_STEPS = Set.of("数据关联", "检索网络智能体", "双侧根因定位", "根因总结");

    LayeredTransportWorkflow(
            String caseName, Observability observe, TaskTCodec taskT, WorkflowEngineClient client, String selectedOmcAgent) {
        this.caseName = caseName;
        this.observe = observe;
        this.taskT = taskT;
        this.client = client;
        if (selectedOmcAgent == null || selectedOmcAgent.isBlank()) {
            throw new IllegalArgumentException("selected OMC agent name is required");
        }
        this.selectedOmcAgent = selectedOmcAgent;
    }

    SendMessageResult execute(MessageContent request) {
        return execute(request, null);
    }

    SendMessageResult execute(MessageContent request, Phase phase) {
        String runId = String.valueOf(request.metadata().getOrDefault("demo.run_id", "unknown"));
        try {
            Workflow workflow = loadPhase(phase, selectedOmcAgent);
            ExecutionResult result = ExecutePsop.builder()
                    .psop(workflow)
                    .engineClient(client)
                    .controlPoint(new ComplaintControlPoint(taskT, runId, caseName))
                    .runtimeIntent("跨地市企业专线SLA劣化投诉处理")
                    .lang("zh")
                    .observability(observe)
                    .execute()
                    .join();
            if (result.isSuccess()) {
                return SendMessageResult.builder()
                        .taskState("TASK_STATE_COMPLETED")
                        .text(phase == Phase.DIAGNOSIS
                                ? Case2BusinessScenario.rootCauseSummary()
                                : "Transport PSOP completed")
                        .build();
            }
            return SendMessageResult.builder()
                    .taskState("TASK_STATE_FAILED")
                    .failureCode("transport.workflow_failed")
                    .failureMessage(String.valueOf(result.getError()))
                    .build();
        } catch (IOException | RuntimeException error) {
            return SendMessageResult.builder()
                    .taskState("TASK_STATE_FAILED")
                    .failureCode("transport.workflow_error")
                    .failureMessage(error.getMessage())
                    .build();
        }
    }

    /** Selects phase steps from the original PSOP while preserving their internal routes. */
    static Workflow loadPhase(Phase phase, String selectedOmcAgent) throws IOException {
        if (selectedOmcAgent == null || selectedOmcAgent.isBlank()) {
            throw new IllegalArgumentException("selected OMC agent name is required");
        }
        try (InputStream input = LayeredTransportWorkflow.class.getResourceAsStream(RESOURCE)) {
            if (input == null) throw new IOException("Missing PSOP resource " + RESOURCE);
            Map<String, Object> data = JSON.readValue(input, new TypeReference<>() { });
            @SuppressWarnings("unchecked")
            List<Map<String, Object>> original = (List<Map<String, Object>>) data.get("steps");
            List<Map<String, Object>> selected = new ArrayList<>();
            for (Map<String, Object> raw : original) {
                boolean diagnosis = DIAGNOSIS_STEPS.contains(String.valueOf(raw.get("name")));
                if (phase != null && diagnosis != (phase == Phase.DIAGNOSIS)) continue;
                Map<String, Object> step = new LinkedHashMap<>(raw);
                @SuppressWarnings("unchecked")
                List<Map<String, Object>> subtasks = (List<Map<String, Object>>) step.get("subtasks");
                if (subtasks != null) {
                    for (Map<String, Object> subtask : subtasks) {
                        if ("Selected OMC Agent".equals(subtask.get("agent"))) {
                            subtask.put("agent", selectedOmcAgent);
                        }
                    }
                }
                if (phase == Phase.DIAGNOSIS && "根因总结".equals(step.get("name"))) {
                    step.put("next", List.of(Map.of("step", "end", "condition", "")));
                }
                selected.add(step);
            }
            if (selected.isEmpty()) throw new IOException("Transport PSOP phase has no steps: " + phase);
            data.put("steps", selected);
            return Workflow.fromMap(data);
        }
    }
}
