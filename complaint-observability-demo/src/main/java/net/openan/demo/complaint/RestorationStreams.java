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

import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import net.openan.observability.ObservationSpan;
import net.openan.observability.Observability;
import net.openan.observability.SignalKind;
import org.a2aproject.sdk.server.tasks.AgentEmitter;
import org.a2aproject.sdk.spec.TextPart;

/** Associates the active restoration stream with the original workflow run. */
final class RestorationStreams {
    private record Stream(AgentEmitter emitter, Observability observe, ObservationSpan parent,
                          Map<String, Object> attributes, boolean adapterManaged) { }
    private static final ConcurrentHashMap<String, Stream> ACTIVE = new ConcurrentHashMap<>();
    private RestorationStreams() { }

    static void register(String runId, AgentEmitter emitter, Observability observe) {
        if (ACTIVE.putIfAbsent(runId, new Stream(emitter, observe, null, Map.of(), false)) != null)
            throw new IllegalStateException("Restoration stream already active");
    }

    static void setParent(String runId, ObservationSpan span, Map<String, Object> parentAttributes, boolean adapterManaged) {
        ACTIVE.computeIfPresent(runId, (key, old) -> new Stream(old.emitter(), old.observe(), span,
                new java.util.LinkedHashMap<>(parentAttributes), adapterManaged));
    }

    static void emit(String runId, String stage, String text) {
        Stream stream = ACTIVE.get(runId);
        if (stream == null || stream.parent() == null) throw new IllegalStateException("Restoration stream unavailable");
        boolean append = false;
        boolean lastChunk = true;
        Map<String, Object> attributes = new java.util.LinkedHashMap<>(stream.attributes());
        attributes.put("operation.name", "SendStreamingMessage");
        attributes.put("task_id", stream.emitter().getTaskId());
        attributes.put("context_id", stream.emitter().getContextId());
        attributes.put("streaming-event", "TaskArtifactUpdateEvent");
        attributes.put("artifact.name", stage);
        attributes.put("artifact.append", append);
        attributes.put("artifact.last_chunk", lastChunk);
        attributes.put("parts.number", 1L);
        attributes.put("transport", "HTTP+JSON");
        attributes.put("protocol.version", org.a2aproject.sdk.spec.AgentInterface.CURRENT_PROTOCOL_VERSION);
        String skill = "restoration-plan".equals(stage)
                ? "Restoration Plan Notification" : "Restoration Notification";
        Case2BusinessScenario.streamAttributes(skill).forEach(attributes::put);
        attributes.put("response", A2AObservationAttributes.artifactUpdateResponse(stage, append, lastChunk, 1));
        try (ObservationSpan event = stream.adapterManaged() ? null : stream.observe().trace("SendStreamingMessage-event", SignalKind.SERVER,
                A2AObservationAttributes.streamChildAttributes(attributes, true), stream.parent())) {
            Map<String, Object> metadata = new java.util.LinkedHashMap<>();
            metadata.put("demo.stage", stage);
            metadata.put("demo.run_id", runId);
            var source = io.opentelemetry.api.trace.Span.current().getSpanContext();
            if (source.isValid()) {
                metadata.put("demo.source.trace_id", source.getTraceId());
                metadata.put("demo.source.span_id", source.getSpanId());
            }
            Case2BusinessScenario.streamAttributes(skill)
                    .forEach((key, value) -> metadata.put("demo." + key, value));
            stream.emitter().addArtifact(List.of(new TextPart(text)), stage, stage,
                    metadata, append, lastChunk);
            if (event != null) {
                try (var scope = event.makeCurrent()) { linkSource(metadata); }
            }
            Map<String, Object> logAttributes = new java.util.LinkedHashMap<>(
                    Case2BusinessScenario.streamAttributes(skill));
            logAttributes.put("run_id", runId);
            logAttributes.put("workflow.task_id", attributes.getOrDefault("workflow.task_id", "unknown"));
            logAttributes.put("agent", "Transport Complaint Agent");
            logAttributes.put("skill", skill);
            logAttributes.put("status", "sent");
            try (var scope = (event == null ? stream.parent() : event).makeCurrent()) {
                stream.observe().logRecord("demo.task", net.openan.observability.LogSeverity.INFO,
                        text, logAttributes, null, null, null);
            }
            if (event != null) event.ok();
            stream.observe().metric("notification.count", 1, Map.of(
                    "notification.topic", Case2BusinessScenario.notificationTopic(skill),
                    "notification.result", "sent"));
        }
    }

    static void linkSource(Map<String, Object> metadata) {
        if (metadata == null) return;
        Object traceId = metadata.get("demo.source.trace_id");
        Object spanId = metadata.get("demo.source.span_id");
        if (!(traceId instanceof String trace) || !(spanId instanceof String id)) return;
        var current = io.opentelemetry.api.trace.Span.current();
        if (!trace.equals(current.getSpanContext().getTraceId())) return;
        var source = io.opentelemetry.api.trace.SpanContext.createFromRemoteParent(trace, id,
                io.opentelemetry.api.trace.TraceFlags.getSampled(), io.opentelemetry.api.trace.TraceState.getDefault());
        if (source.isValid()) current.addLink(source);
    }

    static void linkSource(Object response) {
        if (response instanceof org.a2aproject.sdk.spec.TaskArtifactUpdateEvent event && event.artifact() != null)
            linkSource(event.artifact().metadata());
    }

    static void finish(String runId, boolean success) {
        Stream stream = ACTIVE.remove(runId);
        if (stream == null || stream.parent() == null) return;
        if (stream.adapterManaged()) return;
        String taskState = success ? "completed" : "failed";
        Map<String, Object> statusEvent = new java.util.LinkedHashMap<>(stream.attributes());
        statusEvent.put("operation.name", "SendStreamingMessage");
        statusEvent.put("task_id", stream.emitter().getTaskId());
        statusEvent.put("context_id", stream.emitter().getContextId());
        statusEvent.put("streaming-event", "TaskStatusUpdateEvent");
        statusEvent.put("task.status.state", taskState);
        statusEvent.put("transport", "HTTP+JSON");
        statusEvent.put("protocol.version", org.a2aproject.sdk.spec.AgentInterface.CURRENT_PROTOCOL_VERSION);
        statusEvent.put("response", A2AObservationAttributes.responseTaskState(taskState, success));
        try (ObservationSpan event = stream.observe().trace("SendStreamingMessage-event", SignalKind.SERVER,
                A2AObservationAttributes.streamChildAttributes(statusEvent, true), stream.parent())) {
            if (success) event.ok(); else event.error();
        }
        Map<String, Object> endAttributes = new java.util.LinkedHashMap<>(stream.attributes());
        endAttributes.put("task.status.state", taskState);
        endAttributes.put("response", A2AObservationAttributes.responseTaskState(taskState, success));
        try (ObservationSpan end = stream.observe().trace("SendStreamingMessage-end", SignalKind.SERVER,
                A2AObservationAttributes.streamChildAttributes(endAttributes, false), stream.parent())) {
            if (success) end.ok(); else end.error();
        }
    }
}
