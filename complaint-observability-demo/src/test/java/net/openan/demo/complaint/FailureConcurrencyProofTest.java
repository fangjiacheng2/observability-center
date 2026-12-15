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
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.api.trace.StatusCode;
import io.opentelemetry.sdk.trace.SdkTracerProvider;
import io.opentelemetry.sdk.trace.export.SimpleSpanProcessor;
import io.opentelemetry.sdk.testing.exporter.InMemorySpanExporter;
import io.opentelemetry.sdk.testing.exporter.InMemoryMetricReader;
import io.opentelemetry.sdk.metrics.SdkMeterProvider;
import org.a2aproject.sdk.client.transport.spi.ClientTransport;
import org.a2aproject.sdk.server.requesthandlers.RequestHandler;
import org.a2aproject.sdk.server.ServerCallContext;
import org.a2aproject.sdk.spec.*;
import org.a2aproject.sdk.extras.opentelemetry.client.OpenTelemetryClientTransport;
import org.a2aproject.sdk.extras.opentelemetry.server.OpenTelemetryRequestHandlerDecorator;
import org.junit.jupiter.api.Test;
import java.lang.reflect.Proxy;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import java.util.concurrent.Flow;
import static org.junit.jupiter.api.Assertions.*;

class FailureConcurrencyProofTest {
 @Test void linksCrossTraceSourceWithoutChangingParent() {
  var exported=InMemorySpanExporter.create();
  try(var provider=SdkTracerProvider.builder().addSpanProcessor(SimpleSpanProcessor.create(exported)).build()) {
   var tracer=provider.get("source-link-proof");
   var source=tracer.spanBuilder("substep.plan").setNoParent().startSpan();
   var sourceContext=source.getSpanContext(); source.end();
   var event=tracer.spanBuilder("SendStreamingMessage-event").setNoParent().startSpan();
   try(var scope=event.makeCurrent()) {
    RestorationStreams.linkSource(Map.of("demo.source.trace_id",sourceContext.getTraceId(),"demo.source.span_id",sourceContext.getSpanId()));
   }
   event.end();
   var actual=exported.getFinishedSpanItems().stream().filter(s->s.getName().equals("SendStreamingMessage-event")).findFirst().orElseThrow();
   assertNotEquals(sourceContext.getTraceId(),actual.getTraceId());
   assertFalse(actual.getParentSpanContext().isValid());
   assertTrue(actual.getLinks().stream().anyMatch(link->link.getSpanContext().getTraceId().equals(sourceContext.getTraceId()) && link.getSpanContext().getSpanId().equals(sourceContext.getSpanId())));
  }
 }
 @Test void concurrentCancellationAndCompletionProduceOneEndSpan() throws Exception {
  var exported=InMemorySpanExporter.create(); var reader=InMemoryMetricReader.create();
  try(var metrics=SdkMeterProvider.builder().registerMetricReader(reader).build(); var provider=SdkTracerProvider.builder().addSpanProcessor(new net.openan.observability.A2AStreamCancellation())
      .addSpanProcessor(SimpleSpanProcessor.create(exported)).build(); var pool=Executors.newFixedThreadPool(2)) {
   var ctor=net.openan.observability.Observability.class.getDeclaredConstructor(io.opentelemetry.api.OpenTelemetry.class);
   ctor.setAccessible(true);
   var observe=ctor.newInstance(io.opentelemetry.sdk.OpenTelemetrySdk.builder().setTracerProvider(provider).build());
   for(int i=0;i<100;i++) {
    var upstream=new AtomicReference<Flow.Subscriber<? super StreamingEventKind>>();
    var downstream=new AtomicReference<Flow.Subscription>();
    Flow.Publisher<StreamingEventKind> source=subscriber->{ upstream.set(subscriber); subscriber.onSubscribe(new Flow.Subscription(){public void request(long n){} public void cancel(){}}); };
    RequestHandler handler=(RequestHandler)Proxy.newProxyInstance(RequestHandler.class.getClassLoader(),new Class<?>[]{RequestHandler.class},(p,m,a)->source);
    var decorated=new OpenTelemetryRequestHandlerDecorator(handler,provider.get("race"),OfficialServerStream.metricAdapter(metrics.get("a2a-java"))) {};
    var state=new OfficialServerStream.State();
    OfficialServerStream.wrap(decorated.onMessageSendStream(request("race"),new ServerCallContext(null,new HashMap<>(),Set.of())),observe,null,request("race"),state)
      .subscribe(new Flow.Subscriber<>(){public void onSubscribe(Flow.Subscription s){downstream.set(s);} public void onNext(StreamingEventKind v){} public void onError(Throwable e){} public void onComplete(){}});
    var barrier=new CyclicBarrier(2);
    var cancel=pool.submit(()->{try {barrier.await(); state.cancel("timeout");} catch(Exception e){throw new RuntimeException(e);}});
    var complete=pool.submit(()->{try {barrier.await(); upstream.get().onComplete();} catch(Exception e){throw new RuntimeException(e);}});
    cancel.get(5,TimeUnit.SECONDS); complete.get(5,TimeUnit.SECONDS);
   }
   assertEquals(100,exported.getFinishedSpanItems().stream().filter(s->s.getName().equals("SendStreamingMessage-end")).count());
   var duration=reader.collectAllMetrics().stream().filter(m->m.getName().equals("gen_ai.agent.a2a.streaming.duration")).findFirst().orElseThrow();
   assertEquals(100,duration.getHistogramData().getPoints().stream().mapToLong(p->p.getCount()).sum());
   duration.getHistogramData().getPoints().forEach(p -> {
    var outcome=p.getAttributes().get(AttributeKey.stringKey("a2a.stream.outcome"));
    assertTrue(Set.of("completed", "timeout").contains(outcome));
    assertEquals(outcome.equals("timeout") ? "timeout" : null,p.getAttributes().get(AttributeKey.stringKey("error.type")));
   });
  }
 }
 @Test void officialMeasurementWaitsForHttpOutcomeInEitherOrder() throws Exception {
  var reader=InMemoryMetricReader.create();
  try(var metrics=SdkMeterProvider.builder().registerMetricReader(reader).build(); var pool=Executors.newFixedThreadPool(2)) {
   for(int i=0;i<100;i++) {
    var state=new OfficialServerStream.State(true);
    var histogram=OfficialServerStream.metricAdapter(metrics.get("race-http"),state)
        .histogramBuilder("gen_ai.agent.a2a.streaming.duration").setUnit("s").build();
    var barrier=new CyclicBarrier(2);
    var measurement=pool.submit(()->{try {barrier.await(); histogram.record(1.0);} catch(Exception e){throw new RuntimeException(e);}});
    var failedWrite=pool.submit(()->{try {barrier.await(); state.finishHttp("cancelled");} catch(Exception e){throw new RuntimeException(e);}});
    measurement.get(5,TimeUnit.SECONDS); failedWrite.get(5,TimeUnit.SECONDS);
    state.finishHttp("completed");
   }
   var duration=reader.collectAllMetrics().stream().filter(m->m.getName().equals("gen_ai.agent.a2a.streaming.duration")).findFirst().orElseThrow();
   var points=duration.getHistogramData().getPoints(); assertEquals(1,points.size());
   var point=points.iterator().next(); assertEquals(100,point.getCount());
   assertEquals("cancelled",point.getAttributes().get(AttributeKey.stringKey("a2a.stream.outcome")));
  }
 }
 @Test void upstreamCompletionCannotCommitBeforeHttpWriteFailure() {
  var reader=InMemoryMetricReader.create();
  try(var metrics=SdkMeterProvider.builder().registerMetricReader(reader).build()) {
   var state=new OfficialServerStream.State(true);
   var histogram=OfficialServerStream.metricAdapter(metrics.get("ordered-http"),state)
       .histogramBuilder("gen_ai.agent.a2a.streaming.duration").setUnit("s").build();
   histogram.record(2.0);
   assertTrue(reader.collectAllMetrics().isEmpty());
   state.finishHttp("cancelled");
   var point=reader.collectAllMetrics().iterator().next().getHistogramData().getPoints().iterator().next();
   assertEquals(1,point.getCount()); assertEquals(2.0,point.getSum());
   assertEquals("cancelled",point.getAttributes().get(AttributeKey.stringKey("a2a.stream.outcome")));
  }
 }
 @Test void cancellationBeforeSubscriptionIsDeliveredOnce() {
  var state=new OfficialServerStream.State(); var calls=new AtomicInteger(); var reason=new AtomicReference<String>();
  state.cancel("timeout");
  state.bind(new Flow.Subscription() { public void request(long n) {} public void cancel() { calls.incrementAndGet(); reason.set(OfficialServerStream.outcome()); } });
  state.cancel("cancelled");
  assertEquals(1,calls.get()); assertEquals("timeout",reason.get());
 }
 static MessageSendParams request(String value) { return MessageSendParams.builder().message(Message.builder().messageId(value).role(Message.Role.ROLE_USER).parts(List.of(new TextPart("synthetic"))).metadata(Map.of("demo.task.object",value)).build()).build(); }
 @Test void concurrentClientEnrichmentStaysOnItsOwnSpan() throws Exception {
  var exported=InMemorySpanExporter.create();
  try(var provider=SdkTracerProvider.builder().addSpanProcessor(SimpleSpanProcessor.create(exported)).build(); var pool=Executors.newFixedThreadPool(8)) {
   ClientTransport inside=(ClientTransport)Proxy.newProxyInstance(ClientTransport.class.getClassLoader(),new Class<?>[]{ClientTransport.class},(p,m,a)->{
    Thread.yield(); return null; });
   var ctor=net.openan.observability.Observability.class.getDeclaredConstructor(io.opentelemetry.api.OpenTelemetry.class); ctor.setAccessible(true);
   var observe=ctor.newInstance(io.opentelemetry.sdk.OpenTelemetrySdk.builder().setTracerProvider(provider).build());
   var enriched=net.openan.observability.a2a.A2AClientSpanEnricher.wrap(inside,observe,(op,payload)->
    Map.of("extension.name","task-t","task.object",((MessageSendParams)payload).message().metadata().get("demo.task.object")));
   var client=new OpenTelemetryClientTransport(enriched,provider.get("concurrency-proof"));
   var futures=new ArrayList<Future<?>>(); for(int i=0;i<100;i++){ final String id="case-"+i; futures.add(pool.submit(()->{try {client.sendMessage(request(id),null);} catch(Exception e){throw new RuntimeException(e);}})); } for(var f:futures) f.get(10,TimeUnit.SECONDS);
   var spans=exported.getFinishedSpanItems(); assertEquals(100,spans.size()); var seen=new HashSet<String>(); for(var s:spans){var value=s.getAttributes().get(AttributeKey.stringKey("gen_ai.agent.a2at.task.object")); assertNotNull(value); assertTrue(seen.add(value));} assertEquals(100,seen.size());
  }
 }
 @Test void serverStreamTermination() throws Exception {
  for(String mode:List.of("complete","error","cancel","timeout")) {
   var exported=InMemorySpanExporter.create(); var cancelled=new AtomicBoolean(); var reader=InMemoryMetricReader.create();
   try(var metrics=SdkMeterProvider.builder().registerMetricReader(reader).build(); var provider=SdkTracerProvider.builder().addSpanProcessor(new net.openan.observability.A2AStreamCancellation()).addSpanProcessor(SimpleSpanProcessor.create(exported)).build()) {
    Flow.Publisher<StreamingEventKind> publisher=subscriber -> subscriber.onSubscribe(new Flow.Subscription(){ public void request(long n) {if(mode.equals("complete")) subscriber.onComplete(); if(mode.equals("error")) subscriber.onError(new IllegalStateException("synthetic")); if(mode.equals("timeout")) subscriber.onError(new TimeoutException("synthetic deadline"));} public void cancel(){cancelled.set(true);} });
    RequestHandler inside=(RequestHandler)Proxy.newProxyInstance(RequestHandler.class.getClassLoader(),new Class<?>[]{RequestHandler.class},(p,m,a)->{if(m.getName().equals("onMessageSendStream")){ Span.current().setAttribute("verify.object",((MessageSendParams)a[0]).message().metadata().get("demo.task.object").toString()); return publisher;} return null;});
    var handler=new OpenTelemetryRequestHandlerDecorator(inside,provider.get("stream-proof"),OfficialServerStream.metricAdapter(metrics.get("a2a-java"))) {};
    var stream=handler.onMessageSendStream(request(mode),new ServerCallContext(null,new HashMap<>(),Set.of()));
    var ctor=net.openan.observability.Observability.class.getDeclaredConstructor(io.opentelemetry.api.OpenTelemetry.class); ctor.setAccessible(true);
    var observe=ctor.newInstance(io.opentelemetry.sdk.OpenTelemetrySdk.builder().setTracerProvider(provider).build());
    stream=OfficialServerStream.wrap(stream,observe,null,request(mode),new OfficialServerStream.State());
    stream.subscribe(new Flow.Subscriber<StreamingEventKind>(){public void onSubscribe(Flow.Subscription s){if(mode.equals("cancel")){s.cancel();s.cancel();}else s.request(1);} public void onNext(StreamingEventKind e){} public void onError(Throwable e){} public void onComplete(){}});
    var spans=exported.getFinishedSpanItems(); assertEquals(2,spans.size()); var entry=spans.stream().filter(s->s.getName().equals("SendStreamingMessage")).findFirst().orElseThrow(); var end=spans.stream().filter(s->s.getName().endsWith("-end")).findFirst().orElseThrow();
    assertEquals("SendStreamingMessage",end.getAttributes().get(AttributeKey.stringKey("gen_ai.agent.a2a.operation.name")));
    if (mode.equals("cancel")) assertEquals(Boolean.TRUE,end.getAttributes().get(AttributeKey.booleanKey("a2a.stream.cancelled")));
    if (mode.equals("error")) assertEquals("java.lang.IllegalStateException",end.getAttributes().get(AttributeKey.stringKey("error.type")));
    if (mode.equals("timeout")) assertEquals("java.util.concurrent.TimeoutException",end.getAttributes().get(AttributeKey.stringKey("error.type")));
    assertEquals(mode,entry.getAttributes().get(AttributeKey.stringKey("verify.object"))); assertEquals(mode.equals("error")||mode.equals("timeout")?StatusCode.ERROR:StatusCode.OK,end.getStatus().getStatusCode()); assertTrue(end.getLinks().stream().anyMatch(link->link.getSpanContext().getSpanId().equals(entry.getSpanId()))); if(mode.equals("cancel"))assertTrue(cancelled.get());
    var collected=reader.collectAllMetrics().stream().filter(m->m.getName().equals("gen_ai.agent.a2a.streaming.duration")).toList();
    assertEquals(1,collected.size(),mode);
    if (!collected.isEmpty()) {
     var metric=collected.get(0); assertEquals("s",metric.getUnit()); assertEquals("a2a-java",metric.getInstrumentationScopeInfo().getName());
     var points=metric.getHistogramData().getPoints(); assertEquals(1,points.size()); var point=points.iterator().next();
     assertEquals(1,point.getCount()); assertTrue(point.getSum()>=0);
     assertEquals("SendStreamingMessage",point.getAttributes().get(AttributeKey.stringKey("gen_ai.agent.a2a.operation.name")));
     assertEquals("a2a",point.getAttributes().get(AttributeKey.stringKey("gen_ai.system")));
     assertEquals(mode.equals("error")||mode.equals("timeout")?"error":null,point.getAttributes().get(AttributeKey.stringKey("error.type")));
     assertEquals(mode.equals("complete")?"completed":mode.equals("cancel")?"cancelled":"error",point.getAttributes().get(AttributeKey.stringKey("a2a.stream.outcome")));
    }
   }
  }
 }
}
