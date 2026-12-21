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

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import dev.openan.workflow.engine.client.A2AJavaClientRuntime;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.context.Scope;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import net.openan.observability.Observability;
import net.openan.observability.ObservationSpan;
import net.openan.observability.TraceContextPropagation;
import org.a2aproject.sdk.client.ClientEvent;
import org.a2aproject.sdk.client.MessageEvent;
import org.a2aproject.sdk.client.TaskEvent;
import org.a2aproject.sdk.client.TaskUpdateEvent;
import org.a2aproject.sdk.client.http.A2AHttpClient;
import org.a2aproject.sdk.client.http.A2AHttpHeaders;
import org.a2aproject.sdk.client.http.A2AHttpResponse;
import org.a2aproject.sdk.client.http.ServerSentEvent;
import org.a2aproject.sdk.client.transport.rest.RestTransport;
import org.a2aproject.sdk.client.transport.spi.ClientTransport;
import org.a2aproject.sdk.client.transport.spi.interceptors.ClientCallContext;
import org.a2aproject.sdk.spec.AgentCard;
import org.a2aproject.sdk.spec.EventKind;
import org.a2aproject.sdk.spec.MessageSendParams;
import org.a2aproject.sdk.spec.Task;
import org.a2aproject.sdk.spec.TaskArtifactUpdateEvent;
import org.a2aproject.sdk.spec.TaskState;
import org.a2aproject.sdk.spec.TaskStatusUpdateEvent;

/**
 * A2A Java client runtime backed by {@link HttpURLConnection}.
 *
 * <p>The workflow SDK's default runtime uses JDK {@code HttpClient}, whose selector manager also
 * needs a loopback pipe. This runtime keeps the official A2A Java REST transport and replaces only
 * the HTTP implementation so the demo can run on restricted Windows hosts.
 */
final class SocketA2AJavaClientRuntime implements A2AJavaClientRuntime {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final int timeoutMillis;
    private final Observability observe;
    private final ObservationSpan traceParent;
    private final TraceParentRegistry traceParents;
    private final DiagnosisCallbacks diagnosisCallbacks;
    private final String callerAgent;

    SocketA2AJavaClientRuntime(long timeoutSeconds) {
        this(timeoutSeconds, null, null);
    }

    SocketA2AJavaClientRuntime(long timeoutSeconds, Observability observe) {
        this(timeoutSeconds, observe, null);
    }

    SocketA2AJavaClientRuntime(
            long timeoutSeconds, Observability observe, ObservationSpan traceParent) {
        this(timeoutSeconds, observe, traceParent, null);
    }

    SocketA2AJavaClientRuntime(
            long timeoutSeconds,
            Observability observe,
            ObservationSpan traceParent,
            TraceParentRegistry traceParents) {
        this(timeoutSeconds, observe, traceParent, traceParents, null);
    }

    SocketA2AJavaClientRuntime(long timeoutSeconds, Observability observe, ObservationSpan traceParent,
            TraceParentRegistry traceParents, DiagnosisCallbacks diagnosisCallbacks) {
        this(timeoutSeconds, observe, traceParent, traceParents, diagnosisCallbacks, null);
    }

    SocketA2AJavaClientRuntime(long timeoutSeconds, Observability observe, ObservationSpan traceParent,
            TraceParentRegistry traceParents, DiagnosisCallbacks diagnosisCallbacks, String callerAgent) {
        if (timeoutSeconds <= 0 || timeoutSeconds > Integer.MAX_VALUE / 1000L) {
            throw new IllegalArgumentException("timeoutSeconds must be positive and fit an int");
        }
        this.timeoutMillis = (int) (timeoutSeconds * 1000L);
        this.observe = observe;
        this.traceParent = traceParent;
        this.traceParents = traceParents;
        this.diagnosisCallbacks = diagnosisCallbacks;
        this.callerAgent = callerAgent;
    }

    @Override
    public Iterable<ClientEvent> sendMessage(
            AgentCard agentCard,
            MessageSendParams params,
            ClientCallContext callContext,
            Consumer<ClientEvent> eventSink,
            Consumer<String> logSink) {
        if (logSink != null) {
            logSink.accept("[SocketA2A] Sending message to " + agentCard.name());
        }
        List<ClientEvent> events = java.util.Collections.synchronizedList(new ArrayList<>());
        UrlConnectionA2AHttpClient httpClient = new UrlConnectionA2AHttpClient(timeoutMillis);
        ClientTransport transport = null;
        boolean streaming = params.message() != null && params.message().metadata() != null
                && "Leased-Line Complaint Restoration".equals(params.message().metadata().get("demo.skill"));
        boolean diagnosis = diagnosisCallbacks != null && params.message() != null && params.message().metadata() != null
                && "Leased-Line Complaint Diagnosis".equals(params.message().metadata().get("demo.skill"));
        try {
            if (agentCard.supportedInterfaces() == null || agentCard.supportedInterfaces().isEmpty()) {
                throw new IOException("Agent card has no supported interfaces: " + agentCard.name());
            }
            RestTransport rest = new RestTransport(
                    httpClient,
                    agentCard,
                    agentCard.supportedInterfaces().get(0),
                    List.of());
            if (observe == null || !observe.isEnabled()) {
                transport = rest;
            } else {
                var enriched = net.openan.observability.a2a.A2AClientSpanEnricher.wrap(rest, observe,
                        (operation, request) -> {
                            Map<String, Object> values = new LinkedHashMap<>(clientAttributes(agentCard, request));
                            values.put("operation.name", operation);
                            return values;
                        },
                        (operation, request, response, span) -> recordClientResponse(agentCard, operation, request, response, span));
                transport = new org.a2aproject.sdk.extras.opentelemetry.client.OpenTelemetryClientTransport(
                        enriched, observe.openTelemetry().getTracer("a2a-java"), observe.openTelemetry().getMeter("a2a-java"));
            }
            try (Scope parentScope = makeParentCurrent(params)) {
                if (streaming) {
                    return sendRestorationStream(transport, httpClient, agentCard, params, callContext, eventSink);
                }
                if (diagnosis) {
                    return sendDiagnosisAndRestore(transport, httpClient, agentCard, params, callContext, eventSink);
                }
                addResponseEvent(events, eventSink, transport.sendMessage(params, callContext));
            }
            return events;
        } catch (Exception failure) {
            throw new IllegalStateException("A2A HTTP request failed", failure);
        } finally {
            if (transport != null) {
                transport.close();
            }
        }
    }

    private Iterable<ClientEvent> sendDiagnosisAndRestore(ClientTransport transport, UrlConnectionA2AHttpClient httpClient,
            AgentCard card, MessageSendParams params, ClientCallContext callContext, Consumer<ClientEvent> sink)
            throws Exception {
        Map<String, Object> metadata = params.message().metadata();
        String runId = String.valueOf(metadata.get("demo.run_id"));
        String taskId = String.valueOf(metadata.get("demo.task_id"));
        var pending = diagnosisCallbacks.expect(runId, taskId, java.time.Duration.ofMillis(timeoutMillis), true);
        var original = params.configuration();
        var configuration = org.a2aproject.sdk.spec.MessageSendConfiguration.builder()
                .returnImmediately(true)
                .acceptedOutputModes(original == null ? null : original.acceptedOutputModes())
                .historyLength(original == null ? null : original.historyLength())
                .taskPushNotificationConfig(original == null ? null : original.taskPushNotificationConfig())
                .build();
        var request = new MessageSendParams(params.message(), configuration, params.metadata(), params.tenant());
        Task acceptedTask;
        try {
            EventKind accepted = transport.sendMessage(request, callContext);
            if (!(accepted instanceof Task task) || task.status() == null
                    || task.status().state() == TaskState.TASK_STATE_REJECTED) {
                throw new IOException("Diagnosis task was not accepted");
            }
            acceptedTask = task;
        } catch (Exception error) {
            pending.cancel(false);
            throw error;
        }
        diagnosisCallbacks.bindAccepted(runId, taskId, acceptedTask.id(), acceptedTask.contextId());
        DiagnosisCallbacks.Result result = pending.get(timeoutMillis, TimeUnit.MILLISECONDS);
        if (!java.util.Objects.equals(acceptedTask.id(), result.a2aTaskId())
                || !java.util.Objects.equals(acceptedTask.contextId(), result.a2aContextId())) {
            throw new IOException("Diagnosis callback did not match the accepted A2A task");
        }
        Map<String, Object> callbackAttributes = new LinkedHashMap<>(
                Case2BusinessScenario.diagnosisWebhookAttributes());
        callbackAttributes.put("run_id", runId);
        callbackAttributes.put("workflow.task_id", taskId);
        callbackAttributes.put("agent", "WAIMO Complaint Agent");
        callbackAttributes.put("skill", "diagnosis-webhook");
        callbackAttributes.put("status", result.success() ? "completed" : "failed");
        callbackAttributes.put("simulation", "true");
        observe.logRecord("demo.task", net.openan.observability.LogSeverity.INFO,
                "Diagnosis webhook received", callbackAttributes, null, null, null);
        if (!result.success()) throw new IOException("Diagnosis failed");
        if (result.summary() == null || result.summary().isBlank()) throw new IOException("Diagnosis result is missing");
        Map<String, Object> restorationMetadata = new LinkedHashMap<>(metadata);
        restorationMetadata.remove("demo.prompt_usage");
        restorationMetadata.keySet().removeIf(key -> key.startsWith("demo.story."));
        restorationMetadata.put("demo.skill", "Leased-Line Complaint Restoration");
        restorationMetadata.put("demo.task_id", UUID.randomUUID().toString());
        restorationMetadata.put("demo.diagnosis_summary", result.summary());
        Case2BusinessScenario.businessAttributes(
                        "Transport Complaint Agent", "抢通执行", "Leased-Line Complaint Restoration")
                .forEach((key, value) -> restorationMetadata.put("demo." + key, value));
        ComplaintTaskSemantics.applyRestoration(restorationMetadata);
        var old = params.message();
        var message = org.a2aproject.sdk.spec.Message.builder().messageId(UUID.randomUUID().toString())
                .role(old.role()).parts(old.parts()).metadata(restorationMetadata).extensions(old.extensions())
                .contextId(old.contextId()).build();
        return sendRestorationStream(transport, httpClient, card,
                new MessageSendParams(message, null, params.metadata(), params.tenant()), callContext, sink);
    }

    private Iterable<ClientEvent> sendRestorationStream(ClientTransport transport, UrlConnectionA2AHttpClient httpClient, AgentCard agentCard,
            MessageSendParams params, ClientCallContext callContext, Consumer<ClientEvent> eventSink)
            throws Exception {
        long streamStarted = System.nanoTime();
        AtomicReference<Throwable> streamFailure = new AtomicReference<>();
        AtomicReference<EventKind> lastEvent = new AtomicReference<>();
        Object extension = params.message() != null && params.message().metadata() != null
                ? params.message().metadata().get("demo.extension.name") : null;
        List<ClientEvent> events = java.util.Collections.synchronizedList(new ArrayList<>());
        CountDownLatch completed = new CountDownLatch(1);
        CountDownLatch streamClosed = new CountDownLatch(1);
        httpClient.streamClosed = streamClosed;
        AtomicReference<Throwable> failure = new AtomicReference<>();
        java.util.concurrent.atomic.AtomicBoolean terminal = new java.util.concurrent.atomic.AtomicBoolean();
        httpClient.onStreamClosed = () -> {
            if (!terminal.get()) {
                failure.compareAndSet(null, new IOException("A2A stream closed before a terminal event"));
                completed.countDown();
            }
        };
        Consumer<org.a2aproject.sdk.spec.StreamingEventKind> onEvent = update -> {
                try {
                    if (observe != null && update instanceof EventKind value) {
                        lastEvent.set(value);
                        Map<String, Object> extensionAttrs = extension instanceof String name && !name.isBlank()
                                ? Map.of("extension.name", name) : Map.of();
                        var span = observe.borrowA2ASpan(Span.current(), "SendStreamingMessage-event", extensionAttrs);
                        observe.enrichA2ASpan(Span.current(), "SendStreamingMessage-event", extensionAttrs);
                        if (span != null) recordClientResponse(agentCard, "SendStreamingMessage-event", params, value, span);
                    }
                    ClientEvent event = toClientEvent((EventKind) update);
                    events.add(event);
                    if (update instanceof TaskArtifactUpdateEvent artifact && artifact.artifact() != null) {
                        String stage = artifact.artifact().name();
                        if (observe != null && ("restoration-plan".equals(stage) || "restoration-result".equals(stage))) {
                            observe.logRecord("demo.task", net.openan.observability.LogSeverity.INFO,
                                    "Restoration stream event received: " + stage,
                                    Map.of("run_id", String.valueOf(params.message().metadata().get("demo.run_id")),
                                            "agent", "WAIMO Complaint Agent", "skill", stage,
                                            "status", "received", "simulation", "true"), null, null, null);
                        }
                    }
                    if (eventSink != null) eventSink.accept(event);
                    if (isTerminal(event)) { terminal.set(true); completed.countDown(); }
                } catch (Exception error) {
                    failure.compareAndSet(null, error);
                    completed.countDown();
                }
        };
        Consumer<Throwable> onError = error -> {
            if (observe != null) {
                Map<String, Object> values = new LinkedHashMap<>();
                values.put("operation.name", "SendStreamingMessage");
                if (extension instanceof String name && !name.isBlank()) values.put("extension.name", name);
                if (error != null) values.put("error.type", error.getClass().getName());
                else if (lastEvent.get() != null) values.put("response", A2AObservationAttributes.response(lastEvent.get()));
                observe.enrichA2ASpan(Span.current(), "SendStreamingMessage-end", values);
            }
            if (error != null) {
                failure.compareAndSet(null, error);
                completed.countDown();
            }
        };
        try {
            transport.sendMessageStreaming(params, onEvent, onError, callContext);
            if (!completed.await(timeoutMillis, TimeUnit.MILLISECONDS) && httpClient.cancelStream())
                throw new IOException("A2A stream timed out");
            if (!streamClosed.await(timeoutMillis, TimeUnit.MILLISECONDS) && httpClient.cancelStream())
                throw new IOException("A2A stream did not close");
            if (failure.get() != null) throw new IOException("A2A stream failed", failure.get());
            return events;
        } catch (Exception error) {
            streamFailure.set(error);
            failure.compareAndSet(null, error);
            httpClient.cancelStream();
            throw error;
        } finally {
            if (observe != null) {
                Map<String, Object> dimensions = new LinkedHashMap<>();
                dimensions.put("operation.name", "SendStreamingMessage");
                if (streamFailure.get() != null) dimensions.put("error.type", "error");
                observe.metric("gen_ai.agent.a2a.streaming.duration",
                        (System.nanoTime() - streamStarted) / 1_000_000_000.0, dimensions);
            }
        }
    }

    @Override
    public void close() {
        // Each request owns and closes its A2A client; there is no shared selector thread.
    }

    private Scope makeParentCurrent(MessageSendParams params) {
        if (observe == null || Span.current().getSpanContext().isValid()) return null;
        Map<String, Object> metadata = params.message() == null || params.message().metadata() == null
                ? Map.of()
                : params.message().metadata();
        String taskId = String.valueOf(metadata.getOrDefault("demo.task_id", "unknown"));
        ObservationSpan parent = traceParents == null ? traceParent : traceParents.find(taskId);
        return parent == null ? null : parent.makeCurrent();
    }

    private Map<String, ?> clientAttributes(AgentCard agentCard, Object request) {
        if (!(request instanceof MessageSendParams params)) return Map.of();
        Map<String, Object> metadata = params.message() == null || params.message().metadata() == null
                ? Map.of() : params.message().metadata();
        Map<String, Object> attributes = new LinkedHashMap<>(A2AObservationAttributes.outbound(agentCard, params));
        attributes.remove("gen_ai.agent.name");
        attributes.remove("gen_ai.agent.version");
        if (callerAgent != null && !callerAgent.isBlank()) attributes.put("gen_ai.agent.name", callerAgent);
        addExtensionAttributes(attributes, metadata);
        return attributes;
    }

    private void recordClientResponse(AgentCard card, String operation, Object request, Object response, ObservationSpan span) {
        if (!(request instanceof MessageSendParams params) || !(response instanceof EventKind event)) return;
        if (operation.endsWith("-event")) {
            RestorationStreams.linkSource(event);
            span.attributes(A2AObservationAttributes.streamingEvent(card, params, event));
            logA2AResponse(params, event, span);
        } else {
            String responseBody = A2AObservationAttributes.response(event);
            span.attributes(Map.of("response", responseBody, "usage.output_tokens", A2AObservationAttributes.messageTokens(responseBody)));
            if (!operation.startsWith("SendStreamingMessage")) logA2AResponse(params, event, span);
        }
    }

    private void logA2AResponse(MessageSendParams params, EventKind response, ObservationSpan span) {
        if (observe == null || params.message() == null || params.message().metadata() == null) return;
        Map<String, Object> metadata = params.message().metadata();
        if (!metadata.containsKey("demo.extension.name")) return;
        Map<String, Object> attributes = new LinkedHashMap<>();
        addExtensionAttributes(attributes, metadata);
        observe.log("message", net.openan.observability.LogSeverity.INFO,
                A2AObservationAttributes.response(response), attributes, span);
    }

    private static void addExtensionAttributes(Map<String, Object> attributes, Map<String, Object> metadata) {
        String extension = String.valueOf(metadata.getOrDefault("demo.extension.name", "task-t"));
        attributes.put("extension.name", extension);
        String skill = String.valueOf(metadata.getOrDefault("demo.skill", "unknown"));
        if ("negotiation-t".equals(extension)) {
            A2AObservationAttributes.addNegotiation(attributes, metadata);
            return;
        }
        if ("authorization-t".equals(extension)) {
            attributes.put("authorization.stage", skill.endsWith("Request") ? "execute" : "preauthorize");
            attributes.put("authorization.policy.operation.type", "add");
            return;
        }
        if ("notification-t".equals(extension)) {
            attributes.put("notification.topic", notificationTopic(skill));
            return;
        }
        A2AObservationAttributes.addTaskT(attributes, metadata);
    }

    private static String notificationTopic(String skill) {
        return switch (skill) {
            case "Restoration Plan Notification" -> "restoration-plan.reported";
            case "Restoration Notification" -> "restoration-result.reported";
            case "Restoration Result Reply" -> "sla-verification.reported";
            default -> "complaint.update";
        };
    }

    private static void addResponseEvent(
            List<ClientEvent> events, Consumer<ClientEvent> eventSink, EventKind response) throws IOException {
        ClientEvent event = toClientEvent(response);
        events.add(event);
        if (eventSink != null) {
            eventSink.accept(event);
        }
    }

    private static ClientEvent toClientEvent(EventKind event) throws IOException {
        if (event instanceof Task task) {
            return new TaskEvent(task);
        }
        if (event instanceof org.a2aproject.sdk.spec.Message message) {
            return new MessageEvent(message);
        }
        if (event instanceof TaskStatusUpdateEvent statusUpdate) {
            Task snapshot = Task.builder().id(statusUpdate.taskId()).contextId(statusUpdate.contextId())
                    .status(statusUpdate.status()).build();
            return new TaskUpdateEvent(snapshot, statusUpdate);
        }
        if (event instanceof TaskArtifactUpdateEvent artifactUpdate) {
            Task snapshot = Task.builder().id(artifactUpdate.taskId()).contextId(artifactUpdate.contextId())
                    .status(new org.a2aproject.sdk.spec.TaskStatus(TaskState.TASK_STATE_WORKING)).build();
            return new TaskUpdateEvent(snapshot, artifactUpdate);
        }
        throw new IOException("Unsupported A2A response event: " + event);
    }

    private static boolean isTerminal(ClientEvent event) {
        if (event instanceof TaskEvent taskEvent) {
            return isTerminal(taskEvent.getTask().status().state());
        }
        if (event instanceof TaskUpdateEvent taskUpdateEvent
                && taskUpdateEvent.getUpdateEvent() instanceof TaskStatusUpdateEvent statusUpdate) {
            return isTerminal(statusUpdate.status().state());
        }
        return event instanceof MessageEvent;
    }

    private static boolean isTerminal(TaskState state) {
        return state == TaskState.TASK_STATE_COMPLETED
                || state == TaskState.TASK_STATE_FAILED
                || state == TaskState.TASK_STATE_CANCELED
                || state == TaskState.TASK_STATE_REJECTED
                || state == TaskState.TASK_STATE_INPUT_REQUIRED
                || state == TaskState.TASK_STATE_AUTH_REQUIRED;
    }

    private static final class UrlConnectionA2AHttpClient implements A2AHttpClient {
        private final int timeoutMillis;
        private volatile CountDownLatch streamClosed;
        private volatile Runnable onStreamClosed;
        private final AtomicReference<HttpURLConnection> streamConnection = new AtomicReference<>();
        private final Object streamLock = new Object();
        private boolean streamCancelled;

        private UrlConnectionA2AHttpClient(int timeoutMillis) {
            this.timeoutMillis = timeoutMillis;
        }

        private boolean cancelStream() {
            HttpURLConnection connection;
            synchronized (streamLock) {
                if (streamClosed != null && streamClosed.getCount() == 0) return false;
                streamCancelled = true;
                connection = streamConnection.get();
            }
            if (connection != null) connection.disconnect();
            return true;
        }

        @Override
        public GetBuilder createGet() {
            return new GetBuilderImpl();
        }

        @Override
        public PostBuilder createPost() {
            return new PostBuilderImpl();
        }

        @Override
        public DeleteBuilder createDelete() {
            return new DeleteBuilderImpl();
        }

        private abstract class BuilderBase<T> {
            protected String url;
            protected final Map<String, String> headers = new LinkedHashMap<>();

            protected abstract T self();

            protected T setUrl(String value) {
                this.url = value;
                return self();
            }

            protected T setHeaders(Map<String, String> values) {
                if (values != null) {
                    headers.putAll(values);
                }
                return self();
            }

            protected T setHeader(String name, String value) {
                headers.put(name, value);
                return self();
            }

            protected A2AHttpResponse execute(String method, String body) throws IOException {
                if (url == null || url.isBlank()) {
                    throw new IOException("A2A HTTP URL is missing");
                }
                HttpURLConnection connection =
                        (HttpURLConnection) new URL(url).openConnection(Proxy.NO_PROXY);
                connection.setRequestMethod(method);
                connection.setConnectTimeout(timeoutMillis);
                connection.setReadTimeout(timeoutMillis);
                connection.setInstanceFollowRedirects(false);
                connection.setDoInput(true);
                headers.forEach(connection::setRequestProperty);
                TraceContextPropagation.inject(connection, HttpURLConnection::setRequestProperty);
                if (body != null) {
                    byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                    connection.setDoOutput(true);
                    connection.setFixedLengthStreamingMode(bytes.length);
                    try (OutputStream output = connection.getOutputStream()) {
                        output.write(bytes);
                    }
                }
                int status = connection.getResponseCode();
                InputStream input = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
                String responseBody = input == null
                        ? ""
                        : new String(input.readAllBytes(), StandardCharsets.UTF_8);
                responseBody = normalizeResponse(responseBody);
                if (Boolean.getBoolean("demo.a2a.debug")) {
                    System.err.println("[SocketA2A] " + method + " " + url + " -> " + status
                            + " body=" + responseBody);
                }
                Map<String, List<String>> responseHeaders = new LinkedHashMap<>();
                connection.getHeaderFields().forEach((name, values) -> {
                    if (name != null && values != null) {
                        responseHeaders.put(name, List.copyOf(values));
                    }
                });
                connection.disconnect();
                return new Response(status, responseBody, A2AHttpHeaders.of(responseHeaders));
            }

            private String normalizeResponse(String body) {
                if (body == null || body.isBlank()) {
                    return body;
                }
                try {
                    JsonNode root = JSON.readTree(body);
                    addMissingMessageIds(root);
                    return JSON.writeValueAsString(root);
                } catch (Exception ignored) {
                    return body;
                }
            }

            private void addMissingMessageIds(JsonNode node) {
                if (node == null) {
                    return;
                }
                if (node.isObject()) {
                    ObjectNode object = (ObjectNode) node;
                    if (object.has("role") && object.has("parts") && !object.has("messageId")) {
                        object.put("messageId", UUID.randomUUID().toString());
                    }
                    object.properties().forEach(entry -> addMissingMessageIds(entry.getValue()));
                } else if (node.isArray()) {
                    ArrayNode array = (ArrayNode) node;
                    array.forEach(this::addMissingMessageIds);
                }
            }

            protected CompletableFuture<Void> executeSse(
                    String method,
                    String body,
                    Consumer<ServerSentEvent> eventConsumer,
                    Consumer<Throwable> errorConsumer,
                    Runnable completed) {
                io.opentelemetry.context.Context current = io.opentelemetry.context.Context.current();
                return CompletableFuture.runAsync(current.wrap(() -> {
                    Throwable streamError = null;
                    try {
                        if (url == null || url.isBlank()) {
                            throw new IOException("A2A HTTP URL is missing");
                        }
                        HttpURLConnection connection =
                                (HttpURLConnection) new URL(url).openConnection(Proxy.NO_PROXY);
                        streamConnection.set(connection);
                        synchronized (streamLock) {
                            if (streamCancelled) throw new IOException("A2A stream cancelled");
                        }
                        connection.setRequestMethod(method);
                        connection.setConnectTimeout(timeoutMillis);
                        connection.setReadTimeout(timeoutMillis);
                        connection.setDoInput(true);
                        headers.forEach(connection::setRequestProperty);
                        TraceContextPropagation.inject(connection, HttpURLConnection::setRequestProperty);
                        if (body != null) {
                            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                            connection.setDoOutput(true);
                            connection.setFixedLengthStreamingMode(bytes.length);
                            try (OutputStream output = connection.getOutputStream()) {
                                output.write(bytes);
                            }
                        }
                        try (BufferedReader reader = new BufferedReader(
                                new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                            String eventType = null;
                            String eventId = null;
                            Long retry = null;
                            StringBuilder data = new StringBuilder();
                            String line;
                            while ((line = reader.readLine()) != null) {
                                if (line.isEmpty()) {
                                    if (data.length() > 0 && eventConsumer != null) {
                                        eventConsumer.accept(new ServerSentEvent(
                                                data.toString(), eventType == null ? ServerSentEvent.DEFAULT_EVENT_TYPE : eventType, eventId, retry));
                                    }
                                    eventType = null;
                                    eventId = null;
                                    retry = null;
                                    data.setLength(0);
                                } else if (line.startsWith("data:")) {
                                    if (data.length() > 0) {
                                        data.append('\n');
                                    }
                                    data.append(line.substring(5).stripLeading());
                                } else if (line.startsWith("event:")) {
                                    eventType = line.substring(6).stripLeading();
                                } else if (line.startsWith("id:")) {
                                    eventId = line.substring(3).stripLeading();
                                } else if (line.startsWith("retry:")) {
                                    retry = Long.valueOf(line.substring(6).stripLeading());
                                }
                            }
                        } finally {
                            streamConnection.compareAndSet(connection, null);
                            connection.disconnect();
                        }
                    } catch (Throwable failure) {
                        streamError = failure;
                    } finally {
                        HttpURLConnection connection = streamConnection.getAndSet(null);
                        if (connection != null) connection.disconnect();
                        synchronized (streamLock) {
                            if (streamError == null && streamCancelled) streamError = new IOException("A2A stream cancelled");
                            try {
                                if (streamError != null) {
                                    if (errorConsumer != null) errorConsumer.accept(streamError);
                                } else if (completed != null) completed.run();
                            } finally {
                                try { if (onStreamClosed != null) onStreamClosed.run(); }
                                finally { if (streamClosed != null) streamClosed.countDown(); }
                            }
                        }
                    }
                }));
            }
        }

        private final class GetBuilderImpl extends BuilderBase<GetBuilderImpl>
                implements A2AHttpClient.GetBuilder {
            @Override
            protected GetBuilderImpl self() {
                return this;
            }

            @Override
            public GetBuilderImpl url(String value) {
                return setUrl(value);
            }

            @Override
            public GetBuilderImpl addHeaders(Map<String, String> values) {
                return setHeaders(values);
            }

            @Override
            public GetBuilderImpl addHeader(String name, String value) {
                return setHeader(name, value);
            }

            @Override
            public A2AHttpResponse get() throws IOException {
                return execute("GET", null);
            }

            @Override
            public CompletableFuture<Void> getAsyncSSE(
                    Consumer<ServerSentEvent> eventConsumer,
                    Consumer<Throwable> errorConsumer,
                    Runnable completed)
                    throws IOException, InterruptedException {
                return executeSse("GET", null, eventConsumer, errorConsumer, completed);
            }
        }

        private final class PostBuilderImpl extends BuilderBase<PostBuilderImpl>
                implements A2AHttpClient.PostBuilder {
            private String body;

            @Override
            protected PostBuilderImpl self() {
                return this;
            }

            @Override
            public PostBuilderImpl url(String value) {
                return setUrl(value);
            }

            @Override
            public PostBuilderImpl addHeaders(Map<String, String> values) {
                return setHeaders(values);
            }

            @Override
            public PostBuilderImpl addHeader(String name, String value) {
                return setHeader(name, value);
            }

            @Override
            public PostBuilderImpl body(String value) {
                this.body = value;
                return this;
            }

            @Override
            public A2AHttpResponse post() throws IOException {
                return execute("POST", body);
            }

            @Override
            public CompletableFuture<Void> postAsyncSSE(
                    Consumer<ServerSentEvent> eventConsumer,
                    Consumer<Throwable> errorConsumer,
                    Runnable completed)
                    throws IOException, InterruptedException {
                return executeSse("POST", body, eventConsumer, errorConsumer, completed);
            }
        }

        private final class DeleteBuilderImpl extends BuilderBase<DeleteBuilderImpl>
                implements A2AHttpClient.DeleteBuilder {
            @Override
            protected DeleteBuilderImpl self() {
                return this;
            }

            @Override
            public DeleteBuilderImpl url(String value) {
                return setUrl(value);
            }

            @Override
            public DeleteBuilderImpl addHeaders(Map<String, String> values) {
                return setHeaders(values);
            }

            @Override
            public DeleteBuilderImpl addHeader(String name, String value) {
                return setHeader(name, value);
            }

            @Override
            public A2AHttpResponse delete() throws IOException {
                return execute("DELETE", null);
            }
        }

        private record Response(int status, String body, A2AHttpHeaders headers)
                implements A2AHttpResponse {
            @Override
            public boolean success() {
                return status >= 200 && status < 300;
            }
        }
    }
}
