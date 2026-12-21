---
title: "Docker 入门：镜像、容器与 Dockerfile 实践"
date: 2019-10-10 18:44:00
description: "从 namespace 与 cgroup 讲起，理解镜像分层和容器隔离原理，写出复用缓存、体积更小的多阶段 Dockerfile，并整理运行排错要点。"
categories:
  - 云原生
tags:
  - Docker
  - 容器
cover: /img/covers/docker-images-containers-dockerfile.svg
---

把 Spring Boot 应用做成容器镜像时，最常见的三个问题是：镜像体积大得离谱，改一行代码重新构建要等几分钟，容器跑一阵子就被杀掉而宿主机内存告警。它们分别对应镜像分层与构建缓存、Dockerfile 指令顺序、以及容器资源限制和 JVM 的配合。这三件事不了解，Dockerfile 只能照着模板抄。

<!-- more -->

## 容器到底隔离了什么

容器是宿主机上被隔离的一组进程，不是轻量虚拟机。Linux 通过 namespace 给进程独立的进程树（PID）、网络栈（NET）、挂载点（MNT）、主机名（UTS）、进程间通信（IPC）和用户（USER）；通过 cgroup 限制这组进程能用的 CPU、内存等资源。`docker exec` 进容器看到的仍然是宿主机内核，只是站在不同的 namespace 和 cgroup 里。

文件系统上，镜像由多层只读层叠加，容器启动时在最上面加一层可写层。读文件按层从上往下找，写文件时把文件从只读层复制到可写层再修改（copy-on-write），删除文件只是在可写层记一个 whiteout。容器删除后可写层里的内容都会丢失，需要持久化的数据必须挂 volume，不能只依赖容器内目录。

```bash
docker inspect demo-app --format '{{.State.Pid}}'   # 容器主进程在宿主机上的 PID
docker stats --no-stream demo-app                   # CPU、内存用量和限制
cat /sys/fs/cgroup/memory/memory.limit_in_bytes     # cgroup v1 下的内存上限
cat /sys/fs/cgroup/memory.max                       # cgroup v2 下的路径
```

容器的 1 号进程是启动的应用进程本身。如果 Dockerfile 用 shell 形式写 `CMD java -jar app.jar`，1 号进程会变成 `/bin/sh -c ...`，`docker stop` 发出的 SIGTERM 发给 shell，shell 不会可靠地转发给子进程，Java 进程收不到信号，只能等十秒后被 SIGKILL 强杀，优雅停机就无从谈起。另外 PID 1 还负责回收孤儿进程，应用会 fork 子进程时，建议用 exec 形式启动，或者给容器加 `--init` 由 tini 承担 PID 1 的职责。最直接的做法是让 Java 成为 PID 1，或者在脚本里写 `exec java ...`。

## 写好 Dockerfile：缓存与多阶段构建

Dockerfile 的每条指令生成一层，构建时只要某条指令及其依赖的层没变，就能复用缓存。Java 项目最容易写错的是 `COPY . .` 后面紧跟 `mvn package`：改任何源码都会让依赖下载和编译全部重来。顺序改成先把 `pom.xml` 拷进去下载依赖，再拷源码编译；同时用 `.dockerignore` 排除 `target`、`.git` 和 IDE 文件，否则本地构建产物会让构建上下文变大，还会让 COPY 层的缓存意外失效。

运行镜像没必要带着 Maven、源码和完整 JDK，多阶段构建可以在一个 Dockerfile 里保留编译环境、丢掉构建工具：

```dockerfile
# 构建阶段：只负责产出可执行 jar
FROM maven:3.6-jdk-8 AS build
WORKDIR /build
COPY pom.xml .
RUN mvn -B dependency:go-offline
COPY src ./src
RUN mvn -B package -DskipTests

# 运行阶段：只保留 JRE 和 jar
FROM openjdk:8-jre-alpine
RUN apk add --no-cache tzdata \
    && cp /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
    && echo "Asia/Shanghai" > /etc/timezone
WORKDIR /app
RUN addgroup -S app && adduser -S -G app app
COPY --from=build /build/target/app.jar /app/app.jar
RUN chown app:app /app/app.jar
USER app
ENV JAVA_OPTS="-Xms512m -Xmx512m -XX:+UseG1GC"
EXPOSE 8080
ENTRYPOINT ["sh", "-c", "exec java $JAVA_OPTS -jar /app/app.jar"]
```

这里的 `ENTRYPOINT` 用 shell 形式是为了让 `$JAVA_OPTS` 展开，前面加 `exec` 后 Java 会替换 shell 成为 1 号进程。也可以直接用 exec 形式启动 Java，用 `JAVA_TOOL_OPTIONS` 环境变量注入 JVM 参数，JVM 会自动读取，但启动日志会多一行 “Picked up JAVA_TOOL_OPTIONS”，排查时要留意。

如果基础镜像用 Alpine，注意它基于 musl libc 而非 glibc，依赖 JNI 本地库或需要字体渲染（导出图片、生成 Excel）的应用可能缺依赖，比如 fontconfig 或 libstdc++，报错通常表现为本地库加载失败，Java 层面看不到明确异常；这类应用更适合换 `-slim` 的 Debian 基础镜像。体积还能继续压：运行阶段只拷需要的 jar，不要拷整个 `target` 目录；`apk add` 和清理缓存放同一条 `RUN` 里，跨层删除不会减小前面那层的大小；用 `docker history` 查看每层大小，用固定版本 tag 或 digest 避免基础镜像漂移。

## 内存限制与退出码

内存是容器里最容易出问题的地方。老版 JDK 8（8u191 之前）默认不认识 cgroup 内存限制，仍按宿主机内存计算最大堆，容器被 OOM Killer 杀掉时应用日志里往往什么线索都没有。8u131 到 8u190 可以用实验参数 `-XX:+UnlockExperimentalVMOptions -XX:+UseCGroupMemoryLimitForHeap` 让 JVM 读取容器内存，默认最大堆约为 limit 的四分之一；8u191 起容器感知默认开启（`-XX:+UseContainerSupport`），默认 `-XX:MaxRAMPercentage=25.0`，可用 `-XX:MaxRAMPercentage=75.0` 或显式 `-Xmx` 调整。只按堆算还不够，Metaspace、线程栈、Code Cache、直接内存和 JVM 自身开销都要预留，容器 limit 要比 `-Xmx` 留出足够余量。

```bash
docker run -d --name demo-app \
  -p 127.0.0.1:8080:8080 \
  -m 1g --cpus 1.5 \
  -e JAVA_OPTS="-Xms512m -Xmx512m -XX:+UseG1GC" \
  -v /data/logs:/app/logs \
  --log-opt max-size=100m --log-opt max-file=3 \
  demo-app:1.0

docker logs -f --tail 200 demo-app
docker exec -it demo-app sh
```

几个细节：`EXPOSE` 只是声明端口，不会真的发布，`-p 127.0.0.1:8080:8080` 只绑定宿主机回环，生产前面通常还有反向代理或负载均衡。日志最好直接打到标准输出，由日志驱动或采集器统一收集；用默认 json-file 驱动又忘了轮转，容器日志会把磁盘写满，`--log-opt max-size` 这类限制要加上。容器退出码 137 是 128 + 9，表示收到 SIGKILL，最常见的原因是内存超限被 OOM Killer 杀掉，可以用 `docker inspect` 看 `State.OOMKilled`，或在宿主机 `dmesg` 里查 OOM 记录；退出码 143 是收到 SIGTERM，正常停机也会出现；退出码 1 则去看应用日志。镜像或参数改完结果不符时，先确认运行的是哪个镜像 ID，别在 `latest` 标签上反复 `docker run` 却用了本地旧缓存。

## 模板里固定的几条约定

容器化不只是把 jar 放进镜像：镜像分层影响构建速度和体积，namespace 与 cgroup 决定隔离和资源边界，PID 1 和信号决定应用能不能优雅退出。这几件事落到团队里，比较稳定的做法是维护一份基础 Dockerfile 模板：固定基础镜像版本，默认多阶段构建和 `.dockerignore`，运行阶段用非 root 用户，内存与 CPU limit 和 JVM 参数成套给出，日志统一走标准输出并配置轮转。模板里统一好，比每个人各抄一份更不容易漏项。提交前用 `docker history` 扫一遍层大小，再跑一次 `docker run -m` 确认 JVM 识别到的内存上限，很多问题在这一步就能暴露。

## 参考文档

- [Docker Docs — Multi-stage builds](https://docs.docker.com/build/building/multi-stage/)
- [Docker Docs — Building best practices](https://docs.docker.com/build/building/best-practices/)
- [Docker Docs — Storage drivers](https://docs.docker.com/engine/storage/drivers/)
- [Docker Blog — Intro Guide to Dockerfile Best Practices](https://www.docker.com/blog/intro-guide-to-dockerfile-best-practices/)
- [Linux manual page — namespaces(7)](https://man7.org/linux/man-pages/man7/namespaces.7.html)
