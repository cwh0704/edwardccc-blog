---
title: "eBPF 实践：用 bpftrace 排查网络问题"
date: 2024-08-07 12:32:00
description: "用 bpftrace 在不重启服务的情况下统计 TCP 重传、连接延迟和套接字状态变化，说明内核观测点的原理、排查路径以及权限与开销边界。"
categories:
  - 云原生
tags:
  - eBPF
  - 排查
cover: /img/covers/ebpf-bpftrace-network-troubleshooting.svg
---

服务间调用延迟偶尔飙高，应用日志里只有几行超时，主机 CPU、内存和网卡流量都正常。tcpdump 抓包能做但开销大、分析慢，而且问题是间歇性的，抓十分钟未必抓得到。用 bpftrace 挂几段统计脚本，往往能把范围迅速缩到连接建立阶段或某个远端地址的 TCP 重传，而且不需要改代码、不需要重启服务。

<!-- more -->

## 原理：tracepoint、kprobe 与聚合 map

bpftrace 是 eBPF 的前端工具，脚本在运行时被编译成 BPF 字节码交给内核执行，事件触发时在虚拟机里运行并更新 BPF map，用户态再定期把 map 内容打印出来。整个过程不需要安装内核模块，也不需要目标进程配合。相比每次都把事件发到用户态，先在核内用 map 做计数和直方图聚合，能把高频事件的性能开销压下来。

常用挂载点有两类。tracepoint 是内核预先埋好的观测点，字段和格式属于相对稳定的接口，例如 `tcp:tcp_retransmit_skb`、`sock:inet_sock_set_state`、`syscalls:sys_enter_connect`；可以用 `bpftrace -lv 'tracepoint:sock:inet_sock_set_state'` 查看字段。kprobe 能挂到几乎任意内核函数入口和返回处，灵活但更依赖内核内部实现：函数可能被内联、改名，结构体字段在不同内核版本也可能变化。下面脚本里读取 `struct sock` 的地址字段需要内核开启 BTF（`/sys/kernel/btf/vmlinux` 存在）；老内核没有 BTF 时要换用 tracepoint 字段，或者用内核头文件编译、退回更粗的观测粒度。上线前最好在目标内核版本的测试机上先试跑，并确认内核是否提供对应的 tracepoint，较新内核上 `tcp:tcp_retransmit_skb` 直接带 `saddr`、`daddr`、`sport`、`dport`、`state` 字段，比 kprobe 读结构体稳。

## 几个马上能用的观测脚本

先看 TCP 重传。按远端地址、远端端口和本地端口聚合，每 5 秒打印并清空一次，避免长期运行把 map 撑大：

```bash
# 依赖 BTF 读取 struct sock 字段；这里只统计 IPv4，IPv6 要读 skc_v6_daddr.in6_u.u6_addr8
sudo bpftrace -e '
kprobe:tcp_retransmit_skb {
    $sk = (struct sock *)arg0;
    @retrans[ntop($sk->__sk_common.skc_daddr),
             bswap($sk->__sk_common.skc_dport),
             $sk->__sk_common.skc_num] = count();
}
interval:s:5 {
    print(@retrans);
    clear(@retrans);
}
'
```

`tcp_retransmit_skb` 大多在软中断或定时器上下文里执行，`comm`、`pid` 往往不是拥有这个 socket 的业务进程，所以脚本没有用 `comm` 做归因；`skc_dport` 是网络字节序，输出前要 `bswap`，`skc_num` 是本地端口、主机字节序。按 `local port` 看还能区分是哪个服务端口在重传。

再看连接建立耗时。`tcp_v4_connect` 只负责路由查找和发出 SYN，真正的三次握手等待发生在 `inet_stream_connect` 里，所以给 `tcp_v4_connect` 的 `kretprobe` 量耗时量不到 SYN 重传的等待，返回值小于 0 也只能说明发 SYN 之前就失败了。要量阻塞 `connect()` 的总耗时，应该挂系统调用入口和返回点：

```bash
# 统计阻塞 connect() 的总耗时与失败 errno；非阻塞 socket 的 EINPROGRESS(-115) 单独排除
sudo bpftrace -e '
tracepoint:syscalls:sys_enter_connect /comm == "java"/ {
    @start[tid] = nsecs;
}
tracepoint:syscalls:sys_exit_connect /@start[tid]/ {
    $us = (nsecs - @start[tid]) / 1000;
    if (args->ret == 0) {
        @connect_us[comm] = hist($us);
    }
    if (args->ret != 0 && args->ret != -115) {
        @connect_fail[comm, args->ret] = count();
    }
    delete(@start[tid]);
}
'
```

客户端侧出现的秒级长尾通常来自 SYN 重传：Linux 初始 RTO 约为 1 秒，之后指数退避，`tcp_syn_retries` 默认 6 次，总等待可以到一百多秒；服务端没监听时则很快返回 `ECONNREFUSED`（-111）。如果想区分握手阶段和其他系统调用等待，可以用 `sock:inet_sock_set_state` 跟踪 `SYN_SENT` 到 `ESTABLISHED` 或 `CLOSE` 的状态迁移：

```bash
# 记录进入 SYN_SENT(2) 时的 pid，避免状态迁移时 comm 已经变成软中断或其他任务
sudo bpftrace -e '
tracepoint:sock:inet_sock_set_state /args->newstate == 2/ {
    @syn_start[args->skaddr] = nsecs;
    @syn_pid[args->skaddr] = pid;
}
tracepoint:sock:inet_sock_set_state /(args->newstate == 1 || args->newstate == 7) && @syn_start[args->skaddr]/ {
    $key = args->skaddr;
    $p = @syn_pid[$key];
    @handshake_us[$p] = hist((nsecs - @syn_start[$key]) / 1000);
    delete(@syn_start[$key]);
    delete(@syn_pid[$key]);
}
'
```

第三个脚本观察发送路径阻塞。如果对端接收窗口很小、本机发送缓冲区满，`tcp_sendmsg` 会睡眠等待，耗时分布的长尾能反映网络背压。这个 kprobe 触发频率很高，务必加进程过滤或只开短时间：

```bash
sudo timeout 30 bpftrace -e '
kprobe:tcp_sendmsg /comm == "java"/ { @start[tid] = nsecs; }
kretprobe:tcp_sendmsg /@start[tid]/ {
    @sendmsg_us[comm] = hist((nsecs - @start[tid]) / 1000);
    delete(@start[tid]);
}
'
```

除了自己写脚本，系统自带的 `nstat` 和 `ss` 也能和 bpftrace 互相印证。bpftrace 解决“哪个进程、哪个远端、哪类事件”，内核计数器解决“全机总量是不是在涨”：

```bash
nstat -az TcpRetransSegs TcpExtTCPSynRetrans TcpExtTCPLostRetransmit TcpExtListenOverflows TcpExtListenDrops
ss -tin state established '( dport = :8443 )' | head -20
conntrack -S | head
cat /proc/sys/net/netfilter/nf_conntrack_count /proc/sys/net/netfilter/nf_conntrack_max
```

`nstat -az` 输出自启动以来的累计计数，隔一段时间采两次求差更有意义；`TcpExtTCPSynRetrans` 单独统计 SYN 重传，能和普通数据重传区分开。`ss -ti` 里的 `retrans`、`rtt`、`cwnd`、`send-q` 能看单条连接的重传和拥塞窗口；`conntrack -S` 里的 `insert_failed` 持续增加，或者 conntrack count 接近 max，往往意味着连接跟踪表满了。

## 一条常见的排查路径

假设现象是某些服务互调偶尔变慢，我会按这个顺序缩小范围：

1. 先看建连耗时直方图。如果 `sys_exit_connect` 出现明显的秒级长尾，同时 `connect_fail` 里有 ETIMEDOUT，再用 `inet_sock_set_state` 的握手分布确认卡在 SYN 阶段；如果失败以 ECONNREFUSED 为主，优先查对端进程是否存活、端口和探活配置。
2. 对比重传 map：重传只集中在某几个远端 IP，还是所有远端都有。只集中在个别节点，更像对方主机、安全组或链路上有问题；所有远端都重传，要查本机网卡、虚拟化网络或宿主机。看 `ss -ti` 的单连接重传和 RTT 可以辅助判断。
3. 如果全机 `TcpExtListenOverflows`、`ListenDrops` 在增长，说明服务端的 accept 队列满了，客户端 SYN 被丢弃后重传。这时要看应用的 accept 速度、backlog 配置和 `net.core.somaxconn`，而不是只盯着网络；`TcpExtTCPSynRetrans` 同时上涨也是佐证。
4. 如果只有大包重传、小包正常，怀疑 MTU 或路径 MTU 发现被中间设备阻断；如果 conntrack 的 `insert_failed` 增长，检查连接跟踪表容量和 NAT 规则。
5. 如果连接很快建成、重传很少但接口响应慢，再看 `tcp_sendmsg` 的长尾和 `ss -ti` 的发送队列，确认是应用写得太快把发送缓冲区打满，还是下游消费慢造成的背压。

这套方法的作用是快速把范围从“网络慢”收敛到一个具体阶段和一组对象，之后再用 tcpdump 抓特定地址的包、看交换机或云网络指标，效率比盲目抓包高得多。bpftrace 统计不到 DNS 解析耗时，也不覆盖用户态协议，如果 `connect` 之前有域名解析，应用日志或 `ss` 里看到的目标地址能帮助你排除这部分干扰。

## 边界、权限与开销

最重要的限制是权限和内核环境。加载 BPF 程序需要 `CAP_BPF`、`CAP_PERFMON` 或 root（旧内核仍依赖 `CAP_SYS_ADMIN`），部分内核开启了 lockdown 或 SELinux 限制后会直接拒绝；容器里运行还需要访问宿主机的内核视图，通常要共享 PID 命名空间、挂载 tracefs 和 `/sys/kernel/btf/vmlinux` 并授予相应 capability，生产环境不要为了排查随手给业务容器 `privileged`。内核版本差异也要提前考虑：没有 BTF 时结构体访问会编译失败，旧内核可能缺少某些 tracepoint；`kprobe` 依赖的内核函数在小版本更新后可能被内联，脚本报找不到符号时优先找对应的 tracepoint 替代。

开销方面，聚合在核内 map 中完成，计数本身不重，但事件触发频率决定代价。在每秒几万次调用的路径上挂 `tcp_sendmsg`，可能带来可观的额外延迟和丢事件，bpftrace 在环形缓冲区跟不上时会打印 `Lost N events` 警告，退出时汇总总丢失数，丢失比例高就说明结论不可靠。脚本里只保留需要的过滤条件，聚合 key 的基数要有限，像远端 IP 这种 key 最好配定时清空，否则长期运行会占满内存。调试完及时退出进程或者用 `timeout` 限定运行时间，不要把一次性脚本常驻在生产机器上；持续观测应该交给 node_exporter 的网络计数器、专门的 eBPF 指标采集器或服务网格的可观测组件。

观测本身也要遵守变更管理：记录执行过的脚本和参数，避免在高峰期对高 QPS 路径做无过滤的 kprobe。eBPF 让内核变得可编程，但要控制好影响范围，尤其在生产环境里，先用小范围、短时间验证结论，再决定是否扩大观测面。

## 参考文档

- [bpftrace Reference Guide](https://github.com/bpftrace/bpftrace/blob/master/docs/reference_guide.md)
- [Linux Kernel Documentation — Using the Linux Kernel Tracepoints](https://docs.kernel.org/trace/tracepoints.html)
- [Linux Kernel Source — TCP Trace Events](https://github.com/torvalds/linux/blob/master/include/trace/events/tcp.h)
- [capabilities(7) — Linux manual page](https://man7.org/linux/man-pages/man7/capabilities.7.html)
- [Brendan Gregg — Learn eBPF Tracing: Tutorial and Examples](https://www.brendangregg.com/blog/2019-01-01/learn-ebpf-tracing.html)
