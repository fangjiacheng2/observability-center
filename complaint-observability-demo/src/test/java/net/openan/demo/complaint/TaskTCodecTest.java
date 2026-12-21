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

import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.assertEquals;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class TaskTCodecTest {
    @Test
    void simulatedUsageTracksEachModelCallAndInputSize() {
        List<List<Long>> usage = new ArrayList<>();
        StaticLlmClient client = new StaticLlmClient((input, output) -> usage.add(List.of(input, output)));
        Map<String, Object> schema = Map.of("properties", Map.of("passed", Map.of()));
        client.structured(List.of(Map.of("content", "投诉")), schema, null, null);
        client.structured(List.of(Map.of("content", "投诉诊断需要更多上下文")), schema, null, null);
        assertEquals(2, usage.size());
        assertTrue(usage.get(1).get(0) > usage.get(0).get(0));
        assertTrue(usage.get(0).get(1) > 0);
        assertEquals(usage.get(0).get(1), usage.get(1).get(1));
    }

    @Test
    void contentGenerationUsesConfiguredSimulatedDelay() {
        StaticLlmClient client = new StaticLlmClient((input, output) -> { }, 40);
        long started = System.nanoTime();
        var response = client.structured(List.of(Map.of("content", "demo")),
                Map.of("slotNames", List.of("任务对象")), null, null);
        assertTrue(java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) >= 35);
        assertTrue(response.content().contains("slots"));
        org.junit.jupiter.api.Assertions.assertThrows(IllegalArgumentException.class,
                () -> new StaticLlmClient((input, output) -> { }, -1));
    }

    @Test
    void deterministicLlmPassesClientGenerationAndServerValidation() {
        TaskTCodec codec = new TaskTCodec(Path.of("src/main/resources/a2at/demo.env"));
        String prompt = codec.encode("请诊断跨地市专线质差投诉").promptText();

        assertTrue(prompt.contains("电路编号：广汕VC-8526"));
        assertTrue(codec.validate(prompt).success());
    }

    @Test
    void usageIsScopedToEachPromptOperation() {
        TaskTCodec codec = new TaskTCodec(Path.of("src/main/resources/a2at/demo.env"));
        codec.beginUsage();
        String prompt = codec.encode("诊断企业专线").promptText();
        Map<String, Object> generation = codec.endUsage();
        assertTrue(((Number) generation.get("usage.input_tokens")).longValue() > 0);
        assertTrue(((Number) generation.get("usage.output_tokens")).longValue() > 0);
        codec.beginUsage();
        assertTrue(codec.validate(prompt).success());
        Map<String, Object> validation = codec.endUsage();
        assertTrue(((Number) validation.get("usage.input_tokens")).longValue() > 0);
        assertEquals(Map.of(), codec.endUsage());
    }

    @Test
    void negotiationAssessmentRecordsSimulatedUsage() {
        TaskTCodec codec = new TaskTCodec(Path.of("src/main/resources/a2at/demo.env"));
        codec.beginUsage();
        assertTrue(codec.assessNegotiation("请提供 VLAN"));
        Map<String, Object> usage = codec.endUsage();
        assertTrue(((Number) usage.get("usage.input_tokens")).longValue() > 0);
        assertTrue(((Number) usage.get("usage.output_tokens")).longValue() > 0);
        assertEquals(Map.of(), codec.endUsage());
    }

    @Test
    void observedRequestRetainsActualAplAndProtocolEnvelope() throws Exception {
        TaskTCodec codec = new TaskTCodec(Path.of("src/main/resources/a2at/demo.env"));
        var encoded = codec.encode("诊断企业专线");
        Map<String, Object> metadata = new java.util.LinkedHashMap<>(encoded.buildMetadataContent());
        metadata.put("demo.run_id", "internal-run");
        var message = org.a2aproject.sdk.spec.Message.builder().messageId("message-1")
                .role(org.a2aproject.sdk.spec.Message.Role.ROLE_USER)
                .parts(new org.a2aproject.sdk.spec.TextPart(encoded.promptText()))
                .metadata(metadata).extensions(List.of(encoded.extensionUri())).build();
        String request = A2AObservationAttributes.requestMessage(message);
        var attrs = A2AObservationAttributes.inbound("agent", "1", message);
        assertEquals(StaticLlmClient.estimateTokens(request), attrs.get("usage.input_tokens"));
        assertTrue(!attrs.containsKey("usage.output_tokens"));
        var tree = new com.fasterxml.jackson.databind.ObjectMapper().readTree(request).path("message");
        assertEquals("message-1", tree.path("messageId").asText());
        assertTrue(tree.path("metadata").has(encoded.extensionUri()));
        assertTrue(request.contains("任务类型"));
        assertTrue(!request.contains("internal-run"));
        assertTrue(request.length() <= 2048, "SDK must not truncate the demo request JSON");
    }

    @Test
    void regionalTaskAplUsesTheActualTargetRegion() {
        TaskTCodec codec = new TaskTCodec(Path.of("src/main/resources/a2at/demo.env"));
        String east = codec.encodeForSkill("Regional Diagnosis", "诊断区域=粤东；接入端口=P10004-D01-1-1-ETH.353").promptText();
        String west = codec.encodeForSkill("Regional Diagnosis", "诊断区域=粤西；接入端口=P10003-C01-1-1-ETH").promptText();
        assertTrue(east.contains(Case2BusinessScenario.EAST_PORT));
        assertTrue(east.contains("粤东"));
        assertTrue(west.contains(Case2BusinessScenario.WEST_PORT));
        assertTrue(west.contains("粤西"));
    }
}
