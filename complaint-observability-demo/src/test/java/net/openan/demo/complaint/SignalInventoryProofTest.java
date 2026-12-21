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
import io.opentelemetry.api.*;
import io.opentelemetry.sdk.*;
import io.opentelemetry.sdk.trace.*;
import io.opentelemetry.sdk.trace.export.*;
import io.opentelemetry.sdk.logs.*;
import io.opentelemetry.sdk.logs.export.*;
import io.opentelemetry.sdk.metrics.*;
import io.opentelemetry.sdk.testing.exporter.*;
import java.util.*;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;
class SignalInventoryProofTest {
 @Test void workflowAndStepDurationsUseSeconds() throws Exception {
  var spans=InMemorySpanExporter.create();var reader=InMemoryMetricReader.create();
  try(var tp=SdkTracerProvider.builder().addSpanProcessor(SimpleSpanProcessor.create(spans)).build();
      var mp=SdkMeterProvider.builder().registerMetricReader(reader).build()) {
   var otel=OpenTelemetrySdk.builder().setTracerProvider(tp).setMeterProvider(mp).build();
   var ctor=net.openan.observability.Observability.class.getDeclaredConstructor(OpenTelemetry.class);
   ctor.setAccessible(true);
   var observation=new dev.openan.workflow.engine.observability.WorkflowObservability(
       ctor.newInstance(otel),new dev.openan.workflow.engine.model.Workflow(),"duration-test");
   var step=observation.startStep(new dev.openan.workflow.engine.model.WorkflowStep(),0);
   Thread.sleep(100);
   observation.finishStep(step,true,null);
   observation.finishWorkflow(true,null);
   for(String kind:List.of("workflow","step")) {
    var metric=reader.collectAllMetrics().stream().filter(m->m.getName().equals("gen_ai.agent.a2at."+kind+".duration")).findFirst().orElseThrow();
    var span=spans.getFinishedSpanItems().stream().filter(s->s.getName().equals(kind.equals("workflow")?"workflow":"step.unnamed")).findFirst().orElseThrow();
    double seconds=(span.getEndEpochNanos()-span.getStartEpochNanos())/1_000_000_000.0;
    double measured=metric.getHistogramData().getPoints().iterator().next().getSum();
    assertEquals("s",metric.getUnit());
    assertTrue(measured>0 && measured<seconds*2,"duration metric="+measured+", span="+seconds);
   }
  }
 }
 @org.junit.jupiter.api.RepeatedTest(12) void officialSignalsPreserveObservedSuccessInventory() throws Exception {
  {
   boolean nativeMode = true;
   System.setProperty("demo.streaming.enabled","true");
   var spans=InMemorySpanExporter.create();var logs=InMemoryLogRecordExporter.create();var reader=InMemoryMetricReader.create();
   try(var tp=SdkTracerProvider.builder().addSpanProcessor(SimpleSpanProcessor.create(spans)).build();var lp=SdkLoggerProvider.builder().addLogRecordProcessor(SimpleLogRecordProcessor.create(logs)).build();var mp=SdkMeterProvider.builder().registerMetricReader(reader).build()){
    var otel=OpenTelemetrySdk.builder().setTracerProvider(tp).setLoggerProvider(lp).setMeterProvider(mp).build();var ctor=net.openan.observability.Observability.class.getDeclaredConstructor(OpenTelemetry.class);ctor.setAccessible(true);var observe=ctor.newInstance(otel);
    var router=new MockAgentRouter("success",observe,new TaskTCodec(java.nio.file.Path.of("src/main/resources/a2at/demo.env")));
    try(var server=HttpMockAgentServer.start("WAIMO Complaint Agent",router)){
     for(boolean stream:new boolean[]{false,true}){
      var msg=org.a2aproject.sdk.spec.Message.builder().messageId(UUID.randomUUID().toString()).role(org.a2aproject.sdk.spec.Message.Role.ROLE_USER).parts(new org.a2aproject.sdk.spec.TextPart("test")).metadata(Map.of("demo.skill",stream?"Leased-Line Complaint Restoration":"test","demo.extension.name","notification-t","demo.run_id","inventory-"+nativeMode)).build();
      assertTrue(new SocketA2AJavaClientRuntime(10,observe).sendMessage(server.agentCard(),org.a2aproject.sdk.spec.MessageSendParams.builder().message(msg).build(),null,null,null).iterator().hasNext());
      if (stream) {
       long deadline=System.nanoTime()+TimeUnit.SECONDS.toNanos(5);
       while (System.nanoTime()<deadline && (spans.getFinishedSpanItems().stream().noneMatch(x->x.getName().equals("SendStreamingMessage-end") && x.getKind()==io.opentelemetry.api.trace.SpanKind.SERVER))) Thread.sleep(20);
      }
     }
    }
    tp.forceFlush().join(5,TimeUnit.SECONDS);lp.forceFlush().join(5,TimeUnit.SECONDS);
    long clientEventCount=spans.getFinishedSpanItems().stream().filter(x->x.getName().equals("SendStreamingMessage-event") && x.getKind()==io.opentelemetry.api.trace.SpanKind.CLIENT).count();
    assertEquals(2,clientEventCount);
    assertEquals(9+clientEventCount,logs.getFinishedLogRecordItems().size());
    for (String op : List.of("SendMessage", "SendStreamingMessage")) {
     assertEquals(1,spans.getFinishedSpanItems().stream().filter(s->s.getName().equals(op) && s.getKind()==io.opentelemetry.api.trace.SpanKind.CLIENT).count());
     assertEquals(1,spans.getFinishedSpanItems().stream().filter(s->s.getName().equals(op) && s.getKind()==io.opentelemetry.api.trace.SpanKind.SERVER).count());
    }
    var clientMetric=reader.collectAllMetrics().stream().filter(m->m.getName().equals("gen_ai.client.operation.duration")).toList();
    assertEquals(1,clientMetric.size()); assertEquals(2,clientMetric.get(0).getHistogramData().getPoints().stream().mapToLong(p->p.getCount()).sum());
    var streamMetric=reader.collectAllMetrics().stream().filter(m->m.getName().equals("gen_ai.agent.a2a.streaming.duration")).toList();
    assertEquals(2,streamMetric.size());
    assertEquals(Set.of("a2at.observability", "a2a-java"), streamMetric.stream().map(m->m.getInstrumentationScopeInfo().getName()).collect(java.util.stream.Collectors.toSet()));
    for (var metric : streamMetric) assertEquals(1,metric.getHistogramData().getPoints().stream().mapToLong(p->p.getCount()).sum());
    var substepDuration=reader.collectAllMetrics().stream().filter(m->m.getName().equals("gen_ai.agent.a2at.substep.duration")).findFirst().orElseThrow();
    assertEquals("s",substepDuration.getUnit());
    assertEquals(2,substepDuration.getHistogramData().getPoints().stream().mapToLong(p->p.getCount()).sum());
    var substepCount=reader.collectAllMetrics().stream().filter(m->m.getName().equals("gen_ai.agent.a2at.substep.count")).findFirst().orElseThrow();
    assertEquals(2,substepCount.getLongSumData().getPoints().stream().mapToLong(p->p.getValue()).sum());
    assertEquals("s",clientMetric.get(0).getUnit());
    assertEquals("s",streamMetric.get(0).getUnit());
    if (nativeMode) {
     var serverEntry=spans.getFinishedSpanItems().stream().filter(s->s.getName().equals("SendStreamingMessage") && s.getKind()==io.opentelemetry.api.trace.SpanKind.SERVER).findFirst().orElseThrow();
     assertEquals("notification-t",serverEntry.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("gen_ai.agent.a2at.extension.name")));
     var serverEvents=spans.getFinishedSpanItems().stream().filter(s->s.getName().equals("SendStreamingMessage-event") && s.getKind()==io.opentelemetry.api.trace.SpanKind.SERVER).toList();
     assertEquals(clientEventCount,serverEvents.size());
     for (var event : serverEvents) {
      assertNotNull(event.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("gen_ai.agent.a2a.task_id")));
      assertNotNull(event.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("gen_ai.agent.a2a.context_id")));
      assertNotNull(event.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("gen_ai.agent.a2a.response")));
     }
     var clientEnd=spans.getFinishedSpanItems().stream().filter(s->s.getName().equals("SendStreamingMessage-end") && s.getKind()==io.opentelemetry.api.trace.SpanKind.CLIENT).findFirst().orElseThrow();
     assertEquals("SendStreamingMessage",clientEnd.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("gen_ai.agent.a2a.operation.name")));
     assertNotNull(clientEnd.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("gen_ai.agent.a2a.response")));
     var serverEnd=spans.getFinishedSpanItems().stream().filter(s->s.getName().equals("SendStreamingMessage-end") && s.getKind()==io.opentelemetry.api.trace.SpanKind.SERVER).findFirst().orElseThrow();
     assertEquals("SendStreamingMessage",serverEnd.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("gen_ai.agent.a2a.operation.name")));
     assertNotNull(serverEnd.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("gen_ai.agent.a2a.response")));
    }
   } finally { System.clearProperty("demo.streaming.enabled"); }
  }
 }
}
