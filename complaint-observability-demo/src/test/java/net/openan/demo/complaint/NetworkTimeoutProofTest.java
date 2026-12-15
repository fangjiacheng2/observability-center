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
import io.opentelemetry.sdk.testing.exporter.*;
import io.opentelemetry.sdk.metrics.*;
import java.net.*;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;
class NetworkTimeoutProofTest {
 @org.junit.jupiter.api.RepeatedTest(3) void streamReadTimeout() throws Exception {

  var exported=InMemorySpanExporter.create(); var reader=InMemoryMetricReader.create();
  var meterBuilder=SdkMeterProvider.builder().registerMetricReader(reader);
  String endpoint=System.getenv("A2A_METRIC_TEST_OTLP_ENDPOINT");
  if (endpoint != null && !endpoint.isBlank()) {
   var exporter=io.opentelemetry.exporter.otlp.metrics.OtlpGrpcMetricExporter.builder().setEndpoint(endpoint).build();
   meterBuilder.setResource(io.opentelemetry.sdk.resources.Resource.getDefault().merge(io.opentelemetry.sdk.resources.Resource.create(io.opentelemetry.api.common.Attributes.of(io.opentelemetry.api.common.AttributeKey.stringKey("service.name"),"a2a-network-timeout-proof",io.opentelemetry.api.common.AttributeKey.stringKey("service.instance.id"),UUID.randomUUID().toString()))));
   meterBuilder.registerMetricReader(io.opentelemetry.sdk.metrics.export.PeriodicMetricReader.builder(exporter).build());
  }
  try(var provider=SdkTracerProvider.builder().addSpanProcessor(SimpleSpanProcessor.create(exported)).build(); var meter=meterBuilder.build(); var socket=new ServerSocket(0,20,InetAddress.getByName("127.0.0.1"))) {
   var otel=OpenTelemetrySdk.builder().setTracerProvider(provider).setMeterProvider(meter).build();
   var ctor=net.openan.observability.Observability.class.getDeclaredConstructor(OpenTelemetry.class);ctor.setAccessible(true);var observe=ctor.newInstance(otel);
   var method=HttpMockAgentServer.class.getDeclaredMethod("buildAgentCard",String.class,String.class);method.setAccessible(true);var card=(org.a2aproject.sdk.spec.AgentCard)method.invoke(null,"timeout-agent","http://127.0.0.1:"+socket.getLocalPort());
   var peer=Executors.newSingleThreadExecutor();var accepted=new CountDownLatch(1);var future=peer.submit(()->{try(var connection=socket.accept()){accepted.countDown();Thread.sleep(3500);} catch(Exception e){throw new RuntimeException(e);}});
   var message=org.a2aproject.sdk.spec.Message.builder().messageId("network-timeout").role(org.a2aproject.sdk.spec.Message.Role.ROLE_USER).parts(new org.a2aproject.sdk.spec.TextPart("test")).metadata(Map.of("demo.skill","Leased-Line Complaint Restoration","demo.extension.name","notification-t","demo.run_id","network-timeout")).build();
   var ex=assertThrows(IllegalStateException.class,()->new SocketA2AJavaClientRuntime(1,observe).sendMessage(card,org.a2aproject.sdk.spec.MessageSendParams.builder().message(message).build(),null,null,null)); assertTrue(accepted.await(3,TimeUnit.SECONDS));
   Thread.sleep(1500);provider.forceFlush().join(5,TimeUnit.SECONDS);future.get(6,TimeUnit.SECONDS);peer.shutdownNow();
   var entry=exported.getFinishedSpanItems().stream().filter(s->s.getName().equals("SendStreamingMessage")).findFirst().orElseThrow();
   var end=exported.getFinishedSpanItems().stream().filter(s->s.getName().equals("SendStreamingMessage-end")).findFirst().orElseThrow();
   assertEquals(io.opentelemetry.api.trace.StatusCode.OK,entry.getStatus().getStatusCode());
   assertEquals("SendStreamingMessage",entry.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("gen_ai.agent.a2a.operation.name")));
   assertEquals(io.opentelemetry.api.trace.StatusCode.ERROR,end.getStatus().getStatusCode());
   assertNotNull(end.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("error.type")));
   assertEquals("SendStreamingMessage",end.getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("gen_ai.agent.a2a.operation.name")));
   assertTrue(end.getLinks().stream().anyMatch(link->link.getSpanContext().getSpanId().equals(entry.getSpanId())));
   var streamMetric=reader.collectAllMetrics().stream().filter(m->m.getName().equals("gen_ai.agent.a2a.streaming.duration")).findFirst().orElseThrow();
   assertEquals("error",streamMetric.getHistogramData().getPoints().iterator().next().getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("error.type")));
   var metric=reader.collectAllMetrics().stream().filter(m->m.getName().equals("gen_ai.client.operation.duration")).findFirst().orElseThrow();
   assertEquals(1,metric.getHistogramData().getPoints().stream().mapToLong(p->p.getCount()).sum());
   assertEquals("error",metric.getHistogramData().getPoints().iterator().next().getAttributes().get(io.opentelemetry.api.common.AttributeKey.stringKey("error.type")));
   assertTrue(meter.forceFlush().join(10,TimeUnit.SECONDS).isSuccess());
  }
 }
}
