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

import java.util.Map;
import net.openan.observability.Observability;
import net.openan.observability.ObservationSpan;

/** Deterministic business-model simulation for regional diagnosis. */
final class AgentModel {
    private AgentModel() { }

    static String diagnose(Observability observe, ObservationSpan span, String agent, String prompt, String diagnosis) {
        Map<String, Object> dimensions = Map.of(
                "gen_ai.agent.name", agent,
                "gen_ai.operation.name", "chat",
                "gen_ai.provider.name", "demo.mock",
                "gen_ai.request.model", "demo-agent-model",
                "gen_ai.token.modality", "text");
        long input = StaticLlmClient.estimateTokens(prompt);
        long output = StaticLlmClient.estimateTokens(diagnosis);
        observe.metric("gen_ai.client.inference.usage.input_tokens", input, dimensions, span);
        observe.metric("gen_ai.client.inference.usage.output_tokens", output, dimensions, span);
        return diagnosis;
    }
}
