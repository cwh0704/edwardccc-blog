---
title: "eBPF 入门：不用改代码观察内核"
date: 2023-11-08 22:40:00
description: "介绍 eBPF 的程序类型、映射与 verifier 机制，用 bpftrace 观察系统调用、TCP 重传和调度延迟，并总结内核版本、开销与权限方面的适用边界。"
categories:
  - 云原生
tags:
  - eBPF
  - Linux
cover: /img/covers/ebpf-intro-kernel-observability.svg
---

应用日志和 JVM 指标都正常、CPU 使用率也不高，请求却偶尔出现几百毫秒的延迟毛刺，这类问题往往落在常规指标覆盖不到的内核路径上：运行队列排队、TCP 重传、文件系统等待或锁竞争。eBPF 让用户态程序在受控前提下挂到内核钩子上执行，不用改业务代码、不用装内核模块，就能把这些路径上的行为观察清楚。使用前需明确挂载点、目标内核条件、采集开销与撤除方式；观测范围按故障假设限定到调度、网络或文件访问路径。

<!-- more -->

## eBPF 程序在内核里怎么跑

写好的 eBPF 程序通常是受限制的 C 代码或 bpftrace 脚本，编译成 eBPF 字节码后，通过 `bpf()` 系统调用加载进内核。内核里的 verifier 会做静态检查：不能访问任意内存、循环必须有界、辅助函数（helper）必须在白名单内、单个程序栈空间不超过 512 字节。较新的内核把 verifier 的复杂度上限提高到 100 万条已处理指令，有界循环支持从 5.3 才开始，早期内核能写的程序形态受限得多。

校验通过后，程序会被 JIT 编译成机器码，附加到指定的钩子点。

可挂载的钩子点很多，常见的有几类：kprobe/kretprobe 挂在几乎任意内核函数入口和返回处，适合诊断，但内核函数不是稳定 ABI；uprobe 挂在用户态二进制函数上；tracepoint 是内核预定义的稳定跟踪点，字段相对固定；XDP 和 tc 挂在网卡收发包路径上，用于过滤和转发；cgroup 和 socket filter 可以在容器或套接字层做策略。

程序之间、内核与用户态之间通过 map 交换数据，map 有哈希表、数组、LRU 哈希、ring buffer 等类型，聚合统计就依赖这些结构。

为了跨内核版本运行，现代 eBPF 工具链依赖 BTF（内核的类型信息）和 CO-RE 重定位：编译一次，加载时根据目标内核的实际结构布局调整字段偏移。这要求内核开启 BTF，常见于 5.x 内核。只有一个静态二进制的设备上，kprobe 仍然可用，但挂的内核函数名可能随版本变化。

## 用 bpftrace 做第一轮排查

bpftrace 把脚本编译、加载和输出封装成一行命令，适合临时排查。观察哪个进程最频繁地打开文件：

```bash
sudo bpftrace -e 'tracepoint:syscalls:sys_enter_openat {
  @opens[comm] = count();
}'
```

统计 openat 调用的耗时分布，需要同时挂入口和出口，用 tid 关联时间戳，避免多线程互相覆盖：

```bash
sudo bpftrace -e '
tracepoint:syscalls:sys_enter_openat { @start[tid] = nsecs; }
tracepoint:syscalls:sys_exit_openat /@start[tid]/ {
  @open_us = hist((nsecs - @start[tid]) / 1000);
  delete(@start[tid]);
}'
```

输出是一张微秒级的直方图。如果文件来自 Page Cache，大部分会落在很低的桶里；如果出现大量毫秒级样本，再去看是不是网络存储或磁盘 IO 的问题。`/@start[tid]/` 是过滤条件，只有入口事件记录过时间戳才统计，避免异常路径产生负数误差。

观察 TCP 重传，可以按目标地址和端口计数。注意 `tcp:tcp_retransmit_skb` 这个 tracepoint 的地址字段是 4 字节数组，IPv4 用 `daddr`，IPv6 在 `daddr_v6` 里，先加 `family == 2` 过滤并用 `ntop` 转成可读地址：

```bash
sudo bpftrace -e '
tracepoint:tcp:tcp_retransmit_skb /args->family == 2/ {
  @retrans[ntop(args->daddr), args->dport] = count();
}'
```

重传很多时候发生在软中断或定时器上下文，`comm` 和 `pid` 可能是 `swapper` 和 0，所以按连接元组聚合比按进程归属更有意义。写脚本前可以用 `bpftrace -lv 'tracepoint:tcp:tcp_retransmit_skb'` 列出字段名和类型，不同内核版本字段有增减时先看这里。

再比如怀疑调度延迟，可以粗略统计从任务被唤醒到真正被调度上 CPU 的等待时间：

```bash
sudo bpftrace -e '
tracepoint:sched:sched_wakeup { @wake[args->pid] = nsecs; }
tracepoint:sched:sched_switch /@wake[args->next_pid]/ {
  @runq_us = hist((nsecs - @wake[args->next_pid]) / 1000);
  delete(@wake[args->next_pid]);
}'
```

这个示例做了简化，没有处理任务迁移、`sched_wakeup_new` 和丢失配对的边界，但足以判断是否存在普遍的排队延迟。实际排查时，bpftrace 自带的 tools 目录里还有 `runqlat`、`biolatency`、`execsnoop` 等现成脚本，BCC 项目也提供了一套常用工具，先跑现成的，不够再自己写。

## 从一行命令到生产可观测

bpftrace 适合本地诊断，长期部署的采集器通常用 libbpf 或 BCC 写成 C/Go/Rust 程序，并且要专门设计开销控制。几个原则：

- 优先用 tracepoint 和稳定的辅助接口。kprobe 挂在内核函数名上是版本相关的，升级内核后可能挂不上或者取到的参数变了。CO-RE 解决字段布局变化问题，但不解决函数被内联或改名的问题。
- 热点路径只做聚合，不做逐事件输出。在高频函数上 `printf` 每条事件会把性能拖垮，应该写入 map 做计数、直方图或采样。map 的 key 基数要可控，用 pid、连接元组做 key 时，长时间运行前要考虑清理和容量上限，避免内存持续增长；可选 LRU map 或定时在用户态淘汰。
- 关注探针本身的性能影响。在每秒几十万次的调用上每两次挂一个 kprobe，可能带来可观的 CPU 开销。先在测试环境或单台实例上验证，并观察 CPU 使用率和延迟变化。5.8 之后的内核可以用 ring buffer 替代旧的 perf buffer，共享内存映射、按需唤醒，内存占用更少，适合作为事件传输通道。
- 容器环境需要额外准备。在容器里跑采集程序，通常需要 `CAP_BPF` 和 `CAP_PERFMON`（旧内核或图省事时直接用 `CAP_SYS_ADMIN`），挂载宿主机的 `/sys/kernel/btf`，并共享宿主 PID 命名空间才能看到其他容器的进程；挂 XDP 或 tc 程序还需要 `CAP_NET_ADMIN`。把 eBPF 程序当作特权代码管理，限制谁能部署，脚本来源要可审计。
- 权限与安全边界。非特权用户可以关闭 eBPF 的加载权限，`kernel.unprivileged_bpf_disabled` 通常为 1 或 2，生产节点应保持关闭。eBPF 程序能看到内核内存和网络内容，权限模型比普通监控代理更敏感，不要把加载接口暴露给普通业务账号。

## 不该把 eBPF 当监控平台

eBPF 不是监控平台的替代品。需要长期保留、跨节点聚合的指标，用 Prometheus 配合应用和系统 exporter 更合适；eBPF 的长处是回答“现在这台机器上到底发生了什么”。同一个卡顿问题，指标只能告诉你延迟分位数上升，eBPF 能进一步区分是磁盘等待、锁竞争、调度排队还是网络重传。

另外，verifier 报错信息有时不够直观，比如 `invalid bpf_context access` 往往意味着读错了 tracepoint 的字段名或者少了空指针检查；写复杂脚本前先看 `bpftool btf dump file /sys/kernel/btf/vmlinux format c` 或对应 tracepoint 的 format 文件，确认字段和类型。内核版本升级后，自研脚本要重新回归一遍，别把排查工具变成新的故障源。

先由指标发现异常，再用 eBPF 对照调度、文件系统或网络事件，定位完成后撤除临时脚本。常驻采集继续检查探针的 CPU 与内存开销，指标按已有监控体系长期保留并跨节点聚合。

## 参考文档

- [Linux Kernel Documentation — eBPF verifier](https://docs.kernel.org/bpf/verifier.html)
- [Linux Kernel Documentation — BPF maps](https://docs.kernel.org/bpf/maps.html)
- [Linux Kernel Documentation — BPF Type Format (BTF)](https://docs.kernel.org/bpf/btf.html)
- [bpftrace Reference Guide](https://github.com/bpftrace/bpftrace/blob/master/docs/reference_guide.md)
- [Brendan Gregg — A thorough introduction to bpftrace](https://www.brendangregg.com/blog/2019-08-19/bpftrace.html)
