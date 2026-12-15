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

import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.metrics.BatchCallback;
import io.opentelemetry.api.metrics.DoubleGaugeBuilder;
import io.opentelemetry.api.metrics.DoubleHistogram;
import io.opentelemetry.api.metrics.DoubleHistogramBuilder;
import io.opentelemetry.api.metrics.LongCounterBuilder;
import io.opentelemetry.api.metrics.LongHistogramBuilder;
import io.opentelemetry.api.metrics.LongUpDownCounterBuilder;
import io.opentelemetry.api.metrics.Meter;
import io.opentelemetry.api.metrics.ObservableMeasurement;
import io.opentelemetry.context.Context;
import java.util.List;

/** Adds the server termination outcome to the official stream duration measurement. */
final class StreamMetricAdapter implements Meter {
    private static final String STREAM = "gen_ai.agent.a2a.streaming.duration";
    private static final AttributeKey<String> OUTCOME = AttributeKey.stringKey("a2a.stream.outcome");
    private static final AttributeKey<String> ERROR = AttributeKey.stringKey("error.type");
    private final Meter delegate;
    private final OfficialServerStream.State state;

    StreamMetricAdapter(Meter delegate, OfficialServerStream.State state) { this.delegate = delegate; this.state = state; }
    @Override public LongCounterBuilder counterBuilder(String name) { return delegate.counterBuilder(name); }
    @Override public LongUpDownCounterBuilder upDownCounterBuilder(String name) { return delegate.upDownCounterBuilder(name); }
    @Override public DoubleGaugeBuilder gaugeBuilder(String name) { return delegate.gaugeBuilder(name); }
    @Override public BatchCallback batchCallback(Runnable callback, ObservableMeasurement first, ObservableMeasurement... rest) {
        return delegate.batchCallback(callback, first, rest);
    }
    @Override public DoubleHistogramBuilder histogramBuilder(String name) {
        DoubleHistogramBuilder builder = delegate.histogramBuilder(name);
        if (!STREAM.equals(name)) return builder;
        return new DoubleHistogramBuilder() {
            @Override public DoubleHistogramBuilder setDescription(String value) { builder.setDescription(value); return this; }
            @Override public DoubleHistogramBuilder setUnit(String value) { builder.setUnit(value); return this; }
            @Override public DoubleHistogramBuilder setExplicitBucketBoundariesAdvice(List<Double> value) {
                builder.setExplicitBucketBoundariesAdvice(value); return this;
            }
            @Override public LongHistogramBuilder ofLongs() { return builder.ofLongs(); }
            @Override public DoubleHistogram build() {
                DoubleHistogram histogram = builder.build();
                return new DoubleHistogram() {
                    @Override public boolean isEnabled() { return histogram.isEnabled(); }
                    @Override public void record(double value) { record(value, Attributes.empty()); }
                    @Override public void record(double value, Attributes attrs) { record(value, attrs, Context.current()); }
                    @Override public void record(double value, Attributes attrs, Context context) {
                        String upstreamOutcome = OfficialServerStream.outcome();
                        if (upstreamOutcome == null) upstreamOutcome = attrs.get(ERROR) == null ? "completed" : "error";
                        final String upstream = upstreamOutcome;
                        java.util.function.Consumer<String> record = httpOutcome -> {
                            String outcome = httpOutcome == null || httpOutcome.equals("completed") ? upstream : httpOutcome;
                            var result = attrs.toBuilder().put(OUTCOME, outcome);
                            if (outcome.equals("timeout")) result.put(ERROR, "timeout");
                            histogram.record(value, result.build(), context);
                        };
                        if (state == null) record.accept(null); else state.metric(record);
                    }
                };
            }
        };
    }
}
