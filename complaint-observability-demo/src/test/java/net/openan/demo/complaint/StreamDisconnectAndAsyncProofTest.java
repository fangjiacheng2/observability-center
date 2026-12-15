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

import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.SpanKind;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.context.Context;
import io.opentelemetry.sdk.OpenTelemetrySdk;
import io.opentelemetry.sdk.logs.SdkLoggerProvider;
import io.opentelemetry.sdk.logs.export.SimpleLogRecordProcessor;
import io.opentelemetry.sdk.metrics.SdkMeterProvider;
import io.opentelemetry.sdk.testing.exporter.InMemoryLogRecordExporter;
import io.opentelemetry.sdk.testing.exporter.InMemoryMetricReader;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.export.SimpleSpanProcessor;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.lang.reflect.Proxy;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import net.openan.observability.A2AStreamCancellation;
import net.openan.observability.LogSeverity;
import net.openan.observability.Observability;
import net.openan.observability.ObservationSpan;
import net.openan.observability.SignalKind;
import net.openan.observability.a2a.A2AServerSpanEnricher;
import net.openan.observability.a2a.ObservedRequestHandler;
import org.a2aproject.sdk.extras.opentelemetry.server.OpenTelemetryRequestHandlerDecorator;
import org.a2aproject.sdk.server.ServerCallContext;
import org.a2aproject.sdk.server.requesthandlers.RequestHandler;
import org.a2aproject.sdk.spec.Message;
import org.a2aproject.sdk.spec.MessageSendConfiguration;
import org.a2aproject.sdk.spec.MessageSendParams;
import org.a2aproject.sdk.spec.StreamingEventKind;
import org.a2aproject.sdk.spec.Task;
import org.a2aproject.sdk.spec.TaskState;
import org.a2aproject.sdk.spec.TaskStatus;
import org.a2aproject.sdk.spec.TaskStatusUpdateEvent;
import org.a2aproject.sdk.spec.TextPart;
import org.a2aproject.sdk.transport.rest.handler.RestHandler;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class StreamDisconnectAndAsyncProofTest {

    private static Observability newObservability(OpenTelemetry otel) throws Exception {
        var ctor = Observability.class.getDeclaredConstructor(OpenTelemetry.class);
        ctor.setAccessible(true);
        return ctor.newInstance(otel);
    }

    @Test
    void realClientDisconnectMidStreamMarksServerCancellationEndSpan() throws Exception {
        var exported = InMemorySpanExporter.create();
        try (var tp = SdkTracerProvider.builder()
                .addSpanProcessor(new A2AStreamCancellation())
                .addSpanProcessor(SimpleSpanProcessor.create(exported))
                .build();
             var serverSocket = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))) {
            var otel = OpenTelemetrySdk.builder().setTracerProvider(tp).build();
            var observe = newObservability(otel);
            var firstEventSent = new CountDownLatch(1);
            var clientClosed = new CountDownLatch(1);
            var upstreamCancelled = new AtomicBoolean();
            var serverError = new AtomicReference<Throwable>();
            var buildCard = HttpMockAgentServer.class.getDeclaredMethod("buildAgentCard", String.class, String.class);
            buildCard.setAccessible(true);
            var card = (org.a2aproject.sdk.spec.AgentCard) buildCard.invoke(null, "dc-agent", "http://127.0.0.1:" + serverSocket.getLocalPort());

            Flow.Publisher<StreamingEventKind> publisher = subscriber -> {
                var cancelled = new AtomicBoolean();
                var emitted = new AtomicBoolean();
                subscriber.onSubscribe(new Flow.Subscription() {
                    @Override public void request(long n) {
                        if (cancelled.get()) return;
                        if (emitted.compareAndSet(false, true)) {
                            firstEventSent.countDown();
                            subscriber.onNext(new TaskStatusUpdateEvent(
                                    "task-dc-1", new TaskStatus(TaskState.TASK_STATE_WORKING), "ctx-dc-1", null));
                        } else {
                            // Wait until client has closed the TCP socket, then emit until write fails and cancels upstream.
                            try { clientClosed.await(5, TimeUnit.SECONDS); } catch (InterruptedException ignored) { }
                            if (!cancelled.get()) {
                                subscriber.onNext(new TaskStatusUpdateEvent(
                                        "task-dc-1", new TaskStatus(TaskState.TASK_STATE_WORKING), "ctx-dc-1", null));
                            }
                        }
                    }
                    @Override public void cancel() {
                        cancelled.set(true);
                        upstreamCancelled.set(true);
                    }
                });
            };

            RequestHandler raw = (RequestHandler) Proxy.newProxyInstance(
                    RequestHandler.class.getClassLoader(), new Class<?>[] {RequestHandler.class},
                    (p, m, a) -> "onMessageSendStream".equals(m.getName()) ? publisher : null);
            var enriched = A2AServerSpanEnricher.wrap(raw, observe,
                    (op, req) -> Map.of("operation.name", op, "extension.name", "notification-t"));
            var official = new OpenTelemetryRequestHandlerDecorator(enriched, tp.get("a2a-java")) { };

            ExecutorService pool = Executors.newSingleThreadExecutor();
            var serverFinished = new CountDownLatch(1);
            try {
                pool.submit(() -> {
                    try (Socket conn = serverSocket.accept()) {
                        var stream = OfficialServerStream.wrap(
                                official.onMessageSendStream(
                                        FailureConcurrencyProofTest.request("disconnect"),
                                        new ServerCallContext(null, new HashMap<>(), Set.of())),
                                observe, card, FailureConcurrencyProofTest.request("disconnect"),
                                new OfficialServerStream.State());
                        Flow.Publisher<String> sse = downstream -> stream.subscribe(new Flow.Subscriber<>() {
                            @Override public void onSubscribe(Flow.Subscription s) { downstream.onSubscribe(s); }
                            @Override public void onNext(StreamingEventKind item) { downstream.onNext("{\"event\":\"chunk\"}".repeat(4096)); }
                            @Override public void onError(Throwable t) { downstream.onError(t); }
                            @Override public void onComplete() { downstream.onComplete(); }
                        });
                        try {
                            HttpMockAgentServer.writeStreamingResponse(
                                    conn.getOutputStream(),
                                    new RestHandler.HTTPRestStreamingResponse(sse));
                        } catch (IOException expectedDisconnect) {
                            // Expected when client closes socket mid-stream.
                        }
                    } catch (Throwable unexpected) {
                        serverError.set(unexpected);
                    } finally {
                        serverFinished.countDown();
                    }
                });

                try (Socket client = new Socket("127.0.0.1", serverSocket.getLocalPort())) {
                    client.setSoTimeout(5000);
                    BufferedReader reader = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
                    assertTrue(reader.readLine().contains("200 OK"));
                    String line;
                    while ((line = reader.readLine()) != null && !line.startsWith("data:")) {
                        // Drain headers until first SSE event arrives.
                    }
                    assertNotNull(line);
                    assertTrue(firstEventSent.await(5, TimeUnit.SECONDS));
                    // Abruptly close client TCP socket mid-stream.
                    client.setSoLinger(true, 0);
                }
                clientClosed.countDown();
                assertTrue(serverFinished.await(10, TimeUnit.SECONDS));
                assertNull(serverError.get());
            } finally {
                pool.shutdownNow();
            }

            tp.forceFlush().join(5, TimeUnit.SECONDS);
            var spans = exported.getFinishedSpanItems();
            var entry = spans.stream().filter(s -> s.getName().equals("SendStreamingMessage") && s.getKind() == SpanKind.SERVER).findFirst().orElseThrow();
            var end = spans.stream().filter(s -> s.getName().equals("SendStreamingMessage-end") && s.getKind() == SpanKind.SERVER).findFirst().orElseThrow();
            assertTrue(upstreamCancelled.get(), "upstream subscription should be cancelled after client disconnect");
            assertEquals("notification-t", entry.getAttributes().get(AttributeKey.stringKey("gen_ai.agent.a2at.extension.name")));
            assertEquals(StatusCode.OK, end.getStatus().getStatusCode());
            assertEquals(Boolean.TRUE, end.getAttributes().get(AttributeKey.booleanKey("a2a.stream.cancelled")));
            assertEquals("SendStreamingMessage", end.getAttributes().get(AttributeKey.stringKey("gen_ai.agent.a2a.operation.name")));
            assertTrue(end.getLinks().stream().anyMatch(link -> link.getSpanContext().getSpanId().equals(entry.getSpanId())));
        }
    }

    @Test
    void ordinaryAndStreamingFailuresRecordUnifiedErrorMetricDimension() throws Exception {
        var exported = InMemorySpanExporter.create();
        var reader = InMemoryMetricReader.create();
        try (var tp = SdkTracerProvider.builder().addSpanProcessor(SimpleSpanProcessor.create(exported)).build();
             var mp = SdkMeterProvider.builder().registerMetricReader(reader).build();
             var http500Server = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"));
             var eofStreamServer = new ServerSocket(0, 10, InetAddress.getByName("127.0.0.1"))) {
            var otel = OpenTelemetrySdk.builder().setTracerProvider(tp).setMeterProvider(mp).build();
            var observe = newObservability(otel);
            var buildCard = HttpMockAgentServer.class.getDeclaredMethod("buildAgentCard", String.class, String.class);
            buildCard.setAccessible(true);

            ExecutorService pool = Executors.newFixedThreadPool(2);
            try {
                pool.submit(() -> {
                    try (Socket conn = http500Server.accept()) {
                        conn.getInputStream().read(new byte[4096]);
                        OutputStream out = conn.getOutputStream();
                        out.write("HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: 16\r\nConnection: close\r\n\r\n{\"error\":\"boom\"}".getBytes(StandardCharsets.UTF_8));
                        out.flush();
                    } catch (IOException ignored) { }
                });
                pool.submit(() -> {
                    try (Socket conn = eofStreamServer.accept()) {
                        conn.getInputStream().read(new byte[4096]);
                        OutputStream out = conn.getOutputStream();
                        out.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n".getBytes(StandardCharsets.UTF_8));
                        out.flush();
                    } catch (IOException ignored) { }
                });

                var ordinaryCard = (org.a2aproject.sdk.spec.AgentCard) buildCard.invoke(null, "err-agent", "http://127.0.0.1:" + http500Server.getLocalPort());
                var ordinaryMsg = Message.builder().messageId("err-ordinary").role(Message.Role.ROLE_USER)
                        .parts(new TextPart("test")).metadata(Map.of("demo.skill", "test", "demo.extension.name", "task-t", "demo.run_id", "err-1")).build();
                assertThrows(IllegalStateException.class, () ->
                        new SocketA2AJavaClientRuntime(3, observe).sendMessage(ordinaryCard, MessageSendParams.builder().message(ordinaryMsg).build(), null, null, null));

                var streamCard = (org.a2aproject.sdk.spec.AgentCard) buildCard.invoke(null, "eof-agent", "http://127.0.0.1:" + eofStreamServer.getLocalPort());
                var streamMsg = Message.builder().messageId("err-stream").role(Message.Role.ROLE_USER)
                        .parts(new TextPart("test")).metadata(Map.of("demo.skill", "Leased-Line Complaint Restoration", "demo.extension.name", "notification-t", "demo.run_id", "err-2")).build();
                assertThrows(IllegalStateException.class, () ->
                        new SocketA2AJavaClientRuntime(3, observe).sendMessage(streamCard, MessageSendParams.builder().message(streamMsg).build(), null, null, null));
            } finally {
                pool.shutdownNow();
            }

            tp.forceFlush().join(5, TimeUnit.SECONDS);
            var ordinarySpan = exported.getFinishedSpanItems().stream()
                    .filter(s -> s.getName().equals("SendMessage") && s.getKind() == SpanKind.CLIENT).findFirst().orElseThrow();
            assertEquals(StatusCode.ERROR, ordinarySpan.getStatus().getStatusCode());

            var clientOpMetric = reader.collectAllMetrics().stream()
                    .filter(m -> m.getName().equals("gen_ai.client.operation.duration")).findFirst().orElseThrow();
            var ordinaryPoint = clientOpMetric.getHistogramData().getPoints().stream()
                    .filter(p -> "SendMessage".equals(p.getAttributes().get(AttributeKey.stringKey("gen_ai.agent.a2a.operation.name"))))
                    .findFirst().orElseThrow();
            assertEquals("error", ordinaryPoint.getAttributes().get(AttributeKey.stringKey("error.type")));

            var streamMetric = reader.collectAllMetrics().stream()
                    .filter(m -> m.getName().equals("gen_ai.agent.a2a.streaming.duration")).findFirst().orElseThrow();
            var streamPoint = streamMetric.getHistogramData().getPoints().iterator().next();
            assertEquals("SendStreamingMessage", streamPoint.getAttributes().get(AttributeKey.stringKey("gen_ai.agent.a2a.operation.name")));
            assertEquals("error", streamPoint.getAttributes().get(AttributeKey.stringKey("error.type")));
        }
    }

    @Test
    void nonStreamingAsyncLateInfoCannotMutateEndedEntrySpanButCorrelatesViaChildSpanAndSignals() throws Exception {
        var spans = InMemorySpanExporter.create();
        var logs = InMemoryLogRecordExporter.create();
        var reader = InMemoryMetricReader.create();
        try (var tp = SdkTracerProvider.builder().addSpanProcessor(SimpleSpanProcessor.create(spans)).build();
             var lp = SdkLoggerProvider.builder().addLogRecordProcessor(SimpleLogRecordProcessor.create(logs)).build();
             var mp = SdkMeterProvider.builder().registerMetricReader(reader).build()) {
            var otel = OpenTelemetrySdk.builder().setTracerProvider(tp).setLoggerProvider(lp).setMeterProvider(mp).build();
            var observe = newObservability(otel);
            var entryFinished = new CountDownLatch(1);
            var asyncDone = new CountDownLatch(1);
            var lateEnrichResult = new AtomicBoolean(true);
            var asyncException = new AtomicReference<Throwable>();
            ExecutorService worker = Executors.newSingleThreadExecutor();

            try {
                RequestHandler raw = (RequestHandler) Proxy.newProxyInstance(
                        RequestHandler.class.getClassLoader(), new Class<?>[] {RequestHandler.class},
                        (p, m, a) -> {
                            if (!"onMessageSend".equals(m.getName())) return null;
                            Context captured = Context.current();
                            Span entrySpan = Span.current();
                            ObservationSpan borrowed = ObservedRequestHandler.currentServerSpan();
                            assertNotNull(borrowed);
                            worker.submit(captured.wrap(() -> {
                                try {
                                    assertTrue(entryFinished.await(5, TimeUnit.SECONDS));
                                    assertFalse(entrySpan.isRecording(), "entry span must already have ended");
                                    lateEnrichResult.set(observe.enrichA2ASpan(entrySpan, "SendMessage",
                                            Map.of("usage.input_tokens", 123L)));
                                    // Borrowed handle must also ignore late writes safely without throwing.
                                    borrowed.attributes(Map.of("usage.output_tokens", 45L));
                                    // Record late-arriving business work in a child span + metric + log under propagated context.
                                    try (var child = observe.trace("substep.async-diagnosis", SignalKind.INTERNAL,
                                            Map.of("substep.name", "Async Diagnosis",
                                                    "gen_ai.agent.name", "Transport Complaint Agent",
                                                    "substep.status", "running"))) {
                                        child.attributes(Map.of("substep.status", "success"));
                                        observe.metric("substep.count", 1,
                                                Map.of("gen_ai.agent.name", "Transport Complaint Agent",
                                                        "substep.status", "success"));
                                        observe.logRecord("demo.async", LogSeverity.INFO, "Async diagnosis completed",
                                                Map.of("status", "completed"), null, null, null);
                                    }
                                } catch (Throwable t) {
                                    asyncException.set(t);
                                } finally {
                                    asyncDone.countDown();
                                }
                            }));
                            return Task.builder().id("async-task-1").contextId("async-ctx-1")
                                    .status(new TaskStatus(TaskState.TASK_STATE_WORKING)).build();
                        });

                var enriched = A2AServerSpanEnricher.wrap(raw, observe,
                        (op, req) -> Map.of("operation.name", op, "extension.name", "task-t"),
                        (op, req, resp, span) -> {
                            if (resp instanceof Task t) span.attributes(Map.of("task_id", t.id(), "context_id", t.contextId()));
                        });
                var official = new OpenTelemetryRequestHandlerDecorator(enriched, tp.get("a2a-java")) { };

                var params = new MessageSendParams(
                        FailureConcurrencyProofTest.request("async-diag").message(),
                        MessageSendConfiguration.builder().returnImmediately(true).build(),
                        null, null);
                official.onMessageSend(params, new ServerCallContext(null, new HashMap<>(), Set.of()));
                entryFinished.countDown();
                assertTrue(asyncDone.await(5, TimeUnit.SECONDS));
                assertNull(asyncException.get());
            } finally {
                worker.shutdownNow();
            }

            tp.forceFlush().join(5, TimeUnit.SECONDS);
            lp.forceFlush().join(5, TimeUnit.SECONDS);

            assertFalse(lateEnrichResult.get(), "enrichA2ASpan must return false after entry span has ended");
            var entry = spans.getFinishedSpanItems().stream()
                    .filter(s -> s.getName().equals("SendMessage") && s.getKind() == SpanKind.SERVER).findFirst().orElseThrow();
            var child = spans.getFinishedSpanItems().stream()
                    .filter(s -> s.getName().equals("substep.async-diagnosis")).findFirst().orElseThrow();

            assertEquals("async-task-1", entry.getAttributes().get(AttributeKey.stringKey("gen_ai.agent.a2a.task_id")));
            assertNull(entry.getAttributes().get(AttributeKey.longKey("gen_ai.usage.input_tokens")),
                    "ended entry span must not be mutated by late writes");
            assertEquals(entry.getTraceId(), child.getTraceId());
            assertEquals(entry.getSpanId(), child.getParentSpanId());
            assertEquals(1, logs.getFinishedLogRecordItems().size());
            assertEquals(entry.getTraceId(), logs.getFinishedLogRecordItems().get(0).getSpanContext().getTraceId());
            assertTrue(reader.collectAllMetrics().stream()
                    .anyMatch(m -> m.getName().equals("gen_ai.agent.a2at.substep.count")));
        }
    }
}
