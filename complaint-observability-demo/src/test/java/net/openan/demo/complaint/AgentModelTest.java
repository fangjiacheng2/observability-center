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
 *    distributed under the License is distributed on an AS IS BASIS, WITHOUT
 *    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
 *    License for the specific language governing permissions and limitations
 *    under the License.
 */

package net.openan.demo.complaint;

import static org.junit.jupiter.api.Assertions.assertEquals;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.sdk.OpenTelemetrySdk;
import io.opentelemetry.sdk.metrics.SdkMeterProvider;
import io.opentelemetry.sdk.testing.exporter.InMemoryMetricReader;
import net.openan.observability.Observability;
import org.junit.jupiter.api.Test;

class AgentModelTest {
    @Test void regionalDiagnosisRecordsBusinessModelUsage() throws Exception {
        var reader = InMemoryMetricReader.create();
        try (var sdk = OpenTelemetrySdk.builder().setMeterProvider(
                SdkMeterProvider.builder().registerMetricReader(reader).build()).build()) {
            var constructor = Observability.class.getDeclaredConstructor(io.opentelemetry.api.OpenTelemetry.class);
            constructor.setAccessible(true);
            var observe = constructor.newInstance(sdk);
            String prompt = "请诊断网络故障";
            String diagnosis = "光路异常";
            assertEquals(diagnosis, AgentModel.diagnose(observe, null, "East-GD NETSpirit", prompt, diagnosis));
            for (String direction : new String[] {"input", "output"}) {
                var metric = reader.collectAllMetrics().stream()
                        .filter(m -> m.getName().equals("gen_ai.client.inference.usage." + direction + "_tokens"))
                        .findFirst().orElseThrow();
                var point = metric.getLongSumData().getPoints().iterator().next();
                assertEquals(StaticLlmClient.estimateTokens(direction.equals("input") ? prompt : diagnosis), point.getValue());
                assertEquals("East-GD NETSpirit", point.getAttributes().get(AttributeKey.stringKey("gen_ai.agent.name")));
                assertEquals("demo-agent-model", point.getAttributes().get(AttributeKey.stringKey("gen_ai.request.model")));
            }
        }
    }
}
