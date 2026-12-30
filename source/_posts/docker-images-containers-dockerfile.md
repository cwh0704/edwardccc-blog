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

应用装进镜像后，构建变慢、数据丢失、停机被强杀经常一起出现。构建阶段决定带入哪些文件，运行阶段决定进程能使用多少资源，两者需要分开验证。先用不依赖 Maven 的小程序复现镜像、可写层和信号，再把同样的约束应用到 Java 服务，排查时更容易区分应用故障与容器边界。

<!-- more -->

## 镜像层与进程隔离各管什么

### 可写层没有持久化承诺

镜像由只读层组成，容器在其上增加可写层。修改已有文件会触发写时复制，删除文件记录遮蔽标记，旧层的数据仍占镜像空间。在后续层删除安装包，无法抹去前一层已经保存的内容；下载、安装和清理临时文件应放在同一条构建指令中。

容器删除会丢掉可写层，命名卷则有独立生命周期。日志、上传文件和数据库目录需要明确挂载位置与备份责任。绑定宿主目录还受宿主权限约束，镜像中的用户编号与目录所有者不一致，会在启动后表现为权限不足，不能靠临时改成 root 掩盖问题。

namespace 隔离进程视图、网络和挂载点，cgroup 管理资源，两者都不提供独立内核。容器内的 root 仍可能拥有危险能力，挂载 Docker socket 相当于把守护进程控制权交给容器。可信镜像也应按需授予能力，不把特权模式当作通用排错开关。

| 对象 | 保存内容 | 删除后的边界 |
| --- | --- | --- |
| 镜像 | 应用与只读文件层 | 已运行的容器不会自动换版本 |
| 容器可写层 | 本次运行产生的修改 | 删除容器即丢失 |
| 命名卷 | 独立持久化数据 | 需显式管理清理与备份 |
| 构建缓存 | 中间步骤结果 | 可重建，不应保存唯一数据 |

## 用完整的小镜像观察构建缓存

### 只把运行产物带进最终阶段

实验要求 Linux、Docker 19.03 和可拉取的 Alpine 3.10.2 镜像，不依赖 Java 或包管理器安装。创建独立空目录，保存 `Dockerfile` 与 `run.sh`。构建阶段生成版本文件，运行阶段只复制版本文件和启动脚本，用来观察多阶段产物边界，并不模拟编译器的性能。

```dockerfile
FROM alpine:3.10.2 AS build
WORKDIR /out
RUN printf 'v1\n' > version
COPY run.sh /out/run.sh

FROM alpine:3.10.2
WORKDIR /app
RUN addgroup -S app && adduser -S -G app app
COPY --from=build /out/ /app/
USER app
ENTRYPOINT ["/bin/sh", "/app/run.sh"]
```

```sh
#!/bin/sh
set -eu
printf 'version=%s uid=%s\n' "$(cat /app/version)" "$(id -u)"
trap 'printf "stopped=term\n"; exit 0' TERM
while :; do
    sleep 1 &
    wait "$!" || :
done
```

缓存由指令和输入决定，前面的步骤变化会使后续步骤重新执行。并非所有指令都生成含文件数据的层，`ENV`、`USER` 等也会改变镜像配置。重复构建观察缓存命中，再修改脚本构建，版本文件步骤可复用，复制脚本及其后的步骤需要更新。

Java 项目应先复制依赖描述，再下载依赖，源码放在后续步骤。`.dockerignore` 排除 `.git`、本地 `target` 和日志，减少构建上下文与无关缓存失效；不要排除真正参与构建的文件。多阶段构建只减少运行镜像内容，不会替代单元测试，也不会让依赖下载自动可信。

基础镜像标签可能被重新指向，生产发布应记录拉取到的摘要。构建缓存加速重复工作，不能证明制品来自同一输入。需要比较两个构建时，同时保留源码版本、基础镜像摘要与构建参数，再核对最终镜像标识，避免把标签相同误认成内容相同。

## 本地验证资源、权限与停机

### 验证约束是否真的落到容器

运行时限制采用六十四兆内存与半个 CPU，文件系统只读，移除额外能力。程序只读版本文件并输出标准日志，无需开放端口或挂载可写目录。实验名称专用，不复用已有业务容器；清理时只删除这个名字，避免误删其他环境。

```bash
set -eu
docker build -t layer-demo:v1 .
docker build -t layer-demo:v1 .
docker run -d --name layer-demo -m 64m --cpus 0.5 \
  --read-only --cap-drop ALL --security-opt no-new-privileges layer-demo:v1
docker logs layer-demo
docker inspect layer-demo --format \
  'memory={{.HostConfig.Memory}} cpu={{.HostConfig.NanoCpus}} readonly={{.HostConfig.ReadonlyRootfs}}'
docker exec layer-demo id -u
if docker exec layer-demo sh -c 'printf test > /app/new-file'; then
  printf 'unexpected writable rootfs\n'; exit 1
else
  printf 'write_denied=yes\n'
fi
docker stop --time 3 layer-demo
docker logs layer-demo
docker inspect layer-demo --format 'exit={{.State.ExitCode}} oom={{.State.OOMKilled}}'
docker rm layer-demo
```

本地容器实测应核对这些字段。构建日志的耗时、缓存显示方式与运行中的内存用量受宿主环境影响，不作为固定性能指标；资源上限与退出状态可重复检查。输出中的编号由镜像内创建用户的结果决定，本实验编号为一百。

```text
version=v1 uid=100
memory=67108864 cpu=500000000 readonly=true
100
write_denied=yes
stopped=term
exit=0 oom=false
```

只读文件系统会暴露应用写临时目录的依赖。真实服务需要临时文件时，可单独给 `/tmp` 配置有容量限制的临时挂载，持久数据使用卷。资源限制也是独立检查项，应用能够启动不代表峰值工作集能放进限制，仍要覆盖启动、稳定运行和突发负载。

## PID 一号与 JVM 内存怎么配合

脚本实验用 shell 作为一号进程，并显式处理终止信号和等待子进程。真实 Java 服务更适合用 exec 形式直接启动，或让启动脚本最终执行 `exec java`。只写 shell 形式启动命令，信号可能停在 shell 上，超时后容器被强杀，日志里看不到应用的排空过程。

`docker stop` 发送镜像配置的停止信号，未配置时通常为 SIGTERM，宽限期结束才发送 SIGKILL。退出码一百三十七只能证明收到强杀，不能直接断定内存溢出；还要检查 `OOMKilled`、宿主日志和人工停止记录。一百四十三也可能来自正常的终止信号，不能只按非零退出码判断业务故障。

JDK 8u191 起的容器感知能读取支持的 cgroup 限制，较早的部分更新需要实验参数。容器感知不会使全部内存都变成堆：线程栈、元空间、直接内存与本地库仍要留预算。显式设置最大堆时，应让它低于容器上限，并用实际工作负载检查堆外增长。

Alpine 使用 musl，依赖本地库或字体的应用需要单独验证兼容性。镜像小不等于可用，运行阶段缺失动态库会在启动或特定功能调用时才暴露。选择基础镜像时，把体积、维护周期和本地依赖一起比较，不为了减少几个文件去移除排错必需的能力。

## 发布与回滚保存哪些东西

镜像不可变并不代表部署不可变。修改环境变量、挂载目录和资源限制，也可能让同一镜像行为不同。发布记录应把镜像摘要、运行参数和卷位置一起保存；回滚先停止新容器，再按旧摘要与旧参数重建，不能指望对运行容器重新打标签就恢复旧版本。

有卷的应用还受数据兼容性约束。新版本若修改数据格式，旧镜像即使能启动，也未必能读回已有数据。数据库迁移采取兼容式扩展，破坏性清理延后；镜像回滚与数据恢复分别演练，不把删除容器误当成回滚数据。

排障顺序可从镜像标识、主进程、退出状态、挂载权限逐步展开，再看应用日志与资源用量。标准输出也需要轮转，默认文件日志无限增长会耗尽宿主磁盘。上述小实验验证了本地构建与运行约束，没有覆盖 Java 负载、网络暴露或生产容量，服务上线仍需补齐相应测试。

### 构建输入与运行凭据分开保存

凭据进入构建上下文并被复制到镜像层后，后续层的删除不会清除旧层保存的内容。构建前检查输入范围，运行凭据通过受控挂载或环境配置提供，避免把私密文件写进镜像。环境变量也可能被有守护进程访问权的主体读取，因此镜像普通用户与宿主操作权限都要管理。

连接守护进程的权限通常比容器内用户权限更大，能够启动容器的人可能改变挂载与能力。非 root 用户、只读文件系统和能力裁剪分别减少不同风险，不能互相替代。共享构建机上不向普通任务提供全部宿主目录，也不把业务应用接入守护进程接口。

资源实验证明配置值已经落地，不能替代实际负载的容量评估。日志、临时文件与卷空间属于独立预算，容器内存正常时宿主磁盘仍可能耗尽。发布前同时检查镜像层、日志轮转和持久目录，恢复时按原参数重建，避免仅换镜像却遗漏导致故障的运行配置。

## 参考文档

- [Docker Docs — Multi-stage builds](https://docs.docker.com/build/building/multi-stage/)
- [Docker Docs — Building best practices](https://docs.docker.com/build/building/best-practices/)
- [Docker Docs — Storage drivers](https://docs.docker.com/engine/storage/drivers/)
- [Docker Blog — Intro Guide to Dockerfile Best Practices](https://www.docker.com/blog/intro-guide-to-dockerfile-best-practices/)
- [Linux manual page — namespaces(7)](https://man7.org/linux/man-pages/man7/namespaces.7.html)
