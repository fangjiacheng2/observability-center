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

import io.opentelemetry.api.trace.Span;
import io.opentelemetry.context.Context;
import io.opentelemetry.context.ContextKey;
import io.opentelemetry.context.Scope;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.Flow;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.AtomicBoolean;
import net.openan.observability.A2AStreamCancellation;
import net.openan.observability.Observability;
import org.a2aproject.sdk.spec.AgentCard;
import org.a2aproject.sdk.spec.EventKind;
import org.a2aproject.sdk.spec.MessageSendParams;
import org.a2aproject.sdk.spec.StreamingEventKind;

/** Enriches event and completion spans created by the official server decorator. */
final class OfficialServerStream {
    private static final ContextKey<State> STATE = ContextKey.named("demo.a2a.stream.observation");
    private static final ContextKey<String> OUTCOME = ContextKey.named("demo.a2a.stream.outcome");

    static Scope timeout() { return Context.current().with(OUTCOME, "timeout").makeCurrent(); }

    static io.opentelemetry.api.metrics.Meter metricAdapter(io.opentelemetry.api.metrics.Meter meter) {
        return new StreamMetricAdapter(meter, null);
    }

    static io.opentelemetry.api.metrics.Meter metricAdapter(io.opentelemetry.api.metrics.Meter meter, State state) {
        return new StreamMetricAdapter(meter, state);
    }

    static String outcome() { return Context.current().get(OUTCOME); }
    static Scope cancellation() {
        return Context.current().with(OUTCOME, outcome() == null ? "cancelled" : outcome()).makeCurrent();
    }
    private OfficialServerStream() { }

    static final class State {
        private Runnable pendingMetric;
        private String httpOutcome;
        private boolean metricRecorded;
        private final boolean waitForHttp;

        State() { this(false); }
        State(boolean waitForHttp) { this.waitForHttp = waitForHttp; }
        synchronized void metric(java.util.function.Consumer<String> record) {
            if (!waitForHttp) { record.accept(null); return; }
            if (metricRecorded || pendingMetric != null) return;
            pendingMetric = () -> record.accept(httpOutcome);
            flushMetric();
        }
        synchronized void finishHttp(String outcome) {
            if (httpOutcome != null) return;
            httpOutcome = outcome;
            flushMetric();
        }
        private void flushMetric() {
            if (httpOutcome != null && pendingMetric != null && !metricRecorded) {
                metricRecorded = true;
                Runnable record = pendingMetric;
                pendingMetric = null;
                record.run();
            }
        }
        private final AtomicReference<Map<String, ?>> usage = new AtomicReference<>(Map.of());
        private final AtomicReference<Flow.Subscription> subscription = new AtomicReference<>();
        private final AtomicReference<String> cancellationReason = new AtomicReference<>();
        void bind(Flow.Subscription value) {
            subscription.set(value);
            String reason = cancellationReason.get();
            if (reason != null) cancelSubscription(value, reason);
        }
        String cancelReason() { return cancellationReason.get(); }
        void cancel(String reason) {
            if (!cancellationReason.compareAndSet(null, reason)) return;
            Flow.Subscription value = subscription.get();
            if (value != null) cancelSubscription(value, reason);
        }
        private void cancelSubscription(Flow.Subscription value, String reason) {
            try (var scope = Context.current().with(OUTCOME, reason).makeCurrent()) { value.cancel(); }
        }
        Scope makeCurrent() { return Context.current().with(STATE, this).makeCurrent(); }
    }

    static void recordUsage(Map<String, ?> usage) {
        State state = Context.current().get(STATE);
        if (state != null && usage != null) state.usage.set(Map.copyOf(usage));
    }

    static Flow.Publisher<StreamingEventKind> wrap(Flow.Publisher<StreamingEventKind> upstream,
            Observability observe, AgentCard card, MessageSendParams request, State state) {
        Object extension = request != null && request.message() != null && request.message().metadata() != null
                ? request.message().metadata().get("demo.extension.name") : null;
        return downstream -> upstream.subscribe(new Flow.Subscriber<>() {
            private final AtomicReference<EventKind> last = new AtomicReference<>();
            private final AtomicBoolean terminated = new AtomicBoolean();
            @Override public void onSubscribe(Flow.Subscription subscription) {
                Flow.Subscription managed = new Flow.Subscription() {
                    @Override public void request(long n) { subscription.request(n); }
                    @Override public void cancel() {
                        if (!terminated.compareAndSet(false, true)) return;
                        try (var reason = cancellation();
                             var scope = A2AStreamCancellation.makeCurrent(extension instanceof String name ? name : null)) {
                            subscription.cancel();
                        }
                    }
                };
                state.bind(managed);
                downstream.onSubscribe(managed);
            }
            @Override public void onNext(StreamingEventKind value) {
                if (terminated.get()) return;
                if (value instanceof EventKind event) {
                    last.set(event);
                    RestorationStreams.linkSource(event);
                    Map<String, Object> attrs = new LinkedHashMap<>(A2AObservationAttributes.streamingEvent(card, request, event));
                    if (extension instanceof String name && !name.isBlank()) attrs.put("extension.name", name);
                    observe.enrichA2ASpan(Span.current(), "SendStreamingMessage-event", attrs);
                }
                downstream.onNext(value);
            }
            @Override public void onError(Throwable error) {
                if (!terminated.compareAndSet(false, true)) return;
                Map<String, Object> attrs = new LinkedHashMap<>();
                attrs.putAll(state.usage.get());
                if (extension instanceof String name && !name.isBlank()) attrs.put("extension.name", name);
                attrs.put("operation.name", "SendStreamingMessage");
                attrs.put("error.type", error.getClass().getName());
                observe.enrichA2ASpan(Span.current(), "SendStreamingMessage-end", attrs);
                downstream.onError(error);
            }
            @Override public void onComplete() {
                if (!terminated.compareAndSet(false, true)) return;
                Map<String, Object> attrs = new LinkedHashMap<>();
                attrs.putAll(state.usage.get());
                if (extension instanceof String name && !name.isBlank()) attrs.put("extension.name", name);
                attrs.put("operation.name", "SendStreamingMessage");
                if (last.get() != null) attrs.put("response", A2AObservationAttributes.response(last.get()));
                observe.enrichA2ASpan(Span.current(), "SendStreamingMessage-end", attrs);
                downstream.onComplete();
            }
        });
    }
}
