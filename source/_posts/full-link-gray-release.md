---
title: "灰度发布体系：流量染色与全链路灰度"
date: 2021-09-22 22:27:00
description: "只在网关切流不等于全链路灰度。从流量染色、上下文透传、线程与消息断点、泳道路由到验证回滚，比较网关、应用层与 Service Mesh 灰度的边界和数据兼容要求。"
categories:
  - 架构与分布式
tags:
  - 灰度发布
  - 微服务
cover: /img/covers/full-link-gray-release.svg
---

网关按 5% 权重把流量切到新版本，看起来灰度已经生效。上线后才发现新版本服务写出的缓存格式老版本读不懂，新服务调用的下游仍然是老版本，返回的数据结构根本没有覆盖新逻辑；更糟的是外部请求随手带一个 `X-Gray-Tag: gray` 就能被路由进灰度实例，测试数据差点写进线上。只灰入口不灰链路，得到的只是半吊子灰度：前半段跑新代码，后半段还是旧逻辑，验证结果没有意义。

全链路灰度要解决两个问题：给流量一个稳定且不可伪造的身份，让身份穿过每一次 RPC、线程切换和消息投递；同时保证灰度实例与基线实例共享的数据、缓存和消息仍然兼容。

<!-- more -->

## 为什么网关层灰度不够

网关层能做权重切流和按 Header 匹配，但它只掌握进入集群的第一跳。请求离开网关后，业务服务之间通过 HTTP 客户端或 RPC 调用，默认不会把入口的灰度标记带上；即使框架帮忙带上了，业务里只要用了线程池、`CompletableFuture`、定时任务或者消息队列，`ThreadLocal` 里的上下文立刻丢失，下游又回到默认版本。再往下，数据库、Redis 和 MQ 是所有实例共享的，新版本写入的数据结构和缓存键如果和老版本不兼容，回滚或基线流量读到时就会直接报错。

所以一个可用的灰度体系至少包含四部分：入口染色规则、上下文透传、按元数据路由、数据与消息兼容。任何一环缺失，灰度链路都会在某个节点悄悄“断”回基线版本，而且往往没有报错。

## 流量染色与上下文传递

染色标记的来源必须受控。常见策略是：网关先剥离外部请求里的同名 Header，防止用户伪造；然后按白名单账号、测试 Cookie 或稳定的比例规则写入内部标记，例如对用户 ID 做哈希取模，`hash(userId) % 100 < 5` 才进入灰度。用哈希而不是每次随机，是为了让同一个用户在一次会话里稳定命中同一版本；如果请求一半走新版、一半走旧版，购物车、会话和缓存很容易前后不一致。多语言服务参与链路时，哈希算法要选各语言都能复现的实现，不要依赖 JDK 默认的 `String.hashCode`。内部服务只信任网关写入的标记，并在处理请求的入口把它放进线程上下文。

```java
public final class GrayContext {
    private static final ThreadLocal<String> TAG = new NamedThreadLocal<>("gray-tag");

    public static void set(String tag) { TAG.set(tag); }
    public static String get() { return TAG.get(); }
    public static void clear() { TAG.remove(); }
}

@Component
public class GrayFilter extends OncePerRequestFilter {
    private static final String HEADER = "X-Gray-Tag";

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse resp,
                                    FilterChain chain) throws ServletException, IOException {
        String tag = req.getHeader(HEADER); // 网关已剥离外部伪造值并重新写入
        if (tag != null) {
            GrayContext.set(tag);
        }
        try {
            chain.doFilter(req, resp);
        } finally {
            GrayContext.clear(); // 容器线程会复用，不清理会污染下一个请求
        }
    }
}

public class GrayRequestInterceptor implements RequestInterceptor {
    @Override
    public void apply(RequestTemplate template) {
        String tag = GrayContext.get();
        if (tag != null) {
            template.header("X-Gray-Tag", tag); // Feign 调用继续向下透传
        }
    }
}
```

HTTP 侧用 Feign 或 RestTemplate 拦截器补 Header，Dubbo 这类 RPC 用 Attachment 透传，但不是把标记塞进一次调用就结束了。Dubbo 2.7 的标签路由要求消费端在每次调用前通过 `RpcContext` 放入 `dubbo.tag`，而且默认不会自动把上一跳收到的 attachment 带到下一跳，需要在消费端 Filter 或拦截器里从 `GrayContext` 重新写入；TagRouter 本身是严格隔离的，实例匹配不到时 `force=false` 会回退到无标签实例，`force=true` 直接抛无提供者异常。只靠一次网关入口设置，链路很快会在第二跳丢标。

真正容易漏的是线程边界：业务把任务提交给线程池后，执行线程没有请求上下文，染色标记直接丢失。Spring 的 `TaskDecorator` 可以在提交时捕获、执行时恢复、结束后清理：

```java
public class GrayTaskDecorator implements TaskDecorator {
    @Override
    public Runnable decorate(Runnable runnable) {
        String tag = GrayContext.get(); // 在提交线程捕获
        return () -> {
            String previous = GrayContext.get();
            try {
                if (tag != null) {
                    GrayContext.set(tag);
                }
                runnable.run();
            } finally {
                if (previous == null) {
                    GrayContext.clear();
                } else {
                    GrayContext.set(previous);
                }
            }
        };
    }
}
```

项目里线程池很多、不想逐个装饰时，可以用 `TransmittableThreadLocal` 替代普通 `ThreadLocal`，配合 `TtlExecutors` 装饰线程池，或者用 Java Agent 对已有线程池做增强；它的原理是在任务提交时抓取上下文、执行时恢复、结束后还原。消息队列是另一个断点：生产者在发送前把灰度标记写进消息 Header 或业务字段，消费者根据标记决定走哪个逻辑；异步消费默认应该按基线处理，除非明确需要灰度消费者。`CompletableFuture.supplyAsync` 默认使用公共 ForkJoinPool，`@Async` 和执行器任务、定时任务都要逐项确认，漏掉任何一个，灰度验证的样本就会被悄悄混入基线路径。

## 路由：标签路由与泳道

有了稳定传递的标签，下一步是让每个调用方按标签选择实例。应用层框架的做法是元数据路由：服务注册时，灰度实例带上 `version=gray` 或泳道标识；消费方负载均衡时从注册中心取实例列表，优先筛选标签匹配的实例。匹配不到时有两种策略：回退到基线实例，或者直接失败。回退看起来更友好，但在灰度验证场景下会让下游新逻辑没被覆盖，表面上发布成功，实际上新功能被偷偷跳过；对需要严格验证的核心链路，我倾向于失败并告警，至少让断点暴露出来。

泳道把同一组标签的服务实例绑成一条独立路径，请求进入哪条泳道，链路上的调用就尽量留在同一条泳道。Dubbo 2.7 的标签路由、Spring Cloud 体系里基于注册中心元数据的自定义负载均衡，都是这个思路。Service Mesh 的做法更统一：Sidecar 根据 VirtualService 里的 Header 匹配把请求打到对应 subset，业务代码不需要处理权重和路由规则，跨语言也一致。但要注意，Mesh 只负责“按 Header 路由”，Header 本身仍然要在应用层透传，跨进程调用时如果业务客户端没有把入口 Header 带上，下游 Sidecar 照样匹配不到；而且不在 Mesh 里的服务、传统虚机上的依赖不会自动接入，灰度链路同样会断。

| 方案 | 流量控制位置 | 优点 | 主要限制 |
| --- | --- | --- | --- |
| 网关层灰度 | 入口网关 | 实现简单，适合整站切换 | 只覆盖第一跳，下游无法按版本分流 |
| 应用层标签路由 | RPC/HTTP 客户端 SDK | 不依赖 Mesh，框架内控制精细 | 多语言需分别实现，规则分散在代码里 |
| Service Mesh 灰度 | Sidecar | 统一配置，跨语言一致 | 全链路需接入 Mesh，仍有 Header 透传问题 |

数据兼容是灰度能否回滚的底线。数据库变更遵循先扩展再收缩：新增列给默认值，新版本写双字段，老版本读不到时能回退；不要在同一版本里改列名或删列。缓存 Key 如果结构变化，加版本前缀或者提前双写，不能指望所有实例同时切换。消息体只增字段不减字段，消费方忽略未知字段；如果灰度逻辑必须独立消费，就从同一个 Topic 拆出独立的 Consumer Group，或者用独立 Topic，避免老版本消费者误解新消息。共享数据库时用影子表隔离的风险在于同步和事务复杂，多数团队会选择向后兼容加回滚预案。

## 验证、回滚与常见坑

灰度不是把流量切过去就结束，验证要先定好指标：灰度组与基线组同一时间窗口对比错误率、P99、业务成功率，样本量不够时不要急着放量。放量可以按 1%、5%、20% 逐步推进，每一步观察一段时间，触发阈值自动回滚。回滚动作要能在分钟级完成：把权重调回 0、销毁灰度实例，同时确认灰度期间写入的数据对老版本可读，这正是前面强调数据兼容的原因。Spinnaker 的 Kayenta、Argo Rollouts 或自建的配置中心脚本都能做自动分析，但指标口径要先和业务对齐，否则自动回滚会因为无关波动频繁误杀。

常见的坑集中在几个地方。Header 伪造，入口必须覆盖而不是追加外部传来的染色头，内网服务也不能假设请求一定来自网关，最好对内部标记加签名或按来源校验；`ThreadLocal` 清理，漏写 `finally` 时线程池复用会让普通用户请求莫名命中灰度，排查起来像幽灵；异步和 MQ 上下文丢失，表现是下游调用日志里灰度标记突然消失；比例规则不稳定，按请求随机导致同一用户来回切换版本；灰度实例只有一台，压测和真实流量都挤在一台机器上，性能数据没法代表全量；入口过滤器没有覆盖 Servlet 异步派发，异步请求再拿上下文时拿到的是空值。把这些断点列进发布检查表，逐条确认，比事后对着日志猜要省事得多。

## 参考文档

- [Martin Fowler — CanaryRelease](https://martinfowler.com/bliki/CanaryRelease.html)
- [Istio — Request Routing](https://istio.io/latest/docs/tasks/traffic-management/request-routing/)
- [Istio — Traffic Shifting](https://istio.io/latest/docs/tasks/traffic-management/traffic-shifting/)
- [Apache Dubbo 2.7 — Service Governance and Configuration Management](https://dubbo.apache.org/en/docs/v2.7/admin/ops/governance/)
- [Argo Rollouts — Canary](https://argoproj.github.io/argo-rollouts/features/canary/)
