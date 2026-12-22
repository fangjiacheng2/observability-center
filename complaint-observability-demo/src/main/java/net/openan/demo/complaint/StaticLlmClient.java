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

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.BiConsumer;
import net.openan.a2at.sdk.llm.LLMClient;
import net.openan.a2at.sdk.llm.LLMResponse;

/**
 * Deterministic LLM seam for the demo. It keeps Task-T prompt generation and validation inside the
 * SDK while making the demo independent of an external model endpoint.
 */
final class StaticLlmClient implements LLMClient {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final BiConsumer<Long, Long> usageRecorder;
    private final long generationDelayMillis;

    StaticLlmClient() {
        this((input, output) -> { });
    }

    StaticLlmClient(BiConsumer<Long, Long> usageRecorder) {
        this(usageRecorder, configuredDelay());
    }

    StaticLlmClient(BiConsumer<Long, Long> usageRecorder, long generationDelayMillis) {
        if (generationDelayMillis < 0 || generationDelayMillis > 30000) {
            throw new IllegalArgumentException("DEMO_LLM_DELAY_MS must be between 0 and 30000");
        }
        this.usageRecorder = usageRecorder;
        this.generationDelayMillis = generationDelayMillis;
    }

    private static long configuredDelay() {
        String value = System.getenv("DEMO_LLM_DELAY_MS");
        if (value == null || value.isBlank()) value = System.getProperty("demo.llm.delay.ms", "0");
        try {
            return Long.parseLong(value);
        } catch (NumberFormatException error) {
            throw new IllegalArgumentException("DEMO_LLM_DELAY_MS must be an integer", error);
        }
    }

    @Override
    public LLMResponse structured(
            List<Map<String, String>> messages,
            Map<String, Object> jsonSchema,
            Double temperature,
            Integer maxTokens) {
        // Simulate content generation; validation and matching remain lightweight mock calls.
        if (jsonSchema.containsKey("slotNames") && generationDelayMillis > 0) {
            try {
                Thread.sleep(generationDelayMillis);
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("Simulated LLM call interrupted", error);
            }
        }
        String result = response(jsonSchema, messages);
        try {
            long input = estimateTokens(JSON.writeValueAsString(messages))
                    + estimateTokens(JSON.writeValueAsString(jsonSchema));
            long output = estimateTokens(result);
            usageRecorder.accept(input, output);
            return new LLMResponse(result, "demo-static-model", Map.of(
                    "prompt_tokens", Math.toIntExact(input), "completion_tokens", Math.toIntExact(output)), Map.of("usagePresent", true));
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Cannot estimate simulated model usage", error);
        }
    }

    // A reproducible approximation, not a model tokenizer or billed usage.
    static long estimateTokens(String text) {
        long[] counts = text.codePoints().collect(() -> new long[2], (a, cp) -> {
            if (Character.UnicodeScript.of(cp) == Character.UnicodeScript.HAN) a[0]++;
            else a[1]++;
        }, (a, b) -> { a[0] += b[0]; a[1] += b[1]; });
        return Math.max(1, counts[0] + (counts[1] + 3) / 4);
    }

    private static String response(Map<String, Object> schema, List<Map<String, String>> messages) {
        if (schema.containsKey("slotNames")) {
            return slots(schema, messages);
        }
        if (hasProperty(schema, "passed") || hasProperty(schema, "errors")) {
            return "{\"passed\":true,\"errors\":[]}";
        }
        return "{\"matched\":true,\"scenario_code\":\"private-line-complaint\",\"error_message\":null}";
    }

    @SuppressWarnings("unchecked")
    private static boolean hasProperty(Map<String, Object> schema, String name) {
        Object properties = schema.get("properties");
        return properties instanceof Map<?, ?> propertyMap && propertyMap.containsKey(name);
    }

    /** token-spike case：任务上下文重复注入的倍数（模拟上下文堆积异常——token 激增的典型
     *  真实成因）。正常文本约 120 个汉字；repeat=100 时单条约 1.2 万字，随 Task-T 的
     *  prompt 组装/消息传递传导（实测每增加 1 个 repeat，run 级 token 总账约 +770），
     *  run 总量（trace 账 + metric 账）达到基线（约 2.3 万）的 4~5 倍，用于异常识别资源
     *  基线检测（mean × K）的正样本。demo.context.repeat 系统属性可覆盖默认值。
     *  上限警告：repeat≈400（单条 48KB）会击穿 A2A 层导致诊断步骤失败（2026-12-21
     *  实测），repeat=100（单条 12KB）实测正常。 */
    private static final int TOKEN_SPIKE_CONTEXT_REPEAT = Integer.getInteger("demo.context.repeat", 100);

    /** demo.case=token-spike 时把文本重复 N 次；其余 case 原样返回。 */
    private static String spike(String text) {
        if (!"token-spike".equals(System.getProperty("demo.case", "success"))) return text;
        StringBuilder repeated = new StringBuilder(text.length() * TOKEN_SPIKE_CONTEXT_REPEAT);
        for (int i = 0; i < TOKEN_SPIKE_CONTEXT_REPEAT; i++) repeated.append(text);
        return repeated.toString();
    }

    private static String slots(Map<String, Object> schema, List<Map<String, String>> messages) {
        Map<String, Object> values = new LinkedHashMap<>();
        String instruction = messages.toString();
        Object rawNames = schema.get("slotNames");
        if (rawNames instanceof List<?> names) {
            for (Object rawName : names) {
                String name = String.valueOf(rawName);
                values.put(name, valueFor(name, instruction));
            }
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("slots", values);
        result.put("slot_errors", List.of());
        try {
            return JSON.writeValueAsString(result);
        } catch (JsonProcessingException error) {
            throw new IllegalStateException("Cannot serialize deterministic Task-T response", error);
        }
    }

    private static String valueFor(String name, String instruction) {
        if (name.contains("任务对象")) {
            if (instruction.contains("诊断区域=粤东")) return "接入端口名称：" + Case2BusinessScenario.EAST_PORT;
            if (instruction.contains("诊断区域=粤西")) return "接入端口名称：" + Case2BusinessScenario.WEST_PORT;
            return ComplaintTaskSemantics.CIRCUIT;
        }
        if (name.contains("任务上下文")) {
            if (instruction.contains("诊断区域=粤东")) return spike("投诉分类：专线质差；问题发生时间：2026-10-28T10:20:08；OSS侧事件流水号：WO-20261028-5829；投诉详情：专线质差；片区：粤东；告警区域：GD-NMS。");
            if (instruction.contains("诊断区域=粤西")) return spike("投诉分类：专线质差；问题发生时间：2026-10-28T10:20:08；OSS侧事件流水号：WO-20261028-5829；投诉详情：专线质差；片区：粤西；告警区域：GX-NMS。");
            return spike("故障发生时间：2026-10-28 10:20:08；故障现象：专线质差；"
                    + "投诉工单编号：WO-20261028-5829；投诉所在城市：广州。");
        }
        return "demo-value";
    }
}
