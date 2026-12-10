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

import java.util.LinkedHashMap;
import java.util.Map;

/** Fixed Case 2 business context and deterministic responses shared by every demo transport. */
final class Case2BusinessScenario {
    static final String WORK_ORDER_ID = "WO-20261028-5829";
    static final String DIAGNOSIS_TASK_ID = "331d37d4-81e9-4f9e-892b-698df62cc4ea";
    static final String CIRCUIT_ID = "广汕VC-8526";
    static final String PRODUCT_ID = "30122075634";
    static final String FAILURE_TIME = "2026-10-28T10:20:08";
    static final String COMPLAINT_TYPE = "专线质差";
    static final String WEST_PORT = "P10003-C01-1-1-ETH";
    static final String EAST_PORT = "P10004-D01-1-1-ETH.353";
    static final String WEST_PORT_WITH_CVLAN = WEST_PORT + " (cvlan=409)";

    private Case2BusinessScenario() {
    }

    static String enrichInstruction(String agentName, String step, String skill, String instruction) {
        if (!System.getProperty("demo.scenario", "complaint").equals("complaint")) return instruction;
        step = step == null ? "" : step;
        skill = skill == null ? "" : skill;
        StringBuilder text = new StringBuilder(instruction == null ? "" : instruction.strip());
        text.append("\n\nCase 2 固定业务上下文：工单=").append(WORK_ORDER_ID)
                .append("；电路=").append(CIRCUIT_ID)
                .append("；产品=").append(PRODUCT_ID)
                .append("；投诉类型=").append(COMPLAINT_TYPE)
                .append("；发生时间=").append(FAILURE_TIME)
                .append("；投诉城市=广州。");

        if ("Leased-Line Complaint Diagnosis".equals(skill)) {
            text.append("\n任务目标=诊断企业专线网络侧故障根因并返回修复建议；A端=")
                    .append(WEST_PORT)
                    .append("；Z端=").append(EAST_PORT).append("。");
        } else if ("双侧根因定位".equals(step) || "Regional Diagnosis".equals(skill)) {
            if (isEast(agentName)) {
                text.append("\n诊断区域=粤东；接入端口=").append(EAST_PORT)
                        .append("；告警区域=GD-NMS。请返回诊断结果、故障根因和修复建议。");
            } else {
                text.append("\n诊断区域=粤西；接入端口=").append(WEST_PORT)
                        .append("；告警区域=GX-NMS。端口下存在多个业务接入口，请先协商确认具体 cvlan，再继续根因定位。");
            }
        } else if ("Root Cause Summarization".equals(skill)) {
            text.append("\n汇总结果：").append(rootCauseSummary());
        } else if (skill.contains("Authorization")) {
            text.append("\n授权操作=新增动网操作授权；业务场景=业务投诉诊断；处置类型=业务抢通；")
                    .append("操作名称=隧道调优；有效期=2026-10-28T12:00:00Z 至 2030-10-28T12:00:00Z。");
        } else if ("Restoration Plan Notification".equals(skill)) {
            text.append("\n通知内容：").append(restorationPlan());
        } else if ("Restoration Notification".equals(skill)) {
            text.append("\n通知内容：").append(restorationResult());
        } else if ("抢通执行".equals(step) || "Regional Restoration".equals(skill)) {
            text.append("\n执行对象=").append(WEST_PORT_WITH_CVLAN)
                    .append("；执行操作=PROTECT_PATH_FAULT 场景下的隧道调优；必须保留调优前后状态和 SLA 指标。");
        } else if ("修复验证".equals(step) || skill.contains("SLA Verification")) {
            text.append("\n验证电路=").append(CIRCUIT_ID)
                    .append("；修复后的保护隧道状态应为 up，时延 5ms，丢包率 0.01%。");
        } else if ("Restoration Result Reply".equals(skill)) {
            text.append("\n通知内容：专线业务已经完成抢通修复，经过验证业务的SLA已经恢复正常。");
        }
        return text.toString();
    }

    static Map<String, Object> businessAttributes(String agentName, String step, String skill) {
        if (!System.getProperty("demo.scenario", "complaint").equals("complaint")) return Map.of();
        step = step == null ? "" : step;
        skill = skill == null ? "" : skill;
        Map<String, Object> attributes = new LinkedHashMap<>();
        attributes.put("business.case", "case-2");
        attributes.put("business.work_order_id", WORK_ORDER_ID);
        attributes.put("business.circuit_id", CIRCUIT_ID);
        attributes.put("business.product_id", PRODUCT_ID);
        attributes.put("business.complaint_type", COMPLAINT_TYPE);
        attributes.put("business.failure_time", FAILURE_TIME);
        attributes.put("business.city", "广州");

        if (isEast(agentName)) {
            attributes.put("business.region", "粤东");
            attributes.put("network.access_port", EAST_PORT);
            attributes.put("network.access_port.name", EAST_PORT);
        } else if (isWest(agentName) || step.contains("授权") || step.contains("抢通")) {
            attributes.put("business.region", "粤西");
            boolean cvlanConfirmed = !"双侧根因定位".equals(step);
            attributes.put("network.access_port", cvlanConfirmed ? WEST_PORT_WITH_CVLAN : WEST_PORT);
            if (cvlanConfirmed) {
                attributes.put("network.access_vlan", 409);
                attributes.put("network.access_port.name", WEST_PORT + ".409");
            } else {
                attributes.put("network.access_port.name", WEST_PORT);
            }
        }
        if (skill.contains("Authorization") || step.contains("授权")) {
            attributes.put("network.operation", "隧道调优");
        } else if (skill.contains("Restoration") || step.contains("抢通")) {
            attributes.put("network.operation", "PROTECT_PATH_FAULT 隧道调优");
        }

        String messageIndex = messageIndex(agentName, step, skill);
        if (messageIndex != null) {
            attributes.put("story.message.index", messageIndex);
            attributes.put("story.message.transport", isProtocolMessage(agentName, step, skill)
                    ? "a2a"
                    : "local-fixture");
        }
        String eventId = businessEventId(skill);
        if (eventId != null) {
            attributes.put("business.event.id", eventId);
        }
        return attributes;
    }

    static String responseFor(String agentName, String step, String skill) {
        if ("Information Negotiation".equals(skill) && isTransport(agentName)) {
            return "cvlan=409; subinterface=GigabitEthernet0/0/1.409";
        }
        if (("双侧根因定位".equals(step) || "Regional Diagnosis".equals(skill)) && isEast(agentName)) {
            return "诊断结果：未发现业务质差；接入端口名称：" + EAST_PORT;
        }
        if (("双侧根因定位".equals(step) || "Regional Diagnosis".equals(skill)) && isWest(agentName)) {
            return westDiagnosis();
        }
        if ("Leased-Line Complaint Diagnosis".equals(skill)) {
            return rootCauseSummary();
        }
        if ("Root Cause Summarization".equals(skill)) {
            return isWaimo(agentName)
                    ? "已接收诊断摘要，工单 " + WORK_ORDER_ID + " 进入授权与抢通处置。"
                    : rootCauseSummary();
        }
        if ("Network Operation Authorization".equals(skill)) {
            return "授权预校验：尚无隧道调优授权策略，需要向粤西SPN网络智能申请新增授权策略。";
        }
        if ("Network Operation Authorization Request".equals(skill)) {
            return "授权操作执行结果：成功；授权策略标识：495c2341-5868-45e3-9305-38a2a300f88e；"
                    + "业务场景：业务投诉诊断；处置类型：业务抢通；操作名称：隧道调优；"
                    + "有效期：2026-10-28T12:00:00Z 至 2030-10-28T12:00:00Z。";
        }
        if ("Restoration Plan Notification".equals(skill)) {
            return isWaimo(agentName)
                    ? "已收到并登记抢通方案，工单 " + WORK_ORDER_ID + " 持续跟踪执行结果。"
                    : restorationPlan();
        }
        if ("抢通执行".equals(step) || "Regional Restoration".equals(skill)) {
            return restorationResult();
        }
        if ("Restoration Notification".equals(skill)) {
            return isWaimo(agentName)
                    ? "已收到并登记抢通执行结果，工单 " + WORK_ORDER_ID + " 继续进行 SLA 验证。"
                    : restorationResult();
        }
        if ("Service SLA Verification".equals(skill)) {
            return "SLA验证通过：电路 " + CIRCUIT_ID
                    + " 已恢复正常；保护隧道状态 up，时延 5ms，丢包率 0.01%。";
        }
        if ("Restoration Result Reply".equals(skill)) {
            return "已收到 SLA 恢复结果，工单 " + WORK_ORDER_ID + " 完成投诉闭环。";
        }
        if ("Repair Failure Notification".equals(skill)) {
            return "抢通处置失败：授权未通过或执行结果异常；请WAIMO安排人工修复并跟踪处理结果。";
        }
        if ("Agent Card Search".equals(skill)) {
            return isWaimo(agentName)
                    ? "检索命中：传输投诉处理智能体（传输工作台），技能：任务规划 / 并行调度 / 综合研判。"
                    : "检索命中：粤东SPN网络智能、粤西SPN网络智能，技能：专线故障定位·抢通。";
        }
        return null;
    }

    static Map<String, Object> streamAttributes(String skill) {
        Map<String, Object> attributes = businessAttributes(
                "Transport Complaint Agent", "抢通结果上报", skill);
        boolean plan = "Restoration Plan Notification".equals(skill);
        attributes.put("story.message.index", plan ? "14" : "16");
        attributes.put("story.message.transport", "a2a-stream");
        attributes.put("story.forwarded_message.index", plan ? "13" : "15");
        attributes.put("story.forwarded_message.transport", "local-fixture");
        return attributes;
    }

    static Map<String, Object> diagnosisWebhookAttributes() {
        Map<String, Object> attributes = businessAttributes(
                "Transport Complaint Agent", "根因汇总", "Root Cause Summarization");
        attributes.put("story.message.index", "10");
        attributes.put("story.message.transport", "webhook-status-update");
        attributes.put("business.event.id", WORK_ORDER_ID + ":diagnosis-summary");
        return attributes;
    }

    static String responseMessageIndex(String agentName, String step, String skill) {
        if ("Information Negotiation".equals(skill) && isTransport(agentName)) {
            return "7";
        }
        if (("双侧根因定位".equals(step) || "Regional Diagnosis".equals(skill)) && isEast(agentName)) {
            return "8";
        }
        if (("双侧根因定位".equals(step) || "Regional Diagnosis".equals(skill)) && isWest(agentName)) {
            return "9";
        }
        if ("Network Operation Authorization Request".equals(skill) && isWest(agentName)) {
            return "12";
        }
        return null;
    }

    static String eventName(String skill) {
        return switch (skill) {
            case "Root Cause Summarization" -> "diagnosis.summary";
            case "Restoration Plan Notification" -> "restoration.plan.reported";
            case "Restoration Notification" -> "restoration.execution.reported";
            case "Restoration Result Reply" -> "sla.recovery.reported";
            default -> "complaint.task.completed";
        };
    }

    static String notificationTopic(String skill) {
        return switch (skill) {
            case "Restoration Plan Notification" -> "restoration-plan.reported";
            case "Restoration Notification" -> "restoration-result.reported";
            case "Restoration Result Reply" -> "sla-verification.reported";
            default -> "complaint.update";
        };
    }

    static String westDiagnosis() {
        return "接入端口名称：" + WEST_PORT_WITH_CVLAN + "。诊断结果：成功；光路隐患。"
                + "网元 NE-2002 端口 1-3(PORT-3) 至 NE-2001_NE-2003- 端口 1-3(PORT-3) "
                + "链路存在纤损：NE-2002 收光方向 0.226km、NE-2001_NE-2003- 收光方向 0.309km。"
                + "修复建议：确认诊断结果后执行隧道调优，并检查告警是否清除。";
    }

    static String rootCauseSummary() {
        return "跨城故障协同诊断汇总结果：粤西SPN网络智能端口收光弱光，发光正常，原因是光纤整体损耗大。";
    }

    static String restorationPlan() {
        return """
                业务抢通事件
                1. 业务抢通方案执行状态：未启动
                2. 投诉诊断任务流水号；%s
                3. OSS侧事件流水号；%s
                4. 接入端口名称；P10003-C01-1-1-ETH.409
                5. 是否已授权OMC自动抢通；是
                6. 业务抢通方案名称；隧道调优
                7. 业务抢通方案详情；
                    场景: PROTECT_PATH_FAULT; 抢通方案已就绪，已自动下发执行
                    调优前：
                    - 隧道1：NE-2001_NE-2003-_20260922 Tunnel2，源网元:NE-2003-，宿网元:NE-2001，主备类型：protect，状态：down，时延：28ms，丢包率：0.9%%
                      - 隧道路由列表：
                         - 链路0：NE-2003-_2-CPE-03 ETH-14(TO-NE-2002)-NE-2002_1-7(PORT-7)，源网元:NE-2003-，源端口：2-CPE-03 ETH-14(TO-NE-2002)，宿网元:NE-2002，宿端口：1-7(PORT-7)，时延：28ms
                         - 链路1：NE-2002_1-3(PORT-3)-NE-2001_1-3(PORT-3)，源网元:NE-2002，源端口：1-3(PORT-3)，宿网元:NE-2001，宿端口：1-3(PORT-3)，时延：28ms
                    - 隧道2：NE-2001_NE-2003-_20260922 Tunnel12，源网元:NE-2001，宿网元:NE-2003-，主备类型：protect，状态：down，时延：28ms，丢包率：0.9%%
                      - 隧道路由列表：
                         - 链路0：NE-2001_1-3(PORT-3)-NE-2002_1-3(PORT-3)，源网元:NE-2001，源端口：1-3(PORT-3)，宿网元:NE-2002，宿端口：1-3(PORT-3)，时延：28ms
                         - 链路1：NE-2002_1-7(PORT-7)-NE-2003-_2-CPE-03 ETH-14(TO-NE-2002)，源网元:NE-2002，源端口：1-7(PORT-7)，宿网元:NE-2003-，宿端口：2-CPE-03 ETH-14(TO-NE-2002)，时延：28ms
                    调优后：
                    - 隧道1：NE-2001_NE-2003-_20260922 Tunnel2，源网元:NE-2003-，宿网元:NE-2001，主备类型：protect，状态：up，时延：5ms，丢包率：0.01%%
                      - 隧道路由列表：
                         - 链路0：NE-2003-_2-CPE-03 ETH-13(TO-NE-2001)-NE-2001_1-7(PORT-7)，源网元:NE-2003-，源端口：2-CPE-03 ETH-13(TO-NE-2001)，宿网元:NE-2001，宿端口：1-7(PORT-7)，时延：5ms
                    - 隧道2：NE-2001_NE-2003-_20260922 Tunnel12，源网元:NE-2001，宿网元:NE-2003-，主备类型：protect，状态：up，时延：5ms，丢包率：0.01%%
                      - 隧道路由列表：
                         - 链路0：NE-2001_1-7(PORT-7)-NE-2003-_2-CPE-03 ETH-13(TO-NE-2001)，源网元:NE-2001，源端口：1-7(PORT-7)，宿网元:NE-2003-，宿端口：2-CPE-03 ETH-13(TO-NE-2001)，时延：5ms
                """.formatted(DIAGNOSIS_TASK_ID, WORK_ORDER_ID);
    }

    static String restorationResult() {
        return restorationPlan()
                .replace("业务抢通方案执行状态：未启动", "业务抢通方案执行状态：已结束")
                .replace(
                        "PROTECT_PATH_FAULT; 抢通方案已就绪，已自动下发执行",
                        "PROTECT_PATH_FAULT; 调优下发: 成功")
                + "8. 业务抢通方案执行结束时间；2026-10-28T10:47:05.000000000Z\n"
                + "9. 业务抢通方案执行结果：成功";
    }

    private static String messageIndex(String agentName, String step, String skill) {
        if ("Agent Card Search".equals(skill)) {
            return isWaimo(agentName) ? "1" : "3";
        }
        if ("Information Negotiation".equals(skill) && isWest(agentName)) {
            return "6";
        }
        if ("Leased-Line Complaint Diagnosis".equals(skill)) {
            return "2";
        }
        if ("双侧根因定位".equals(step) && isEast(agentName)) {
            return "4";
        }
        if ("双侧根因定位".equals(step) && isWest(agentName)) {
            return "5";
        }
        if ("Network Operation Authorization Request".equals(skill)) {
            return "11";
        }
        if ("Restoration Result Reply".equals(skill)) {
            return "17";
        }
        return null;
    }

    private static String businessEventId(String skill) {
        if ("Root Cause Summarization".equals(skill)) {
            return WORK_ORDER_ID + ":diagnosis-summary";
        }
        if ("Restoration Plan Notification".equals(skill)) {
            return WORK_ORDER_ID + ":restoration-plan";
        }
        if ("Restoration Notification".equals(skill)) {
            return WORK_ORDER_ID + ":restoration-result";
        }
        if ("Restoration Result Reply".equals(skill)) {
            return WORK_ORDER_ID + ":sla-recovery";
        }
        return null;
    }

    private static boolean isProtocolMessage(String agentName, String step, String skill) {
        if ("Agent Card Search".equals(skill)) {
            return false;
        }
        if ("Information Negotiation".equals(skill)) {
            return true;
        }
        return !isTransport(agentName) || "Leased-Line Complaint Diagnosis".equals(skill);
    }

    private static boolean isEast(String agentName) {
        return agentName != null && (agentName.contains("East") || agentName.contains("粤东"));
    }

    private static boolean isWest(String agentName) {
        return agentName != null && (agentName.contains("West") || agentName.contains("粤西")
                || agentName.contains("Selected OMC"));
    }

    private static boolean isWaimo(String agentName) {
        return agentName != null && agentName.contains("WAIMO");
    }

    private static boolean isTransport(String agentName) {
        return agentName != null && agentName.contains("Transport");
    }

}
