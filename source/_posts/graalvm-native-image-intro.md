---
title: "GraalVM Native Image 初探"
date: 2022-02-23 22:06:00
description: "介绍 GraalVM Native Image 的 AOT 编译与封闭世界假设，演示 native-image 构建、反射与资源配置及代理追踪，分析启动时间与内存收益背后的吞吐、构建和框架兼容性代价。"
categories:
  - 后端开发
tags:
  - JVM
  - GraalVM
cover: /img/covers/graalvm-native-image-intro.svg
---

GraalVM Native Image 的卖点很容易理解：把 Java 应用在构建期编译成不依赖 JVM 的原生可执行文件，一个小服务的启动时间可以从秒级降到几十毫秒，常驻内存也往往按量级下降。但封闭世界假设会立刻带来另一类问题：反射、动态代理、资源和 JNI 如果在构建期不可见，构建可能照常通过，直到运行到对应分支才抛出 `ClassNotFoundException` 或 `NoSuchMethodException`。收益和限制几乎总是同时出现。

<!-- more -->

## AOT 编译与封闭世界假设

HotSpot JVM 执行 Java 代码时，先解释执行，再由 JIT 根据运行时的热点统计把字节码编译成本地机器码，所以越跑越快，但启动阶段要付出类加载、字节码验证和解释执行的成本。GraalVM Native Image 走的是另一条路：在构建期做静态分析，从入口方法出发找出所有可达的类和方法，提前把它们编译成目标平台的机器码，最后把代码、堆初始镜像和一个精简运行时（Substrate VM）链接成一个原生可执行文件。

这个方式依赖“封闭世界假设”：构建时必须知道运行期会用到的所有类。反射调用的类名如果藏在配置或字符串里，静态分析看不到；动态代理、JNI、`ServiceLoader` 加载、运行时读取的资源文件同样如此。因此把 jar 直接丢给 `native-image` 远远不够，构建时还要提供反射配置、代理配置、资源配置和 JNI 配置。如果缺少配置，有些问题在构建阶段不会暴露，只在运行到那条路径时才抛 `ClassNotFoundException` 或 `NoSuchMethodException`，所以原生二进制必须纳入集成测试，而且测试要覆盖真实调用路径。

另一个关键点是类初始化时机。Native Image 会对可达类做安全性分析，把判定为安全的类自动提前到构建期初始化；应用类默认在运行期初始化，也可以用 `--initialize-at-build-time` 和 `--initialize-at-run-time` 显式指定。如果某个类在静态块里读取了环境变量、时区、随机数或当前时间，又在构建期被初始化，这些值会被固化进可执行文件，运行时看起来像“配置不生效”。排查这类问题可以加 `-H:+PrintClassInitialization` 查看每个类是在构建期还是运行期初始化，以及原因。

## 构建过程与配置示例

在 GraalVM 21.3 社区版上，需要先用 `gu install native-image` 安装组件，应用先打成包含 Main-Class 的 fat jar，然后在目标平台上执行：

```bash
# 在安装好 native-image 组件的 GraalVM 21.3 社区版环境执行
# --no-fallback 表示遇到不支持的场景直接构建失败，而不是生成可能运行期才出问题的镜像
native-image --no-fallback -H:Name=config-service \
  -H:ReflectionConfigurationFiles=src/main/resources/reflect-config.json \
  -jar target/config-service-1.0.jar

ls -lh config-service
time ./config-service --server.port=8080
```

反射配置是一个 JSON 数组，列出需要保留的类及其可访问成员：

```json
[
  {
    "name": "com.example.config.AppConfig",
    "allDeclaredConstructors": true,
    "allDeclaredMethods": true,
    "allDeclaredFields": true
  },
  {
    "name": "com.example.plugin.PluginFactory",
    "methods": [{"name": "<init>", "parameterTypes": []}]
  }
]
```

配置里的 `<init>` 表示构造器，`methods`、`fields` 等字段不仅保留元数据，还允许运行期通过反射调用；只查询元数据的场景可以用带 `query` 前缀的属性来减小镜像体积。配置文件除了通过 `-H:ReflectionConfigurationFiles` 传入，也可以按约定放在 classpath 的 `META-INF/native-image/<group>/<artifact>/` 目录下，构建器会自动发现；多个配置文件可以合并使用。

手写配置很容易漏。GraalVM 提供了 `native-image-agent`，在 JVM 模式下跑一遍应用或测试时加上 `-agentlib:native-image-agent=config-output-dir=...`，它会记录运行过程中发生的反射、资源访问、JNI 和代理创建，生成 `reflect-config.json`、`resource-config.json`、`proxy-config.json`、`jni-config.json`。`-agentlib` 参数必须放在 `-jar` 或主类之前，多次运行不同测试场景时可以用 `config-merge-dir` 把结果合并到已有目录。这个方法的问题是“跑不到就不记录”，测试覆盖不到的异常分支、管理端点、定时任务可能仍然缺配置，所以生成的配置只能作为起点，后面还要结合日志和原生测试补全。Spring Native 0.x 这类框架集成也是类似思路，通过 `@NativeHint`、`@TypeHint` 等注解和构建插件生成提示，注解里也可以附带 `-H:+AddAllCharsets` 之类的原生构建选项。

如果开启了 JDK 动态代理，还需要 `proxy-config.json` 列出接口；资源文件要写进 `resource-config.json`，或者在命令里用 `-H:IncludeResources` 指定正则。字符集也常被忽略：裁剪后的运行时只带少量默认字符集，中文或特殊编码场景需要额外开启全部字符集支持，例如加上 `-H:+AddAllCharsets`。

## 收益、代价与适用场景

收益集中在启动和内存。原生镜像没有类加载、没有解释执行预热，可执行文件启动就是几十毫秒级，RSS 往往比 JVM 模式低一个量级，适合 CLI 工具、容器 init 进程、短生命周期任务和需要快速伸缩的小服务；按调用计费或冷启动敏感的环境能直接受益。

代价同样明显。没有 JIT 的运行时编译，长时间运行后的峰值吞吐通常不如同代 HotSpot JIT，GraalVM 企业版的 PGO 可以缩小差距但需要额外的 profile 流程；可执行文件体积比 jar 大，包含运行时和所有代码；构建一次要几分钟并且占用大量内存，CI 必须预留构建资源；垃圾收集器选择在 21.3 时期也比较有限，社区版默认只有 Serial GC，G1 需要企业版且仅支持 Linux AMD64，另有面向极短生命周期应用的 Epsilon GC。调试和性能分析工具不如 JVM 成熟，没有熟悉的 JVM 参数和远程诊断，线上排障方式要重新建设。它还把“什么时候编译”从运行期挪到了构建期，镜像产物体积和构建环境成为 CI 必须管理的一部分。

所以选型要看服务的生命周期和流量形态。一个跑几天的小服务、低频请求的配置中心客户端，或者预算按函数调用计费的无服务器场景，启动和内存的收益能直接换算成使用体验与成本。反过来，一个常驻数天、CPU 密集、吞吐敏感的在线服务，JVM 的 JIT 在预热后更占优势，强行原生化只会让峰值性能下降、排障变难。

## 平台绑定、第三方库与构建环境

原生镜像与目标平台强绑定，产物依赖目标操作系统的架构和 libc，构建和运行最好放在同一基础镜像的容器里完成，不要尝试在开发机上编出所有平台的二进制。反射、资源和代理配置缺失前文已经说过，另一个常见问题是动态生成字节码：运行期拼类、CGLIB 动态代理、脚本引擎这类能力在封闭世界里很难工作，需要在构建期替换实现或使用框架提供的 AOT 版本。第三方库也要提前验证，尤其是依赖反射扫描 classpath 的序列化库、ORM 和校验框架；Jackson 这类库经常需要把配置类、DTO 和自定义反序列化器逐类登记。

还有一个容易低估的点是构建环境。Native Image 构建阶段内存占用大、耗时长，jar 里多一个扫描 classpath 的依赖就可能把构建时间拉长很多；如果准备把它放进发布流水线，构建时间和构建机内存要按镜像维度单独评估，不能拿普通 `mvn package` 的时间来估算。

2022 年初，GraalVM Native Image 已经可以稳定用于不少小工具和轻量服务，但 Spring 生态的完整支持仍依赖 Spring Native 0.x 这类实验项目，离“加个插件就能无痛迁移”还有距离。比较务实的定位是把它当作特定场景的优化手段，别当默认部署方式；做可行性验证时同时测冷启动、常驻内存和压测后的稳定吞吐，再把反射配置纳入版本管理和回归测试，否则省下来的启动时间迟早在某次发布后的运行期异常里还回去。

## 参考文档

- [GraalVM 21.3 Native Image — Reflection Use in Native Images](https://www.graalvm.org/21.3/reference-manual/native-image/Reflection/)
- [GraalVM 21.3 Native Image — Assisted Configuration with Tracing Agent](https://www.graalvm.org/21.3/reference-manual/native-image/Agent/)
- [GraalVM 21.3 Native Image — Compatibility and Optimization Guide](https://www.graalvm.org/21.3/reference-manual/native-image/Limitations/)
- [Baeldung — Native Images with Spring Boot and GraalVM](https://www.baeldung.com/spring-native-intro#4-limitations)
- [Spring Blog — Spring Tips: The GraalVM Native Image Builder Feature](https://spring.io/blog/2020/04/16/spring-tips-the-graalvm-native-image-builder-feature/)
