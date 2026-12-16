---
title: "Docker 入门：镜像、容器与 Dockerfile 实践"
date: 2019-10-10 18:44:00
description: "从命名空间与资源限制讲起，理解镜像分层和容器隔离原理，演示如何写出能复用缓存、体积更小的多阶段构建文件，并整理运行排错要点。"
categories:
  - 云原生
tags:
  - Docker
  - 容器
cover: /img/covers/docker-images-containers-dockerfile.svg
---

第一次把 Spring Boot 应用塞进容器时，我遇到三个问题：镜像有八百多兆，改一行代码重新构建要等四分钟，容器里的 Java 进程内存涨到宿主机开始告警。查完 `docker history` 和 `docker stats` 才明白，镜像分层、构建缓存和容器资源限制这三件事不懂，Dockerfile 就只能靠复制粘贴别人的模板。

<!-- more -->

## 容器到底隔离了什么

容器不是轻量虚拟机，它本质上是宿主机上被隔离的一组进程。Linux 通过 namespace 让进程看到独立的进程树（PID）、网络栈（NET）、挂载点（MNT）、主机名（UTS）、进程间通信（IPC）和用户（USER）；通过 cgroup 限制这组进程能用的 CPU、内存等资源。所以 `docker exec` 进容器看到的其实还是宿主机内核，只是站在不同的 namespace 里。

文件系统方面，镜像由多层只读层叠加而成，容器启动时在最上面加一层可写层。读文件按层从上往下找，写文件时把文件从只读层复制到可写层再修改（copy-on-write），删除文件也只是在可写层记一个 whiteout。这意味着容器删掉后可写层里的东西都没了，需要持久化的数据必须挂 volume，不能只依赖容器内目录。

```bash
docker inspect demo-app --format '{{.State.Pid}}'   # 拿到容器主进程在宿主机上的 PID
docker stats --no-stream demo-app                   # 查看 CPU、内存实时用量和上限
cat /sys/fs/cgroup/memory/memory.limit_in_bytes     # 进入容器后查看 cgroup 内存上限
```

容器的 1 号进程就是你启动的应用进程。如果 Dockerfile 用 shell 形式写 `CMD java -jar app.jar`，1 号进程变成 `/bin/sh -c ...`，`docker stop` 发出的 SIGTERM 会被 shell 拦下，Java 进程收不到，只能等十秒后被 SIGKILL 强杀，优雅停机就无从谈起。所以用 exec 形式让 Java 成为 PID 1，或者在脚本里用 `exec java ...`。

## 写好 Dockerfile：缓存与多阶段构建

Dockerfile 的每条指令都会生成一层，构建时只要某条指令及其依赖的层没变，就能复用缓存。Java 项目最怕的是 `COPY . .` 后面紧跟 `mvn package`：改任何源代码都会让依赖下载和编译全部重来。正确顺序是先把 `pom.xml` 拷进去下载依赖，再拷源码编译；再加个 `.dockerignore` 排除 `target`、`.git`、IDE 文件，否则本地构建产物会让上下文变大还污染缓存。

最终镜像没必要带着 Maven、源码和 JDK，多阶段构建能在同一个 Dockerfile 里把编译环境丢掉：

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
RUN apk add --no-cache tzdata && \
    cp /usr/share/zoneinfo/Asia/Shanghai /etc/localtime && \
    echo "Asia/Shanghai" > /etc/timezone
WORKDIR /app
COPY --from=build /build/target/app.jar /app/app.jar
ENV JAVA_OPTS="-Xms512m -Xmx512m -XX:+UseG1GC"
EXPOSE 8080
ENTRYPOINT ["sh", "-c", "exec java $JAVA_OPTS -jar /app/app.jar"]
```

这里用 shell 形式是为了让 `$JAVA_OPTS` 展开，但前面加了 `exec`，最终 Java 直接替换掉 shell 成为 1 号进程。如果用 Alpine 镜像，注意它基于 musl libc 而不是 glibc，依赖 JNI 本地库或者需要字体渲染（导出图片、生成 Excel）的应用可能缺依赖，比如 fontconfig，遇到 `NoClassDefFoundError` 之外的本地库报错时要先想到这一层。

体积还能再压：运行阶段用 JRE 不用 JDK，只拷需要的 jar 而不是整个 `target` 目录；Alpine 的 `apk add` 要在同一条 `RUN` 里完成并清缓存，因为跨层删除并不会减小前面那层的大小。查看每层大小用 `docker history demo-app:1.0`。

## 运行参数与排错

内存是容器里最容易出问题的地方。老版本 JDK（8u191 之前）不识别 cgroup 限制，JVM 会按宿主机内存计算默认堆，容器被 kill 时还以为是外部攻击。升级到 8u191+ 默认开启容器感知，或者显式传 `-XX:+UseContainerSupport` 并设置合理的 `-Xmx`，注意除了堆还有 Metaspace、线程栈、直接内存，容器 limit 要比 `-Xmx` 留出足够余量。

```bash
docker run -d --name demo-app \
  -p 127.0.0.1:8080:8080 \
  -m 1g --cpus 1.5 \
  -e JAVA_OPTS="-Xms512m -Xmx512m -XX:+UseG1GC" \
  -v /data/logs:/app/logs \
  demo-app:1.0

docker logs -f --tail 200 demo-app
docker exec -it demo-app sh
```

几个细节：`EXPOSE` 只是声明端口，不会真的发布，`-p 127.0.0.1:8080:8080` 只绑定本机回环，生产前面通常再挂一层反向代理或负载均衡。日志最好直接打到标准输出，由 `docker logs` 或日志采集器统一收集，不要在容器里只写文件然后忘了挂 volume。容器退出码 137 一般是被 SIGKILL 杀掉，常见原因是内存超过 limit 触发 OOM Killer，可以在宿主机 `dmesg | grep -i oom` 确认；退出码 1 则去看应用日志。调整镜像或参数后如果结果和预期不符，先确认运行的到底是哪个镜像标签，别在 `latest` 上反复 `docker run` 却拉到旧的本地缓存。

## 小结

容器化不是把 jar 放进一个镜像这么简单：镜像分层决定了构建速度和体积，namespace/cgroup 决定了隔离和资源边界，PID 1 和信号决定了应用能不能优雅退出。把 Dockerfile 的缓存顺序、镜像瘦身、资源限制和日志路径定成团队约定，比每个人照着博客抄一份更好的模板更有用。
