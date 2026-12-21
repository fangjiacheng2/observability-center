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

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import dev.openan.workflow.engine.model.Workflow;
import java.io.InputStream;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class ScenarioDefinitionTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    @Test
    void diagnosisAndRestorationUseTheOriginalPsopStepsInSeparatePhases() throws Exception {
        Workflow diagnosis = LayeredTransportWorkflow.loadPhase(LayeredTransportWorkflow.Phase.DIAGNOSIS, "West-GD NETSpirit");
        Workflow restoration = LayeredTransportWorkflow.loadPhase(LayeredTransportWorkflow.Phase.RESTORATION, "West-GD NETSpirit");
        assertEquals(List.of("数据关联", "检索网络智能体", "双侧根因定位", "根因总结"),
                diagnosis.getSteps().stream().map(step -> step.getName()).toList());
        assertEquals("授权校验", restoration.getSteps().get(0).getName());
        assertEquals(8, restoration.getSteps().size());
        assertTrue(restoration.getSteps().stream().anyMatch(step -> step.getName().equals("抢通方案上报")));
        assertTrue(restoration.getSteps().stream().anyMatch(step -> step.getName().equals("抢通结果上报")));
    }

    @Test
    void selectedOmcPlaceholderResolvesToTheSelectedAgentForFullAndRestorationWorkflows() throws Exception {
        for (var phase : new LayeredTransportWorkflow.Phase[] {null, LayeredTransportWorkflow.Phase.RESTORATION}) {
            Workflow workflow = LayeredTransportWorkflow.loadPhase(phase, "East-GD NETSpirit");
            for (String stepName : List.of("授权校验", "动网操作授权", "抢通执行")) {
                var step = workflow.getSteps().stream().filter(s -> s.getName().equals(stepName)).findFirst().orElseThrow();
                assertEquals("East-GD NETSpirit", step.getSubtasks().get(0).getAgent());
            }
            assertTrue(workflow.getSteps().stream().flatMap(s -> s.getSubtasks().stream())
                    .noneMatch(task -> "Selected OMC Agent".equals(task.getAgent())));
        }
    }

    @Test
    void loadsThePr39LayeredScenarioResources() throws Exception {
        Workflow full = load("/scenario/psop_Complaint_Handling.json");
        Workflow waimo = load("/scenario/psop_Complaint_Handling_WAIMO.json");
        Workflow transport = load("/scenario/psop_Complaint_Handling_Transport.json");

        assertEquals("1d4c367d-9f0c-4400-85d2-caaf21ee37af", full.getId());
        assertEquals(16, full.getSteps().size());
        assertEquals("1d4c367d-9f0c-4400-85d2-caaf21ee37af-waimo", waimo.getId());
        assertEquals(7, waimo.getSteps().size());
        assertEquals("Transport Complaint Agent", waimo.getSteps().get(4).getSubtasks().get(0).getAgent());
        assertEquals("1d4c367d-9f0c-4400-85d2-caaf21ee37af-transport", transport.getId());
        assertEquals(12, transport.getSteps().size());
        assertEquals(2, transport.getSteps().get(2).getSubtasks().size());
        assertTrue(transport.getSteps().get(2).getSubtasks().stream()
                .allMatch(task -> task.getAgent().contains("NETSpirit")));
    }

    @Test
    void benchmarkScenariosKeepTheirOwnContextAndAutomation() throws Exception {
        assertEquals(4, load("/scenario/mobile-fault.json").getSteps().size());
        assertEquals(3, load("/scenario/broadband-assurance.json").getSteps().size());
        String previous = System.getProperty("demo.scenario");
        try {
            System.setProperty("demo.scenario", "mobile-fault");
            assertEquals("diagnose", Case2BusinessScenario.enrichInstruction("agent", "step1", "skill", "diagnose"));
            assertTrue(Case2BusinessScenario.businessAttributes("agent", "step1", "skill").isEmpty());
            ComplaintControlPoint control = new ComplaintControlPoint(null, "run");
            assertEquals(false, control.workflowAutomated(true).orElseThrow());
            assertEquals(false, control.stepAutomated("现场查询与维修指导", true).orElseThrow());
            assertEquals(true, control.stepAutomated("step1", true).orElseThrow());
            System.setProperty("demo.scenario", "broadband-assurance");
            assertEquals(true, control.workflowAutomated(true).orElseThrow());
        } finally {
            if (previous == null) System.clearProperty("demo.scenario");
            else System.setProperty("demo.scenario", previous);
        }
    }

    @Test
    void allRemainingBenchmarkDefinitionsLoad() throws Exception {
        List<String> scenarios = List.of("ig1501", "ig1501b", "ig1501c", "ig1502a", "ig1503a", "ig1503d",
                "ig1504a", "ig1504b", "ig1505g", "ig1521c", "ig1523a", "ig1523b", "ig1523d",
                "ig1523e", "ig1524b", "ig1525e", "ig1526a");
        var ids = new java.util.HashSet<String>();
        for (String scenario : scenarios) {
            Workflow workflow = load("/scenario/" + scenario + ".json");
            assertTrue(ids.add(workflow.getId()), scenario + " has a duplicate workflow ID");
            assertTrue(!workflow.getSteps().isEmpty(), scenario + " has no steps");
        }
        String previous = System.getProperty("demo.scenario");
        try {
            ComplaintControlPoint control = new ComplaintControlPoint(null, "run");
            for (String scenario : scenarios) {
                System.setProperty("demo.scenario", scenario);
                assertEquals(true, control.workflowAutomated(true).orElseThrow(), scenario);
                assertEquals(true, control.stepAutomated("step1", true).orElseThrow(), scenario);
                assertTrue(control.workflowAutomated(false).isEmpty(), scenario);
                assertTrue(control.stepAutomated("step1", false).isEmpty(), scenario);
            }
        } finally {
            if (previous == null) System.clearProperty("demo.scenario");
            else System.setProperty("demo.scenario", previous);
        }
    }

    @Test
    void benchmarkStepNamesAndTransitionsAreConsistent() throws Exception {
        List<String> scenarios = List.of("mobile-fault", "broadband-assurance", "ig1501", "ig1501b",
                "ig1501c", "ig1502a", "ig1503a", "ig1503d", "ig1504a", "ig1504b", "ig1505g",
                "ig1521c", "ig1523a", "ig1523b", "ig1523d", "ig1523e", "ig1524b", "ig1525e", "ig1526a");
        for (String scenario : scenarios) {
            try (InputStream input = getClass().getResourceAsStream("/scenario/" + scenario + ".json")) {
                var steps = JSON.readTree(input).path("steps");
                var names = new java.util.HashSet<String>();
                for (var step : steps) {
                    String name = step.path("name").asText();
                    assertTrue(!name.isBlank() && !name.matches("step[0-9]+[a-z]?"), scenario + ": " + name);
                    assertTrue(names.add(name), scenario + " has duplicate step " + name);
                }
                for (var step : steps) {
                    for (var next : step.path("next")) {
                        String target = next.path("step").asText();
                        assertTrue(target.equals("end") || names.contains(target), scenario + " has unknown target " + target);
                    }
                }
            }
        }
    }

    @Test
    void businessDelayTargetsThirtyMinutesAcrossSteps() throws Exception {
        assertEquals(890000, RoleMain.businessDelayMillis(load("/scenario/ig1523e.json"), "ig1523e"));
        assertEquals(590000, RoleMain.businessDelayMillis(load("/scenario/ig1503a.json"), "ig1503a"));
        assertEquals(247142, RoleMain.businessDelayMillis(load("/scenario/ig1504a.json"), "ig1504a"));
        assertEquals(95882, RoleMain.businessDelayMillis(load("/scenario/ig1504a.json"), "complaint"));
        assertEquals(5_800_000, ComplaintControlPoint.businessWaitMillis("mobile-fault", "现场查询与维修指导", 400_000, 5_400_000));
        assertEquals(400_000, ComplaintControlPoint.businessWaitMillis("mobile-fault", "step3", 400_000, 5_400_000));
        assertEquals(400_000, ComplaintControlPoint.businessWaitMillis("ig1504a", "step4", 400_000, 5_400_000));
        assertEquals(0, ComplaintControlPoint.businessWaitMillis("mobile-fault", "现场查询与维修指导", 0, 0));
    }

    private Workflow load(String resource) throws Exception {
        try (InputStream input = getClass().getResourceAsStream(resource)) {
            Map<String, Object> raw = JSON.readValue(input, new TypeReference<>() {
            });
            return Workflow.fromMap(raw);
        }
    }
}
