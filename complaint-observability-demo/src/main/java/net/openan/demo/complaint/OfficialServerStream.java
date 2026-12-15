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
    private OfficialServerStream() { }

    static final class State {
        private final AtomicReference<Map<String, ?>> usage = new AtomicReference<>(Map.of());
        Scope makeCurrent() { return Context.current().with(STATE, this).makeCurrent(); }
    }

    static void recordUsage(Map<String, ?> usage) {
        State state = Context.current().get(STATE);
        if (state != null && usage != null) state.usage.set(Map.copyOf(usage));
    }

    static Flow.Publisher<StreamingEventKind> wrap(Flow.Publisher<StreamingEventKind> upstream,
            Observability observe, AgentCard card, MessageSendParams request, State state) {
        return downstream -> upstream.subscribe(new Flow.Subscriber<>() {
            private final AtomicReference<EventKind> last = new AtomicReference<>();
            private final AtomicBoolean terminated = new AtomicBoolean();
            @Override public void onSubscribe(Flow.Subscription subscription) {
                downstream.onSubscribe(new Flow.Subscription() {
                    @Override public void request(long n) { subscription.request(n); }
                    @Override public void cancel() {
                        if (!terminated.compareAndSet(false, true)) return;
                        try (var scope = A2AStreamCancellation.makeCurrent()) { subscription.cancel(); }
                    }
                });
            }
            @Override public void onNext(StreamingEventKind value) {
                if (terminated.get()) return;
                if (value instanceof EventKind event) {
                    last.set(event);
                    RestorationStreams.linkSource(event);
                    observe.enrichA2ASpan(Span.current(), "SendStreamingMessage-event",
                            A2AObservationAttributes.streamingEvent(card, request, event));
                }
                downstream.onNext(value);
            }
            @Override public void onError(Throwable error) {
                if (!terminated.compareAndSet(false, true)) return;
                Map<String, Object> attrs = new LinkedHashMap<>();
                attrs.putAll(state.usage.get());
                attrs.put("operation.name", "SendStreamingMessage");
                attrs.put("error.type", error.getClass().getName());
                observe.enrichA2ASpan(Span.current(), "SendStreamingMessage-end", attrs);
                downstream.onError(error);
            }
            @Override public void onComplete() {
                if (!terminated.compareAndSet(false, true)) return;
                Map<String, Object> attrs = new LinkedHashMap<>();
                attrs.putAll(state.usage.get());
                attrs.put("operation.name", "SendStreamingMessage");
                if (last.get() != null) attrs.put("response", A2AObservationAttributes.response(last.get()));
                observe.enrichA2ASpan(Span.current(), "SendStreamingMessage-end", attrs);
                downstream.onComplete();
            }
        });
    }
}
