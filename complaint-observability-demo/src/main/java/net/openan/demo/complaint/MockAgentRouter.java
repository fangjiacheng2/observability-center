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

import dev.openan.workflow.engine.client.WorkflowEngineClient;
import dev.openan.workflow.engine.model.MessageContent;
import dev.openan.workflow.engine.model.ReceivedMessage;
import dev.openan.workflow.engine.model.SendMessageResult;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.TimeUnit;
import net.openan.a2at.sdk.core.model.MetadataContent;
import net.openan.a2at.sdk.negotiation.runtime.helper.NegotiationPayloadMapper;
import net.openan.a2at.sdk.server.model.PromptComplianceResult;
import net.openan.observability.LogSeverity;
import net.openan.observability.Observability;
import net.openan.observability.ObservationSpan;
import net.openan.observability.SignalKind;
import net.openan.observability.a2a.ObservedRequestHandler;
import org.a2aproject.sdk.spec.TextPart;

/** Routes workflow messages to deterministic MockAgent roles and records their execution. */
final class MockAgentRouter {
    void startRestorationStream(String runId, org.a2aproject.sdk.server.tasks.AgentEmitter emitter) {
        RestorationStreams.register(runId, emitter, observe);
    }
    void sendDiagnosisCallback(Map<String, Object> metadata, SendMessageResult result,
            String agentName, String agentVersion, String originatingOperation) throws java.io.IOException {
        String base = System.getProperty("demo.waimo.url", "http://127.0.0.1:9104");
        String url = System.getProperty("demo.diagnosis.webhook", base + "/callbacks/diagnosis");
        Object extension = metadata.get("demo.extension.name");
        new DiagnosisWebhookSender(java.net.URI.create(url), observe, agentName, agentVersion, originatingOperation,
                extension instanceof String name ? name : null).send(new DiagnosisCallbacks.Result(
                String.valueOf(metadata.get("demo.run_id")), String.valueOf(metadata.get("demo.task_id")),
                result.getFailureCode() == null, result.getText() == null ? "" : result.getText(),
                String.valueOf(metadata.get("demo.a2a_task_id")), String.valueOf(metadata.get("demo.a2a_context_id"))));
    }
    private final String caseName;
    private final Observability observe;
    private final TaskTCodec taskT;
    private final WorkflowEngineClient regionalClient;
    private final TraceParentRegistry traceParents;
    private final LayeredTransportWorkflow transportWorkflow;
    private final ConcurrentLinkedQueue<Map<String, Object>> records = new ConcurrentLinkedQueue<>();

    Observability observability() { return observe; }

    MockAgentRouter(String caseName, Observability observe, TaskTCodec taskT) {
        this(caseName, observe, taskT, null, null);
    }

    MockAgentRouter(
            String caseName,
            Observability observe,
            TaskTCodec taskT,
            WorkflowEngineClient regionalClient) {
        this(caseName, observe, taskT, regionalClient, null);
    }

    MockAgentRouter(
            String caseName,
            Observability observe,
            TaskTCodec taskT,
            WorkflowEngineClient regionalClient,
            TraceParentRegistry traceParents) {
        this(caseName, observe, taskT, regionalClient, traceParents, null);
    }

    MockAgentRouter(
            String caseName,
            Observability observe,
            TaskTCodec taskT,
            WorkflowEngineClient regionalClient,
            TraceParentRegistry traceParents,
            LayeredTransportWorkflow transportWorkflow) {
        this.caseName = caseName;
        this.observe = observe;
        this.taskT = taskT;
        this.regionalClient = regionalClient;
        this.traceParents = traceParents;
        this.transportWorkflow = transportWorkflow;
    }

    SendMessageResult dispatch(String agentName, MessageContent content) {
        return dispatch(agentName, content, null);
    }

  SendMessageResult dispatch(
      String agentName, MessageContent content, ObservationSpan traceParent) {
        Map<String, Object> metadata = content.metadata();
        String step = String.valueOf(metadata.getOrDefault("demo.step", "unknown"));
        String skill = String.valueOf(metadata.getOrDefault("demo.skill", "unknown"));
        String runId = String.valueOf(metadata.getOrDefault("demo.run_id", "unknown"));
        long started = System.nanoTime();
    Map<String, Object> attributes = taskAttributes(agentName, metadata);
    Map<String, Object> clientAttributes = new LinkedHashMap<>(attributes);
    clientAttributes.remove("gen_ai.agent.name");
    ObservationSpan client =
        traceParent == null
                ? observe.trace("SendMessage", SignalKind.CLIENT, clientAttributes)
                : observe.trace("SendMessage", SignalKind.CLIENT, clientAttributes, traceParent);
        try (client) {
      try (ObservationSpan server =
          observe.trace("SendMessage", SignalKind.SERVER, attributes, client)) {
        SendMessageResult result =
            dispatchOnServer(
                agentName, content, step, skill, runId, started, metadata, attributes, server);
        client.attributes(Map.of("response", A2AObservationAttributes.response(result)));
        if (result.getFailureCode() == null) client.ok();
        else client.error();
        return result;
      }
    }
  }

  SendMessageResult dispatchInbound(
      String agentName, MessageContent content, Map<String, Object> protocolAttributes) {
    Map<String, Object> metadata = content.metadata();
    String step = String.valueOf(metadata.getOrDefault("demo.step", "unknown"));
    String skill = String.valueOf(metadata.getOrDefault("demo.skill", "unknown"));
    String runId = String.valueOf(metadata.getOrDefault("demo.run_id", "unknown"));
    long started = System.nanoTime();
    Map<String, Object> attributes = new LinkedHashMap<>(taskAttributes(agentName, metadata));
    attributes.putAll(protocolAttributes);
    String operation = "Leased-Line Complaint Restoration".equals(skill) ? "SendStreamingMessage" : "SendMessage";
    attributes.put("operation.name", operation);
    ObservationSpan activeServer = ObservedRequestHandler.currentServerSpan();
    boolean adapterManaged = activeServer != null;
    try (ObservationSpan ownedServer = adapterManaged ? null : observe.trace(operation, SignalKind.SERVER, attributes)) {
      ObservationSpan server = adapterManaged ? activeServer : ownedServer;
      if (adapterManaged) server.attributes(attributes);
      if ("SendStreamingMessage".equals(operation)) RestorationStreams.setParent(runId, server, attributes, adapterManaged);
      Object requestBody = protocolAttributes.get("request");
      if (requestBody instanceof String requestJson) {
        observe.log("message", LogSeverity.INFO, requestJson, messageAttributes(metadata, skill, step), server);
      }
      SendMessageResult result = dispatchOnServer(
          agentName, content, step, skill, runId, started, metadata, attributes, server);
      if ("Transport Complaint Agent".equals(agentName) && "Leased-Line Complaint Diagnosis".equals(skill)) {
        try (var scope = server.makeCurrent()) {
          try {
            sendDiagnosisCallback(metadata, result, agentName, (String) protocolAttributes.get("gen_ai.agent.version"), operation);
          } catch (java.io.IOException error) {
            server.error(error);
            return SendMessageResult.builder().taskState("TASK_STATE_FAILED")
                    .failureCode("diagnosis.webhook_failed").failureMessage("Diagnosis callback delivery failed").build();
          }
        }
      }
      return result;
    }
  }

  private SendMessageResult dispatchOnServer(
      String agentName,
      MessageContent content,
      String step,
      String skill,
      String runId,
      long started,
      Map<String, Object> metadata,
      Map<String, Object> attributes,
      ObservationSpan server) {
                String prompt = extractPrompt(content);
    PromptComplianceResult compliance = null;
    if (isTaskT(metadata)) {
      compliance = taskT.validate(prompt);
    }
    if ("negotiation-t".equals(metadata.get("demo.extension.name"))) {
      boolean matched;
      try (var scope = server.makeCurrent()) { matched = taskT.assessNegotiation(prompt); }
      if (!matched) {
        server.error();
        return failure(agentName, step, skill, runId, started, "negotiation.invalid", "Negotiation request rejected");
      }
    }
    if (compliance != null && !compliance.success()) {
      String detail =
          compliance.failure() == null
                            ? "Task-T prompt rejected"
              : compliance.failure().code()
                  + ": "
                  + compliance.failure().message()
                  + " (stage="
                  + compliance.failure().stage()
                  + ")";
      server.attributes(Map.of("error.type", "taskt.invalid"));
                    server.error();
      try (var scope = server.makeCurrent()) {
        observe.logRecord("agent.task", LogSeverity.ERROR, "Simulated task rejected: " + detail,
            Map.of("run_id", runId, "agent", agentName, "gen_ai.agent.name", agentName, "step", step, "skill", skill,
                "status", "failed", "error_code", "taskt.invalid", "simulation", "true"), null, null, null);
      }
      SendMessageResult rejected = failure(agentName, step, skill, runId, started, "taskt.invalid", detail);
      server.attributes(Map.of("response", A2AObservationAttributes.response(rejected)));
      return rejected;
                }
                SendMessageResult result;
                try (var scope = server.makeCurrent()) {
                    observe.logRecord("agent.task", LogSeverity.INFO, "Simulated task started: " + skill,
                            Map.of("run_id", runId, "agent", agentName, "gen_ai.agent.name", agentName, "step", step, "skill", skill,
                                    "status", "started", "simulation", "true"), null, null, null);
                    sleep(10L + Math.floorMod(java.util.Objects.hash(runId, agentName, skill), 41));
                    result = processWithRemoteSubstep(agentName, step, skill, prompt, runId, server, attributes, started, content);
                }
                Map<String, Object> responseAttributes = new LinkedHashMap<>();
                responseAttributes.put("response", A2AObservationAttributes.response(result));
                String responseIndex = Case2BusinessScenario.responseMessageIndex(agentName, step, skill);
                server.attributes(responseAttributes);
                if (result.getFailureCode() == null) {
                    server.ok();
                } else {
      server.attributes(Map.of("error.type", result.getFailureCode()));
                    server.error();
                }
                observe.log(
                        "message",
                        result.getFailureCode() == null ? LogSeverity.INFO : LogSeverity.ERROR,
                        result.getFailureCode() == null
                                ? responseText(result, skill)
                                : result.getFailureMessage(),
                        messageAttributes(metadata, skill, step),
                        server);
                try (var scope = server.makeCurrent()) {
                    Map<String, Object> taskLogAttributes = new LinkedHashMap<>(
                            Case2BusinessScenario.businessAttributes(agentName, step, skill));
                    A2AObservationAttributes.addWorkflowAttributes(taskLogAttributes, metadata);
                    taskLogAttributes.put("run_id", runId);
                    taskLogAttributes.put("workflow.task_id",
                            String.valueOf(metadata.getOrDefault("demo.task_id", "unknown")));
                    taskLogAttributes.put("step", step);
                    taskLogAttributes.put("skill", skill);
                    taskLogAttributes.put("agent", agentName);
                    taskLogAttributes.put("gen_ai.agent.name", agentName);
                    taskLogAttributes.put("status", result.getFailureCode() == null ? "completed" : "failed");
                    if (responseIndex != null) taskLogAttributes.put("story.response.index", responseIndex);
                    observe.logRecord(
                            "agent.task",
                            result.getFailureCode() == null ? LogSeverity.INFO : LogSeverity.ERROR,
                            result.getFailureCode() == null ? responseText(result, skill) : result.getFailureMessage(),
                            taskLogAttributes,
                            null,
                            null,
                            null);
                }
                boolean success = result.getFailureCode() == null;
                String taskStatus = success ? "completed" : "failed";
                Map<String, Object> taskMetric = Map.of(
                        "task.type", ComplaintTaskSemantics.taskType(metadata),
                        "task.object", ComplaintTaskSemantics.taskObject(metadata),
                        "task.status", taskStatus);
                if (isTaskT(metadata)) {
                    observe.metric("task.duration", (System.nanoTime() - started) / 1_000_000_000.0, taskMetric);
                    observe.metric("task.count", 1, taskMetric);
                }
                Map<String, Object> substepMetric = Map.of("gen_ai.agent.name", agentName, "substep.status", success ? "success" : "failed");
                observe.metric("substep.duration", (System.nanoTime() - started) / 1_000_000_000.0, substepMetric);
                observe.metric("substep.count", 1, substepMetric);
                if (skill.equals("Network Operation Authorization") || skill.equals("Network Operation Authorization Request")) {
                    String authorizationResult = success ? "allowed" : "authorization.denied".equals(result.getFailureCode()) ? "denied" : "error";
                    Map<String, Object> authMetric = Map.of(
                            "authorization.stage", skill.endsWith("Request") ? "execute" : "preauthorize",
                            "authorization.policy.operation.type", "add", "authorization.result", authorizationResult);
                    observe.metric("authorization.count", 1, authMetric);
                    observe.metric("authorization.duration", (System.nanoTime() - started) / 1_000_000_000.0, authMetric);
                }
                if (skill.contains("Notification") || skill.equals("Restoration Result Reply")) {
                    observe.metric("notification.count", 1, Map.of("notification.topic", notificationTopic(skill), "notification.result", success ? "sent" : "failed"));
                }
                return result;
            }

  static Map<String, Object> taskAttributes(
      String agentName, Map<String, Object> metadata) {
    Map<String, Object> attributes = new LinkedHashMap<>();
    attributes.put("operation.name", "SendMessage");
    attributes.put("gen_ai.agent.name", agentName);
    String extension = String.valueOf(metadata.getOrDefault("demo.extension.name", "task-t"));
    attributes.putAll(
        extensionAttributes(
            metadata,
            String.valueOf(metadata.getOrDefault("demo.skill", "unknown")),
            String.valueOf(metadata.getOrDefault("demo.step", "unknown"))));
    return attributes;
  }

  private static boolean isTaskT(Map<String, Object> metadata) {
    return "task-t".equals(metadata.getOrDefault("demo.extension.name", "task-t"));
        }

  private static Map<String, Object> extensionAttributes(
      Map<String, Object> metadata, String skill, String step) {
    String extension = String.valueOf(metadata.getOrDefault("demo.extension.name", "task-t"));
    Map<String, Object> attributes = new LinkedHashMap<>();
    attributes.put("extension.name", extension);
    switch (extension) {
      case "negotiation-t" -> A2AObservationAttributes.addNegotiation(attributes, metadata);
      case "authorization-t" -> {
        attributes.put(
            "authorization.stage", skill.endsWith("Request") ? "execute" : "preauthorize");
        attributes.put("authorization.policy.operation.type", "add");
      }
      case "notification-t" -> {
        attributes.put("notification.topic", notificationTopic(skill));
      }
      default -> A2AObservationAttributes.addTaskT(attributes, metadata);
    }
    return attributes;
    }

    private static Map<String, Object> messageAttributes(
            Map<String, Object> metadata, String skill, String step) {
        Map<String, Object> attributes = new LinkedHashMap<>(extensionAttributes(metadata, skill, step));
        return attributes;
    }

    private static String responseText(SendMessageResult result, String skill) {
        String text = result.getText();
        return text == null || text.isBlank() ? "MockAgent completed " + skill : text;
    }

    List<Map<String, Object>> records() {
        return new ArrayList<>(records);
    }

    private SendMessageResult process(
            String agentName,
            String step,
            String skill,
            String prompt,
            String runId,
            ObservationSpan parent,
            Map<String, Object> attributes,
            long started,
            MessageContent content) {
    if ("Information Negotiation".equals(skill) && "Transport Complaint Agent".equals(agentName)) {
      // negotiation-retry case: fail the negotiation task itself so the failure lands on
      // the message-pair span (SERVER error + response.task_state=failed) — the anchor the
      // P2 retry detector reads. A "completed but incomplete text" result would leave the
      // pair span successful and the detector would miss the retry pattern.
      if ("negotiation-retry".equals(caseName)) {
        return failure(agentName, step, skill, runId, started,
            "negotiation.missing_info", "Transport could not provide cvlan/subinterface information");
      }
      // negotiation-loop / negotiation-path cases: answer "completed but incomplete" so the pair span
      // stays successful while West keeps resending the same request — the shape the P2 repeated-loop
      // detector reads. The text must not contain "cvlan=" or "subinterface=", otherwise West accepts
      // it and stops after one round.
      if ("negotiation-loop".equals(caseName) || "negotiation-path".equals(caseName)) {
        return success(agentName, "Transport acknowledged the negotiation request; port details are still being checked.",
            step, skill, runId, started);
      }
      return success(agentName, Case2BusinessScenario.responseFor(agentName, step, skill), step, skill, runId, started);
    }
    if (regionalClient != null && "West-GD NETSpirit".equals(agentName)
        && "双侧根因定位".equals(step) && "Leased-Line Fault Locating and Restoration".equals(skill)) {
      SendMessageResult response = requestMissingInformation(runId, parent);
      if (response.getFailureCode() != null || !"TASK_STATE_COMPLETED".equals(response.getTaskState())
          || response.getText() == null || !response.getText().contains("cvlan=") || !response.getText().contains("subinterface=")) {
        return failure(agentName, step, skill, runId, started, "negotiation.failed", "Transport did not provide the missing diagnosis information");
      }
      if ("diagnosis-failed".equals(caseName)) {
        return failure(agentName, step, skill, runId, started, "diagnosis.unavailable", "Simulated West network diagnostics unavailable after information exchange");
      }
      return success(agentName, AgentModel.diagnose(observe, parent, agentName, prompt, Case2BusinessScenario.westDiagnosis()), step, skill, runId, started);
    }
    // negotiation-path case: West queries East between negotiation rounds. Answer with a fixed
    // "not found" text so every round gets the same response (no progress) for the detector.
    if ("East-GD NETSpirit".equals(agentName) && "Port Information Query".equals(skill)) {
      return success(agentName, "East could not find sub-interface details for the access port; more information is needed.",
          step, skill, runId, started);
    }
    if ("East-GD NETSpirit".equals(agentName) && "双侧根因定位".equals(step)) {
      return success(agentName, AgentModel.diagnose(observe, parent, agentName, prompt, Case2BusinessScenario.responseFor(agentName, step, skill)), step, skill, runId, started);
    }
    if (transportWorkflow != null
        && agentName.equals("Transport Complaint Agent")
                && skill.equals("Leased-Line Complaint Diagnosis")) {
            return transportWorkflow.execute(content, LayeredTransportWorkflow.Phase.DIAGNOSIS);
        }
    if (transportWorkflow != null && agentName.equals("Transport Complaint Agent")
            && skill.equals("Leased-Line Complaint Restoration")) {
        return transportWorkflow.execute(content, LayeredTransportWorkflow.Phase.RESTORATION);
    }
    if ("authorization-denied".equals(caseName)
        && skill.equals("Network Operation Authorization Request")) {
      return failure(
          agentName,
          step,
          skill,
          runId,
          started,
          "authorization.denied",
          "Network operation authorization denied");
    }

        if ("authorization-denied".equals(caseName) && skill.contains("Complaint Handling Dispatch")) {
            return processRestorationDenied(agentName, step, skill, runId, parent, attributes, started);
        }
        if ("authorization-denied".equals(caseName) && skill.contains("Regional Authorization")) {
            sleep(60);
            return failure(
                    agentName,
                    step,
                    skill,
                    runId,
                    started,
                    "authorization.denied",
                    "Network operation authorization denied");
        }
        if (skill.startsWith("Regional ")) {
            sleep(45);
            String response = Case2BusinessScenario.responseFor(agentName, step, skill);
            return success(agentName, response == null ? "Regional operation completed: " + skill : response,
                    step, skill, runId, started);
        }
        if (skill.contains("Leased-Line Complaint Diagnosis")) {
            return processDiagnosis(agentName, step, skill, prompt, runId, parent, attributes, started);
        }
        if (skill.contains("Complaint Handling Dispatch")) {
            return processRestoration(agentName, step, skill, runId, parent, attributes, started);
        }
        if (skill.contains("Service SLA Verification")) {
            sleep(80);
            return success(agentName, Case2BusinessScenario.responseFor(agentName, step, skill),
                    step, skill, runId, started);
        }
        String response = Case2BusinessScenario.responseFor(agentName, step, skill);
        if (response != null && !"Leased-Line Complaint Diagnosis".equals(skill)) {
            sleep(35);
            return success(agentName, response, step, skill, runId, started);
        }
        sleep(35);
        return success(agentName, "MockAgent completed " + skill, step, skill, runId, started);
    }

    private SendMessageResult processWithRemoteSubstep(
            String agentName,
            String step,
            String skill,
            String prompt,
            String runId,
            ObservationSpan parent,
            Map<String, Object> attributes,
            long started,
            MessageContent content) {
        if (!isRemoteProcessingAgent(agentName)) {
            return process(agentName, step, skill, prompt, runId, parent, attributes, started, content);
        }
        Map<String, Object> substepAttributes = new LinkedHashMap<>();
        substepAttributes.put("gen_ai.agent.name", agentName);
        substepAttributes.put("substep.name", skill);
        substepAttributes.put("substep.status", "running");
        try (ObservationSpan substep = observe.trace("substep." + substepSegment(skill), SignalKind.INTERNAL,
                substepAttributes, parent)) {
            observe.log("substep", LogSeverity.INFO, "Remote agent substep started: " + skill,
                    Map.of("gen_ai.agent.name", agentName, "substep.name", skill, "substep.status", "running"), substep);
            SendMessageResult result = process(agentName, step, skill, prompt, runId, substep, attributes, started, content);
            boolean success = result.getFailureCode() == null;
            if (success) substep.attributes(Map.of("substep.status", "completed", "substep.automated", true));
            else substep.attributes(Map.of("substep.status", "failed"));
            Map<String, Object> completedAttributes = new LinkedHashMap<>();
            completedAttributes.put("gen_ai.agent.name", agentName);
            completedAttributes.put("substep.name", skill);
            completedAttributes.put("substep.status", success ? "completed" : "failed");
            if (success) completedAttributes.put("substep.automated", true);
            observe.log("substep", success ? LogSeverity.INFO : LogSeverity.ERROR,
                    success ? "Remote agent substep completed: " + skill : result.getFailureMessage(),
                    completedAttributes, substep);
            if (success) substep.ok(); else substep.error();
            return result;
        }
    }

    private static boolean isRemoteProcessingAgent(String agentName) {
        return "West-GD NETSpirit".equals(agentName) || "East-GD NETSpirit".equals(agentName)
                || "Selected OMC Agent".equals(agentName);
    }

    private static String substepSegment(String value) {
        return value.toLowerCase(java.util.Locale.ROOT).replaceAll("[^a-z0-9]+", "-")
                .replaceAll("(^-+|-+$)", "");
    }

    /** negotiation-retry / negotiation-loop / negotiation-path cases: attempts before giving up (demo.retry.times, default 3). */
    private static final int NEGOTIATION_RETRY_TIMES = Integer.getInteger("demo.retry.times", 3);
    private static final long NEGOTIATION_RETRY_BACKOFF_MS = 500;

    private SendMessageResult requestMissingInformation(String runId, ObservationSpan parent) {
        String requestText = "A端接入端口名称不唯一，该端口下存在多个业务接入口，请提供具体的子接口ID或VLAN ID以确认唯一的业务。";
        int attempts = "negotiation-retry".equals(caseName) || "negotiation-loop".equals(caseName)
                || "negotiation-path".equals(caseName)
                ? NEGOTIATION_RETRY_TIMES : 1;
        SendMessageResult result = null;
        for (int attempt = 1; attempt <= attempts; attempt++) {
            // Each attempt is a fresh negotiation: new negotiationId, new task id, same
            // request text — the P2 detector groups the pairs by content fingerprint, so the
            // retry must resend the body verbatim.
            Map<String, Object> payload = taskT.startInformationNegotiation(
                    requestText, Map.of("site", "A", "issue", "missing-cvlan",
                            "work_order_id", Case2BusinessScenario.WORK_ORDER_ID,
                            "circuit_id", Case2BusinessScenario.CIRCUIT_ID));
            Map<String, Object> context = NegotiationPayloadMapper.extractContextMap(payload);
            String negotiationId = String.valueOf(context.get("negotiationId"));
            String taskId = UUID.randomUUID().toString();
            Map<String, Object> metadata = new LinkedHashMap<>();
            // Carry the actual negotiation SDK payload on the wire, in addition to
            // the demo's internal correlation fields.
            metadata.putAll(payload);
            metadata.put("demo.run_id", runId);
            metadata.put("demo.task_id", taskId);
            metadata.put("demo.step", "双侧根因定位");
            metadata.put("demo.skill", "Information Negotiation");
            metadata.put("demo.extension.name", "negotiation-t");
            metadata.put("demo.negotiation.id", negotiationId);
            metadata.put("demo.negotiation.round", attempt);
            metadata.put("demo.negotiation.performative", "propose");
            metadata.put("demo.negotiation.result", "in-progress");
            metadata.put("demo.negotiation.max_rounds", 3);
            metadata.put("demo.negotiation.payload", payload);
            Case2BusinessScenario.businessAttributes(
                            "West-GD NETSpirit", "双侧根因定位", "Information Negotiation")
                    .forEach((key, value) -> metadata.put("demo." + key, value));
            if (traceParents != null) traceParents.register(taskId, parent);
            Map<String, Object> proposal = new LinkedHashMap<>();
            A2AObservationAttributes.addNegotiation(proposal, metadata);
            observe.log("message", LogSeverity.INFO, requestText, proposal, parent);
            try (var scope = parent.makeCurrent()) {
                result = regionalClient.sendTask("Transport Complaint Agent", new MessageContent(
                        List.of(new TextPart(requestText)), metadata,
                        Set.of("https://projects.tmforum.org/a2aproject/telecommunication/extensions/Negotiation-T/NL/v1"))).join();
            } catch (CompletionException error) {
                recordNegotiationResult(parent, proposal, "failed");
                return SendMessageResult.builder().taskState("TASK_STATE_FAILED").failureCode("negotiation.transport").failureMessage(error.toString()).build();
            }
            if (result != null && result.getFailureCode() == null && "TASK_STATE_COMPLETED".equals(result.getTaskState())
                    && result.getText() != null && result.getText().contains("cvlan=") && result.getText().contains("subinterface=")) {
                Map<String, Object> accepted = new LinkedHashMap<>(proposal);
                accepted.put("negotiation.round", (long) attempt);
                accepted.put("negotiation.total_rounds", (long) attempt);
                accepted.put("negotiation.max_rounds", 3L);
                accepted.put("negotiation.performative", "accept");
                accepted.put("negotiation.result", "accepted");
                recordNegotiationResult(parent, accepted, "accepted");
                observe.log("message", LogSeverity.INFO, "West received diagnosis details: " + result.getText(), accepted, parent);
                observe.metric("negotiation.rounds", attempt, Map.of("negotiation.id", negotiationId, "negotiation.result", "accepted"));
                observe.metric("negotiation.count", 1, Map.of("negotiation.result", "accepted"));
                return result;
            }
            Map<String, Object> rejected = new LinkedHashMap<>(proposal);
            rejected.put("negotiation.round", (long) attempt);
            rejected.put("negotiation.total_rounds", (long) attempt);
            rejected.put("negotiation.max_rounds", 3L);
            rejected.put("negotiation.performative", "reject");
            rejected.put("negotiation.result", "rejected");
            recordNegotiationResult(parent, rejected, "rejected");
            observe.log("message", LogSeverity.WARN, "West rejected incomplete diagnosis details", rejected, parent);
            observe.metric("negotiation.rounds", attempt, Map.of("negotiation.id", negotiationId, "negotiation.result", "rejected"));
            observe.metric("negotiation.count", 1, Map.of("negotiation.result", "rejected"));
            // negotiation-path case: after every rejected round, also query East, so the same West
            // substep holds the repeated path "negotiate with Transport -> query East" (A,B x N)
            // for the repeated-loop detector. The query result is not used; failures are ignored.
            if ("negotiation-path".equals(caseName)) {
                remoteRegional("East-GD NETSpirit", "双侧根因定位", "Port Information Query", "query-east", runId, parent);
            }
            if (attempt < attempts) sleep(NEGOTIATION_RETRY_BACKOFF_MS);
        }
        return result == null ? SendMessageResult.builder().taskState("TASK_STATE_FAILED").failureCode("negotiation.empty").failureMessage("Transport returned no negotiation response").build() : result;
    }

    private void recordNegotiationResult(ObservationSpan parent, Map<String, Object> attributes, String result) {
        Object totalRounds = attributes.get("negotiation.total_rounds");
        try (var scope = parent.makeCurrent()) {
            var span = io.opentelemetry.api.trace.Span.current();
            span.setAttribute("gen_ai.agent.a2at.extension.name", "negotiation-t");
            span.setAttribute("gen_ai.agent.a2at.negotiation.id", String.valueOf(attributes.get("negotiation.id")));
            span.setAttribute("gen_ai.agent.a2at.negotiation.result", result);
            span.setAttribute("gen_ai.agent.a2at.negotiation.total_rounds",
                    totalRounds instanceof Number number ? number.longValue() : 1L);
        }
    }

    private SendMessageResult processDiagnosis(
            String agentName,
            String step,
            String skill,
            String prompt,
            String runId,
            ObservationSpan parent,
            Map<String, Object> attributes,
            long started) {
        if (regionalClient != null) {
            return processDiagnosisOverHttp(agentName, step, skill, runId, parent, started);
        }
    CompletableFuture<String> west =
        CompletableFuture.supplyAsync(
                () -> regional("West-GD NETSpirit", Case2BusinessScenario.westDiagnosis(), 150,
                        runId, parent, attributes));
    CompletableFuture<String> east =
        CompletableFuture.supplyAsync(
                () -> regional("East-GD NETSpirit",
                        Case2BusinessScenario.responseFor("East-GD NETSpirit", step, "Regional Diagnosis"),
                        110, runId, parent, attributes));
        west.join();
        east.join();
        return success(
                agentName,
                Case2BusinessScenario.rootCauseSummary(),
                step,
                skill,
                runId,
                started);
    }

    private SendMessageResult processRestoration(
            String agentName,
            String step,
            String skill,
            String runId,
            ObservationSpan parent,
            Map<String, Object> attributes,
            long started) {
        if (regionalClient != null) {
      RegionalResponse authorization =
          remoteRegional(
                    "West-GD NETSpirit", step, "Regional Authorization", "authorization", runId, parent);
            if (!authorization.success()) {
                return failure(
                        agentName,
                        step,
                        skill,
                        runId,
                        started,
                        authorization.errorCode(),
                        authorization.errorMessage());
            }
      RegionalResponse restoration =
          remoteRegional(
                    "West-GD NETSpirit", step, "Regional Restoration", "restoration", runId, parent);
            if (!restoration.success()) {
                return failure(
                        agentName,
                        step,
                        skill,
                        runId,
                        started,
                        restoration.errorCode(),
                        restoration.errorMessage());
            }
            return success(agentName, "Automatic restoration completed", step, skill, runId, started);
        }
        regional("West-GD NETSpirit", "authorization accepted", 60, runId, parent, attributes);
        regional("West-GD NETSpirit", "tunnel optimized", 120, runId, parent, attributes);
        return success(agentName, "Automatic restoration completed", step, skill, runId, started);
    }

    private SendMessageResult processRestorationDenied(
            String agentName,
            String step,
            String skill,
            String runId,
            ObservationSpan parent,
            Map<String, Object> attributes,
            long started) {
        if (regionalClient != null) {
      RegionalResponse authorization =
          remoteRegional(
                    "West-GD NETSpirit", step, "Regional Authorization", "authorization", runId, parent);
            if (!authorization.success()) {
                return failure(
                        agentName,
                        step,
                        skill,
                        runId,
                        started,
                        authorization.errorCode(),
                        authorization.errorMessage());
            }
        }
        regional("West-GD NETSpirit", "authorization denied", 60, runId, parent, attributes);
    return failure(
        agentName,
        step,
        skill,
        runId,
        started,
        "authorization.denied",
        "Network operation authorization denied");
    }

    private SendMessageResult processDiagnosisOverHttp(
            String agentName,
            String step,
            String skill,
            String runId,
            ObservationSpan parent,
            long started) {
    CompletableFuture<RegionalResponse> west =
        CompletableFuture.supplyAsync(
            () ->
                remoteRegional(
                    "West-GD NETSpirit",
                    step,
                    "Regional Diagnosis",
                    "diagnosis-west",
                    runId,
                    parent));
    CompletableFuture<RegionalResponse> east =
        CompletableFuture.supplyAsync(
            () ->
                remoteRegional(
                    "East-GD NETSpirit",
                    step,
                    "Regional Diagnosis",
                    "diagnosis-east",
                    runId,
                    parent));
        RegionalResponse westResult = west.join();
        RegionalResponse eastResult = east.join();
        if (!westResult.success()) {
      return failure(
          agentName,
          step,
          skill,
          runId,
          started,
          westResult.errorCode(),
          westResult.errorMessage());
        }
        if (!eastResult.success()) {
      return failure(
          agentName,
          step,
          skill,
          runId,
          started,
          eastResult.errorCode(),
          eastResult.errorMessage());
        }
        return success(
                agentName,
                Case2BusinessScenario.rootCauseSummary(),
                step,
                skill,
                runId,
                started);
    }

    private RegionalResponse remoteRegional(
            String agentName,
            String step,
            String skill,
            String operation,
            String runId,
            ObservationSpan parent) {
        MetadataContent encoded = taskT.encode("Execute " + operation + " for complaint " + runId);
        Map<String, Object> metadata = new java.util.LinkedHashMap<>(encoded.buildMetadataContent());
        String taskId = UUID.randomUUID().toString();
        if (traceParents != null) {
            traceParents.register(taskId, parent);
        }
        metadata.put("demo.run_id", runId);
        metadata.put("demo.task_id", taskId);
        metadata.put("demo.step", step);
        metadata.put("demo.skill", skill);
        metadata.put("demo.operation", operation);
        metadata.put("demo.agent", agentName);
        ComplaintTaskSemantics.apply(metadata, agentName, skill);
    MessageContent content =
        new MessageContent(
                List.of(new TextPart(encoded.promptText())), metadata, Set.of(encoded.extensionUri()));
        long started = System.nanoTime();
    try (var scope = parent.makeCurrent()) {
            SendMessageResult result;
            try {
                    result = regionalClient.sendTask(agentName, content).join();
            } catch (CompletionException error) {
                return new RegionalResponse(
                        false,
                        "",
                        "agent.http",
                        error.getCause() == null ? error.toString() : error.getCause().toString());
            }
      if (result == null
          || result.getFailureCode() != null
                    || !"TASK_STATE_COMPLETED".equals(result.getTaskState())) {
        String code =
            result == null || result.getFailureCode() == null
                        ? "remote.task_failed"
                        : result.getFailureCode();
        String message =
            result == null
                ? "Remote regional agent returned no result"
                        : result.getFailureMessage();
        records.add(
            Map.of(
                "agent",
                agentName,
                "kind",
                "nested-task-http",
                "operation",
                operation,
                "status",
                "failed",
                "errorCode",
                code,
                "runId",
                runId,
                "startedNanos",
                started,
                "finishedNanos",
                System.nanoTime()));
        return new RegionalResponse(
            false, "", code, message == null ? "Remote task failed" : message);
            }
            String text = responseText(result);
      records.add(
          Map.of(
              "agent",
              agentName,
              "kind",
              "nested-task-http",
              "operation",
              operation,
              "status",
              "completed",
              "result",
              text,
              "runId",
              runId,
              "startedNanos",
              started,
              "finishedNanos",
              System.nanoTime()));
            return new RegionalResponse(true, text, null, null);
        }
    }

    private static String responseText(SendMessageResult result) {
        if (result.getText() != null && !result.getText().isBlank()) {
            return result.getText();
        }
        for (ReceivedMessage received : result.getReceivedMessages()) {
            if (received.message() != null) {
        String text =
            received.message().parts().stream()
                        .filter(TextPart.class::isInstance)
                        .map(TextPart.class::cast)
                        .map(TextPart::text)
                        .reduce("", String::concat);
                if (!text.isBlank()) {
                    return text;
                }
            }
            for (var artifact : received.artifacts()) {
        String text =
            artifact.parts().stream()
                        .filter(TextPart.class::isInstance)
                        .map(TextPart.class::cast)
                        .map(TextPart::text)
                        .reduce("", String::concat);
                if (!text.isBlank()) {
                    return text;
                }
            }
        }
        return "";
    }

  private record RegionalResponse(
      boolean success, String text, String errorCode, String errorMessage) {}

    private String regional(
            String agentName,
            String result,
            long delayMillis,
            String runId,
            ObservationSpan parent,
            Map<String, Object> parentAttributes) {
    Map<String, Object> attributes =
        Map.of(
            "operation.name",
            "SendMessage",
            "extension.name",
            "task-t",
            "task.type",
            "Leased-Line Fault Locating and Restoration",
            "task.object",
            String.valueOf(parentAttributes.getOrDefault("task.object", "nested")),
            "context_id",
            runId,
            "gen_ai.agent.name",
            agentName);
        long started = System.nanoTime();
    Map<String, Object> clientAttributes = new LinkedHashMap<>(attributes);
    clientAttributes.put("gen_ai.agent.name", "Transport Complaint Agent");
    try (ObservationSpan client =
            observe.trace("SendMessage", SignalKind.CLIENT, clientAttributes, parent);
        ObservationSpan server =
            observe.trace("SendMessage", SignalKind.SERVER, attributes, client)) {
            sleep(delayMillis);
            boolean denied = "authorization denied".equals(result);
            if (denied) {
                server.error();
                client.error();
            } else {
                server.ok();
                client.ok();
            }
      records.add(
          Map.of(
              "agent",
              agentName,
              "kind",
              "nested-task-t",
              "status",
              denied ? "failed" : "completed",
              "result",
              result,
              "startedNanos",
              started,
              "finishedNanos",
              System.nanoTime()));
            observe.metric(
                    "task.count",
                    1,
                    Map.of(
              "task.type",
              "Leased-Line Fault Locating and Restoration",
              "task.object",
              String.valueOf(parentAttributes.getOrDefault("task.object", "nested")),
              "task.status", denied ? "failed" : "completed"));
            return result;
        }
    }

    private SendMessageResult success(
            String agent, String text, String step, String skill, String runId, long started) {
    records.add(
        Map.of(
            "agent",
            agent,
            "kind",
            "workflow-task",
            "skill",
            skill,
            "step",
            step,
            "status",
            "completed",
            "runId",
            runId,
            "startedNanos",
            started,
            "finishedNanos",
            System.nanoTime()));
        return SendMessageResult.builder()
                .taskState("TASK_STATE_COMPLETED")
        .receivedMessages(
            List.of(new ReceivedMessage(MessageContent.text(text), Map.of(), List.of())))
                .build();
    }

    private SendMessageResult failure(
            String agent,
            String step,
            String skill,
            String runId,
            long started,
            String code,
            String message) {
    records.add(
        Map.of(
            "agent",
            agent,
            "kind",
            "workflow-task",
            "skill",
            skill,
            "step",
            step,
            "status",
            "failed",
            "runId",
            runId,
            "errorCode",
            code,
            "startedNanos",
            started,
            "finishedNanos",
            System.nanoTime()));
        return SendMessageResult.builder()
                .taskState("TASK_STATE_FAILED")
                .failureCode(code)
                .failureMessage(message)
                .build();
    }

    private static String extractPrompt(MessageContent content) {
        return content.parts().stream()
                .filter(TextPart.class::isInstance)
                .map(TextPart.class::cast)
                .map(TextPart::text)
                .findFirst()
                .orElseThrow(() -> new IllegalArgumentException("Task-T message has no text part"));
    }

    private static void sleep(long millis) {
        try {
            TimeUnit.MILLISECONDS.sleep(millis);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("MockAgent interrupted", error);
        }
    }

    static String notificationTopic(String skill) {
        return switch (skill) {
            case "Restoration Plan Notification" -> "restoration-plan.reported";
            case "Restoration Notification" -> "restoration-result.reported";
            case "Restoration Result Reply" -> "sla-verification.reported";
            default -> "complaint.update";
        };
    }
}
