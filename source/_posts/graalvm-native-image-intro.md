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

一个只做配置读取和健康检查的小服务，在 JVM 上启动要三四秒，占几百 MB 内存（本地示例环境）。我抱着试试看的心态用 GraalVM 21.3 的 native-image 编译，启动降到几十毫秒，常驻内存也只有几十 MB。但刚高兴没几分钟，应用启动就报反射找不到类，Jackson 反序列化配置对象失败——Native Image 的收益和限制基本都写在这个体验里了。

<!-- more -->

## AOT 编译与封闭世界假设

HotSpot JVM 执行 Java 代码时，先解释执行，再由 JIT 根据运行时的热点统计把字节码编译成本地机器码，所以越跑越快，但启动阶段要付出类加载、字节码验证和解释执行的成本。GraalVM Native Image 走的是另一条路：在构建期做静态分析，从入口方法出发找出所有可达的类和方法，提前把它们编译成目标平台的机器码，最后把代码、堆初始镜像和一个精简运行时（Substrate VM）链接成一个原生可执行文件。

这个方式依赖“封闭世界假设”：构建时必须知道运行期会用到的所有类。反射调用的类名如果藏在配置或字符串里，静态分析看不到；动态代理、JNI、`ServiceLoader` 加载、运行时读取的资源文件同样如此。因此 Native Image 不是把 jar 随便编译一下就行，而是要在构建时提供反射配置、代理配置、资源配置和 JNI 配置。如果缺少配置，有些问题在构建阶段不会暴露，只在运行到那条路径时才抛 `ClassNotFoundException` 或 `MethodNotFoundException`，所以原生二进制必须纳入集成测试。

另一个关键点是静态初始化。构建器会在构建期初始化某些类，如果静态块里读取了构建机的环境变量、时区、随机数或当前时间，这些值会被固化进可执行文件。排查这类问题时不能只看代码，还要看哪些类被标记为构建期初始化。

## 构建过程与配置示例

在 GraalVM 21.3 上，社区版需要先用 `gu install native-image` 安装组件，应用先打成包含 Main-Class 的 fat jar，然后在目标平台上执行：

```bash
# 在安装好 native-image 组件的 GraalVM 21.3 环境执行
# --no-fallback 表示遇到不支持的场景直接构建失败，而不是悄悄退回 JVM 模式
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

手写配置很容易漏。GraalVM 提供了 `native-image-agent`，在 JVM 模式下跑一遍应用或测试时加上 `-agentlib:native-image-agent=config-output-dir=...`，它会记录运行过程中发生的反射、资源访问和代理创建，生成对应的配置文件。这个方法的问题是“跑不到就不记录”，测试覆盖不到的异常分支、管理端点、定时任务可能仍然缺配置，所以生成的配置只能作为起点，后面还要结合日志和原生测试补全。Spring Native 0.x 这类框架集成也是类似思路，通过 `@NativeHint`、`@TypeHint` 等注解和构建插件自动生成提示。

如果开启了 JDK 动态代理，还需要 `proxy-config.json` 列出接口；资源文件要写进 `resource-config.json`，或者在命令里用 `-H:IncludeResources` 指定正则。字符集也常被忽略：裁剪后的运行时只带少量默认字符集，中文或特殊编码场景需要额外开启全部字符集支持，例如加上 `-H:+AddAllCharsets`。

## 收益、代价与适用场景

收益集中在启动和内存：没有类加载、没有解释执行预热，可执行文件启动就是几十毫秒级，RSS 往往比 JVM 模式低一个量级，适合 CLI 工具、容器 init 进程、短生命周期任务和需要快速伸缩的小服务。代价同样明显：没有 JIT，长时间运行后的峰值吞吐通常不如 HotSpot；可执行文件体积比 jar 大，包含运行时和所有代码；构建一次要几分钟并且占用大量内存；垃圾收集器选择比 HotSpot 少，当时以 Serial GC 为主；调试和性能分析工具也不如 JVM 成熟。它还把“什么时候编译”从运行期挪到了构建期，镜像产物体积和构建环境成为 CI 必须管理的一部分。

所以选型要看服务的生命周期和流量形态。一个跑几天的小服务、低频请求的配置中心客户端，或者预算按函数调用计费的无服务器场景，启动和内存的收益能直接换算成使用体验与成本。反过来，一个常驻数天、CPU 密集、吞吐敏感的在线服务，JVM 的 JIT 在预热后更占优势，强行原生化只会让峰值性能下降、排障变难。

## 踩坑清单与结论

原生镜像与目标平台强绑定，产物依赖目标操作系统的架构和 libc，构建和运行最好放在同一基础镜像的容器里完成，不要尝试在开发机上编出所有平台的二进制。反射、资源和代理配置缺失前文已经说过，另一个常见坑是动态生成字节码：运行期拼类、CGLIB 动态代理、脚本引擎这类能力在封闭世界里很难工作，需要在构建期替换实现或使用框架提供的 AOT 版本。第三方库也要提前验证，尤其是依赖反射扫描 classpath 的序列化库和 ORM。

2022 年初，GraalVM Native Image 已经可以用于不少小服务，但 Spring 生态的完整支持仍依赖 Spring Native 这类实验项目，离“加个插件就能无痛迁移”还有距离。我的结论是：把它当作特定场景的优化手段，而不是默认部署方式；做可行性验证时同时测冷启动、常驻内存和压测后的稳定吞吐，再把反射配置纳入版本管理和回归测试，否则省下来的启动时间迟早会在某次发布后的运行期异常里还回去。
