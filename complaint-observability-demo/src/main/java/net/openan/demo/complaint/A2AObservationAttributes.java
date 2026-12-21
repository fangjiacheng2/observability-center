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

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.openan.workflow.engine.model.SendMessageResult;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.a2aproject.sdk.spec.AgentCard;
import org.a2aproject.sdk.spec.AgentInterface;
import org.a2aproject.sdk.spec.Artifact;
import org.a2aproject.sdk.spec.EventKind;
import org.a2aproject.sdk.spec.Message;
import org.a2aproject.sdk.spec.MessageSendParams;
import org.a2aproject.sdk.spec.Task;
import org.a2aproject.sdk.spec.TaskArtifactUpdateEvent;
import org.a2aproject.sdk.spec.TaskState;
import org.a2aproject.sdk.spec.TaskStatus;
import org.a2aproject.sdk.spec.TaskStatusUpdateEvent;
import org.a2aproject.sdk.jsonrpc.common.json.JsonUtil;

/** Builds configured A2A and A2A-T span attributes from protocol objects. */
final class A2AObservationAttributes {
    private static final ObjectMapper JSON = new ObjectMapper();
    private A2AObservationAttributes() {
    }

    static Map<String, Object> outbound(AgentCard agentCard, MessageSendParams params) {
        Map<String, Object> attributes = fromMessage(agentCard.name(), params.message());
        addText(attributes, "gen_ai.agent.version", agentCard.version());
        if (agentCard.supportedInterfaces() != null && !agentCard.supportedInterfaces().isEmpty()) {
            AgentInterface endpoint = agentCard.supportedInterfaces().get(0);
            addText(attributes, "transport", endpoint.protocolBinding());
            addText(attributes, "protocol.version", endpoint.protocolVersion());
        }
        return attributes;
    }

    static Map<String, Object> inbound(String agentName, String agentVersion, Message message) {
        Map<String, Object> attributes = fromMessage(agentName, message);
        addText(attributes, "transport", "HTTP+JSON");
        addText(attributes, "protocol.version", AgentInterface.CURRENT_PROTOCOL_VERSION);
        addText(attributes, "gen_ai.agent.version", agentVersion);
        return attributes;
    }

    static Map<String, Object> streamingEvent(AgentCard agentCard, MessageSendParams params, EventKind event) {
        Map<String, Object> attributes = new LinkedHashMap<>(outbound(agentCard, params));
        attributes.remove("usage.input_tokens");
        attributes.put("usage.output_tokens", messageTokens(response(event)));
        attributes.put("operation.name", "SendStreamingMessage");
        attributes.put("streaming-event", event.getClass().getSimpleName());
        attributes.put("response", response(event));
        attributes.remove("parts.number");

        if (event instanceof TaskArtifactUpdateEvent artifactUpdate) {
            replaceText(attributes, "task_id", artifactUpdate.taskId());
            replaceText(attributes, "context_id", artifactUpdate.contextId());
            Artifact artifact = artifactUpdate.artifact();
            if (artifact != null) {
                addText(attributes, "artifact.name", artifact.name());
                if (artifact.parts() != null) attributes.put("parts.number", (long) artifact.parts().size());
            }
            addBoolean(attributes, "artifact.append", artifactUpdate.append());
            addBoolean(attributes, "artifact.last_chunk", artifactUpdate.lastChunk());
        } else if (event instanceof TaskStatusUpdateEvent statusUpdate) {
            replaceText(attributes, "task_id", statusUpdate.taskId());
            replaceText(attributes, "context_id", statusUpdate.contextId());
            if (statusUpdate.status() != null) addTaskState(attributes, statusUpdate.status());
        } else if (event instanceof Task task) {
            replaceText(attributes, "task_id", task.id());
            replaceText(attributes, "context_id", task.contextId());
            if (task.status() != null) addTaskState(attributes, task.status());
        } else if (event instanceof Message message) {
            replaceText(attributes, "task_id", message.taskId());
            replaceText(attributes, "context_id", message.contextId());
            replaceText(attributes, "message_id", message.messageId());
            attributes.remove("role");
            if (message.role() != null) addText(attributes, "role", message.role().toString());
            if (message.parts() != null) attributes.put("parts.number", (long) message.parts().size());
        }
        return streamChildAttributes(attributes, true);
    }

    private static Map<String, Object> fromMessage(String agentName, Message message) {
        Map<String, Object> attributes = new LinkedHashMap<>();
        attributes.put("operation.name", "SendMessage");
        addText(attributes, "gen_ai.agent.name", agentName);
        if (message == null) return attributes;
        addText(attributes, "task_id", message.taskId());
        addText(attributes, "context_id", message.contextId());
        addText(attributes, "message_id", message.messageId());
        if (message.role() != null) addText(attributes, "role", message.role().toString());
        List<String> extensions = message.extensions();
        if (extensions != null && !extensions.isEmpty()) addText(attributes, "extensions", String.join(",", extensions));
        if (message.parts() != null) attributes.put("parts.number", (long) message.parts().size());
        String request = requestMessage(message);
        attributes.put("request", request);
        attributes.put("usage.input_tokens", messageTokens(request));
        return attributes;
    }

    /** A2A message as sent, excluding demo-only bookkeeping metadata. */
    static String requestMessage(Message message) {
        try {
            var messageJson = JSON.readTree(JsonUtil.toJson(message));
            if (messageJson.path("metadata") instanceof ObjectNode metadata) {
                java.util.List<String> internal = new java.util.ArrayList<>();
                metadata.fieldNames().forEachRemaining(key -> { if (key.startsWith("demo.")) internal.add(key); });
                metadata.remove(internal);
            }
            var envelope = JSON.createObjectNode();
            envelope.set("message", messageJson);
            return JSON.writeValueAsString(envelope);
        } catch (java.io.IOException | org.a2aproject.sdk.jsonrpc.common.json.JsonProcessingException error) {
            throw new IllegalStateException("Cannot serialize A2A request", error);
        }
    }

    static long messageTokens(String message) {
        return StaticLlmClient.estimateTokens(message);
    }

    static String response(EventKind response) {
        try {
            if (response instanceof org.a2aproject.sdk.spec.StreamingEventKind event) {
                return JsonUtil.toJsonStreamingEvent(event);
            }
            return JsonUtil.toJson(response);
        } catch (org.a2aproject.sdk.jsonrpc.common.json.JsonProcessingException error) {
            throw new IllegalStateException("Cannot serialize A2A response", error);
        }
    }

    static String artifactUpdateResponse(String artifactName, boolean append, boolean lastChunk, int partsCount) {
        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("kind", "task_artifact_update");
        addText(summary, "artifact_name", artifactName);
        summary.put("append", append);
        summary.put("last_chunk", lastChunk);
        summary.put("parts_count", partsCount);
        return json(summary);
    }

    static String response(SendMessageResult result) {
        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("kind", "task");
        String state = result.getTaskState();
        if (state != null && state.matches("TASK_STATE_[A-Z_]+")) summary.put("task_state", state);
        summary.put("outcome", result.getFailureCode() == null ? "success" : "failure");
        return json(summary);
    }

    static String responseTransportError() {
        return json(Map.of("outcome", "transport_error"));
    }

    static String responseTaskState(String taskState, boolean success) {
        Map<String, Object> summary = new LinkedHashMap<>();
        summary.put("kind", "task");
        summary.put("task_state", taskState);
        summary.put("outcome", success ? "success" : "failure");
        return json(summary);
    }

    private static String json(Map<String, Object> value) {
        try {
            return JSON.writeValueAsString(value);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Cannot serialize A2A summary", error);
        }
    }

    static void addTaskT(Map<String, Object> attributes, Map<String, Object> metadata) {
        attributes.put("extension.name", "task-t");
        addText(attributes, "task.type", ComplaintTaskSemantics.taskType(metadata));
        addText(attributes, "task.object", ComplaintTaskSemantics.taskObject(metadata));
    }

    static void addNegotiation(Map<String, Object> attributes, Map<String, Object> metadata) {
        attributes.put("extension.name", "negotiation-t");
        for (String key : List.of("negotiation.id", "negotiation.performative", "negotiation.result")) {
            addText(attributes, key, string(metadata, "demo." + key));
        }
        Object round = metadata.get("demo.negotiation.round");
        if (round instanceof Number) attributes.put("negotiation.round", ((Number) round).longValue());
        Object totalRounds = metadata.get("demo.negotiation.total_rounds");
        if (totalRounds instanceof Number) attributes.put("negotiation.total_rounds", ((Number) totalRounds).longValue());
    }

    static void addWorkflowAttributes(Map<String, Object> attributes, Map<String, Object> metadata) {
        if (metadata == null) return;
        addText(attributes, "workflow.task_id", string(metadata, "demo.task_id"));
        addText(attributes, "run_id", string(metadata, "demo.run_id"));
        metadata.forEach((key, value) -> {
            if (value != null && (key.startsWith("demo.business.") || key.startsWith("demo.story."))) {
                attributes.put(key.substring("demo.".length()), value);
            }
        });
    }

    /** Streaming child spans use A2A event attributes, not extension or business attributes. */
    static Map<String, Object> streamChildAttributes(Map<String, Object> attributes, boolean event) {
        var allowed = new java.util.HashSet<>(List.of("operation.name", "task_id", "context_id", "message_id",
                "role", "extensions", "parts.number", "config_id", "request", "response", "error.type",
                "gen_ai.provider.name", "gen_ai.operation.name", "gen_ai.agent.name", "gen_ai.agent.id",
                "gen_ai.agent.version", "transport", "protocol.version", "gen_ai.response.model",
                "usage.input_tokens", "usage.output_tokens"));
        if (event) allowed.addAll(List.of("streaming-event", "task.status.state", "artifact.name",
                "artifact.append", "artifact.last_chunk"));
        Map<String, Object> result = new LinkedHashMap<>(attributes);
        result.keySet().retainAll(allowed);
        return result;
    }

    private static String string(Map<String, Object> metadata, String key) {
        return metadata == null || metadata.get(key) == null ? null : String.valueOf(metadata.get(key));
    }

    private static void addText(Map<String, Object> attributes, String key, String value) {
        if (value != null && !value.isBlank()) attributes.put(key, value);
    }

    private static void replaceText(Map<String, Object> attributes, String key, String value) {
        attributes.remove(key);
        addText(attributes, key, value);
    }

    private static void addBoolean(Map<String, Object> attributes, String key, Boolean value) {
        if (value != null) attributes.put(key, value);
    }

    private static void addTaskState(Map<String, Object> attributes, TaskStatus status) {
        if (status.state() != null) attributes.put("task.status.state", taskState(status.state()));
    }

    private static String taskState(TaskState state) {
        String value = state.name();
        if (value.startsWith("TASK_STATE_")) value = value.substring("TASK_STATE_".length());
        return value.toLowerCase(Locale.ROOT);
    }
}
