/*
 * Copyright (c) 2026 Huawei Technologies Co., Ltd.
 * All Rights Reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 *
 *    Licensed under the Apache License, Version 2.0 (the License); you may
 *    not use this file except in compliance with the License. You may obtain
 *    a copy of the License at
 *
 *         http://www.apache.org/licenses/LICENSE-2.0
 *
 *    Unless required by applicable law or agreed to in writing, software
 *    distributed under the License is distributed on an AS IS BASIS, WITHOUT
 *    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
 *    License for the specific language governing permissions and limitations
 *    under the License.
 */
package net.openan.demo.complaint;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import net.openan.observability.Observability;
import net.openan.observability.SignalKind;
import net.openan.observability.TraceContextPropagation;
import org.a2aproject.sdk.jsonrpc.common.json.JsonUtil;
import org.a2aproject.sdk.spec.TaskState;
import org.a2aproject.sdk.spec.TaskStatus;
import org.a2aproject.sdk.spec.TaskStatusUpdateEvent;

/** Sends a task status update to an endpoint configured before the workflow starts. */
final class DiagnosisWebhookSender {
    private final URI endpoint;
    private final Observability observe;
    private final String agentName;
    private final String agentVersion;
    private final String originatingOperation;
    private final String extensionName;

    DiagnosisWebhookSender(URI endpoint, Observability observe, String agentName, String agentVersion,
                            String originatingOperation) {
        this(endpoint, observe, agentName, agentVersion, originatingOperation, null);
    }

    DiagnosisWebhookSender(URI endpoint, Observability observe, String agentName, String agentVersion,
                            String originatingOperation, String extensionName) {
        if (endpoint == null || !("http".equals(endpoint.getScheme()) || "https".equals(endpoint.getScheme()))
                || endpoint.getHost() == null) throw new IllegalArgumentException("HTTP webhook URL required");
        this.endpoint = endpoint;
        this.observe = observe;
        this.agentName = agentName;
        this.agentVersion = agentVersion;
        this.originatingOperation = originatingOperation;
        this.extensionName = extensionName;
    }

    void send(DiagnosisCallbacks.Result result) throws IOException {
        TaskState state = result.success() ? TaskState.TASK_STATE_COMPLETED : TaskState.TASK_STATE_FAILED;
        Map<String, Object> metadata = new LinkedHashMap<>();
        metadata.put("demo.diagnosis_summary", result.summary());
        metadata.put("demo.run_id", result.runId());
        metadata.put("demo.psop_task_id", result.taskId());
        metadata.put("demo.task_id", result.taskId());
        metadata.put("https://projects.tmforum.org/a2aproject/telecommunication/extensions/Task-T/v1",
                "1. 诊断结果：" + (result.success() ? "成功" : "失败") + "\n2. 诊断结果详情：" + result.summary());
        Case2BusinessScenario.diagnosisWebhookAttributes()
                .forEach((key, value) -> metadata.put("demo." + key, value));
        var update = new TaskStatusUpdateEvent(result.a2aTaskId(), new TaskStatus(state), result.a2aContextId(),
                metadata);
        byte[] payload;
        try {
            payload = JsonUtil.toJsonStreamingEvent(update).getBytes(StandardCharsets.UTF_8);
        } catch (org.a2aproject.sdk.jsonrpc.common.json.JsonProcessingException error) {
            throw new IOException("Cannot encode diagnosis status update", error);
        }
        Map<String, Object> attributes = new LinkedHashMap<>();
        if (extensionName != null && !extensionName.isBlank()) attributes.put("extension.name", extensionName);
        if (originatingOperation != null && !originatingOperation.isBlank())
            attributes.put("operation.name", originatingOperation);
        attributes.put("gen_ai.agent.name", agentName);
        if (agentVersion != null && !agentVersion.isBlank()) attributes.put("gen_ai.agent.version", agentVersion);
        attributes.put("task_id", result.a2aTaskId());
        attributes.put("context_id", result.a2aContextId());
        attributes.put("push_notification.event_kind", "statusUpdate");
        attributes.put("transport", "HTTP+JSON");
        attributes.put("request", new String(payload, StandardCharsets.UTF_8));
        try (var span = observe.trace("SendPushNotification", SignalKind.CLIENT, attributes);
             var scope = span.makeCurrent()) {
            try {
                HttpURLConnection connection = (HttpURLConnection) endpoint.toURL().openConnection(Proxy.NO_PROXY);
                try {
                    connection.setRequestMethod("POST");
                    connection.setConnectTimeout(3000);
                    connection.setReadTimeout(3000);
                    connection.setInstanceFollowRedirects(false);
                    connection.setDoOutput(true);
                    connection.setRequestProperty("Content-Type", "application/json");
                    TraceContextPropagation.inject(connection, HttpURLConnection::setRequestProperty);
                    connection.setFixedLengthStreamingMode(payload.length);
                    try (var output = connection.getOutputStream()) { output.write(payload); }
                    int status = connection.getResponseCode();
                    span.attributes(Map.of("response", "{\"http_status\":" + status + "}"));
                    if (status < 200 || status >= 300) throw new IOException("Webhook returned HTTP " + status);
                    span.ok();
                } finally {
                    connection.disconnect();
                }
            } catch (IOException error) {
                span.error(error);
                throw error;
            }
        }
    }
}
