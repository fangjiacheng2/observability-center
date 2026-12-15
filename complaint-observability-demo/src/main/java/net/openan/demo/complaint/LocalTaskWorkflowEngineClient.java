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

import dev.openan.workflow.engine.client.WorkflowEngineClient;
import dev.openan.workflow.engine.control.ControlPoint;
import dev.openan.workflow.engine.control.EventCallback;
import dev.openan.workflow.engine.control.NegotiationStrategy;
import dev.openan.workflow.engine.model.MessageContent;
import dev.openan.workflow.engine.model.SendMessageResult;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.function.Consumer;
import net.openan.observability.LogSeverity;
import net.openan.observability.ObservationSpan;
import net.openan.observability.Observability;
import net.openan.observability.SignalKind;
import org.a2aproject.sdk.jsonrpc.common.wrappers.ListTasksResult;
import org.a2aproject.sdk.spec.ListTasksParams;

/** Keeps tasks owned by the running agent inside that agent process. */
final class LocalTaskWorkflowEngineClient implements WorkflowEngineClient {
    private final WorkflowEngineClient delegate;
    private final Observability observe;
    private final String localAgentName;
    private final TraceParentRegistry traceParents;

    LocalTaskWorkflowEngineClient(WorkflowEngineClient delegate, Observability observe, String localAgentName, TraceParentRegistry traceParents) {
        this.delegate = delegate;
        this.observe = observe;
        this.localAgentName = localAgentName;
        this.traceParents = traceParents;
    }

    @Override public CompletableFuture<SendMessageResult> sendTask(String agentName, MessageContent content) {
        return isLocal(agentName) ? completeLocal(content) : delegate.sendTask(agentName, content);
    }
    @Override public CompletableFuture<SendMessageResult> sendTask(String agentName, MessageContent content, NegotiationStrategy strategy) {
        return isLocal(agentName) ? completeLocal(content) : delegate.sendTask(agentName, content, strategy);
    }
    @Override public CompletableFuture<SendMessageResult> sendTask(String agentName, MessageContent content, NegotiationStrategy strategy, EventCallback callback) {
        return isLocal(agentName) ? completeLocal(content) : delegate.sendTask(agentName, content, strategy, callback);
    }
    @Override public long callbackTimeoutSeconds() { return delegate.callbackTimeoutSeconds(); }
    @Override public void setControlPoint(ControlPoint controlPoint) { delegate.setControlPoint(controlPoint); }
    @Override public void setEventCallback(EventCallback callback) { delegate.setEventCallback(callback); }
    @Override public CompletableFuture<SendMessageResult> getTask(String agentName, String taskId) { return delegate.getTask(agentName, taskId); }
    @Override public CompletableFuture<ListTasksResult> listTasks(String agentName, ListTasksParams params) { return delegate.listTasks(agentName, params); }
    @Override public CompletableFuture<SendMessageResult> cancelTask(String agentName, String taskId) { return delegate.cancelTask(agentName, taskId); }
    @Override public CompletableFuture<SendMessageResult> subscribeToTask(String agentName, String taskId, Consumer<Map<String, Object>> callback) { return delegate.subscribeToTask(agentName, taskId, callback); }
    @Override public void close() { delegate.close(); }

    private boolean isLocal(String agentName) { return localAgentName.equals(agentName); }

    private CompletableFuture<SendMessageResult> completeLocal(MessageContent content) {
        Map<String, Object> metadata = content.metadata();
        String step = text(metadata, "demo.step", "unknown-step");
        String skill = text(metadata, "demo.skill", "local-work");
        String runId = text(metadata, "demo.run_id", "unknown");
        long started = System.nanoTime();
        Map<String, Object> attributes = new java.util.LinkedHashMap<>();
        attributes.put("gen_ai.agent.name", localAgentName);
        attributes.put("substep.name", skill);
        attributes.put("substep.status", "running");
        try (ObservationSpan substep = observe.trace("substep." + spanSegment(skill), SignalKind.INTERNAL, attributes)) {
            try (var scope = substep.makeCurrent()) {
                Map<String, Object> logAttributes = new java.util.LinkedHashMap<>(attributes);
                A2AObservationAttributes.addWorkflowAttributes(logAttributes, metadata);
                logAttributes.put("run_id", runId);
                logAttributes.put("agent", localAgentName);
                logAttributes.put("step", step);
                logAttributes.put("skill", skill);
                logAttributes.put("status", "started");
                logAttributes.put("simulation", "true");
                observe.logRecord("demo.task", LogSeverity.INFO, "Simulated local substep started: " + skill,
                        logAttributes, null, null, null);
            }
            simulatedDelay(runId, skill);
            if (localAgentName.equals("Transport Complaint Agent")
                    && (skill.equals("Restoration Plan Notification") || skill.equals("Restoration Notification"))) {
                try (var scope = substep.makeCurrent()) {
                    // Substep SDK attributes omit usage; retain this local model call on its actual OTel span.
                    if (metadata.get("demo.prompt_usage") instanceof Map<?, ?> usage) {
                        var span = io.opentelemetry.api.trace.Span.current();
                        Object input = usage.get("usage.input_tokens");
                        Object output = usage.get("usage.output_tokens");
                        if (input instanceof Number n) span.setAttribute("gen_ai.usage.input_tokens", n.longValue());
                        if (output instanceof Number n) span.setAttribute("gen_ai.usage.output_tokens", n.longValue());
                        span.setAttribute("gen_ai.provider.name", "demo.mock");
                        span.setAttribute("gen_ai.agent.a2at.extension.name", "notification-t");
                        span.setAttribute("gen_ai.agent.a2at.notification.topic", Case2BusinessScenario.notificationTopic(skill));
                    }
                    String stage = skill.equals("Restoration Plan Notification") ? "restoration-plan" : "restoration-result";
                    String value = Case2BusinessScenario.responseFor(localAgentName, step, skill);
                    RestorationStreams.emit(runId, stage, value);
                } catch (RuntimeException error) {
                    substep.error(error);
                    return CompletableFuture.completedFuture(SendMessageResult.builder().taskState("TASK_STATE_FAILED")
                            .failureCode("stream.delivery_failed").failureMessage("Restoration stream unavailable").build());
                }
            } else if (localAgentName.equals("Transport Complaint Agent") && isNotification(skill)
                    && !"Root Cause Summarization".equals(skill)) {
                String taskId = text(metadata, "demo.task_id", "unknown");
                if (traceParents != null) traceParents.register(taskId, substep);
                SendMessageResult notification;
                try (var scope = substep.makeCurrent()) {
                    notification = delegate.sendTask("WAIMO Complaint Agent", content).join();
                } catch (RuntimeException error) {
                    notification = SendMessageResult.builder().taskState("TASK_STATE_FAILED")
                            .failureCode("notification.transport").failureMessage(error.toString()).build();
                }
                if (notification == null || notification.getFailureCode() != null
                        || !"TASK_STATE_COMPLETED".equals(notification.getTaskState())) {
                    observe.metric("substep.count", 1, Map.of("gen_ai.agent.name", localAgentName, "substep.status", "failed"));
                    observe.metric("substep.duration", (System.nanoTime() - started) / 1_000_000_000.0,
                            Map.of("gen_ai.agent.name", localAgentName, "substep.status", "failed"));
                    substep.attributes(Map.of("substep.status", "failed"));
                    observe.log("substep", LogSeverity.ERROR, "Notification delivery failed: " + skill,
                            Map.of("gen_ai.agent.name", localAgentName, "substep.name", skill, "substep.status", "failed", "workflow.step.name", step), substep);
                    substep.error();
                    return CompletableFuture.completedFuture(notification == null
                            ? SendMessageResult.builder().taskState("TASK_STATE_FAILED").failureCode("notification.empty").failureMessage("WAIMO returned no notification result").build()
                            : notification);
                }
            }
            Map<String, Object> completionAttributes = new java.util.LinkedHashMap<>();
            completionAttributes.put("gen_ai.agent.name", localAgentName);
            completionAttributes.put("substep.name", skill);
            completionAttributes.put("substep.status", "completed");
            completionAttributes.put("substep.automated", true);
            completionAttributes.put("workflow.step.name", step);
            observe.log("substep", LogSeverity.INFO, "Local agent substep completed: " + skill,
                    completionAttributes, substep);
            Map<String, Object> metricAttributes = Map.of("gen_ai.agent.name", localAgentName, "substep.status", "success");
            observe.metric("substep.duration", (System.nanoTime() - started) / 1_000_000_000.0, metricAttributes);
            observe.metric("substep.count", 1, metricAttributes);
            substep.attributes(Map.of("substep.status", "completed", "substep.automated", true));
            substep.ok();
            String result = Case2BusinessScenario.responseFor(localAgentName, step, skill);
            return CompletableFuture.completedFuture(SendMessageResult.builder().taskState("TASK_STATE_COMPLETED")
                    .text(result == null ? "Local substep completed: " + skill : result).build());
        }
    }
    private static boolean isNotification(String skill) {
        return skill.contains("Notification") || skill.equals("Restoration Result Reply");
    }
    private static void simulatedDelay(String runId, String skill) {
        // Repeatable per run and skill; this represents mock processing, not measured network latency.
        long millis = 10L + Math.floorMod(java.util.Objects.hash(runId, skill), 41);
        try {
            Thread.sleep(millis);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Simulated local work interrupted", error);
        }
    }
    private static String text(Map<String, Object> metadata, String key, String fallback) {
        Object value = metadata == null ? null : metadata.get(key);
        return value == null || String.valueOf(value).isBlank() ? fallback : String.valueOf(value);
    }
    private static String spanSegment(String value) {
        return value.toLowerCase(java.util.Locale.ROOT).replaceAll("[^a-z0-9]+", "-").replaceAll("(^-+|-+$)", "");
    }
}
