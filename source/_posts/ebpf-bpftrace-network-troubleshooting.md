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

周五下午服务间调用延迟偶尔飙高，应用日志里只有几行超时，主机 CPU、内存和网卡流量都正常。tcpdump 抓包能做但开销大、分析慢，而且问题是间歇性的，抓十分钟未必抓得到。后来我在内核里用 bpftrace 挂了几段统计脚本，很快把范围缩到了连接建立阶段和特定远端地址的 TCP 重传。bpftrace 很适合这种不改代码、不重启服务的现场诊断。

<!-- more -->

## 原理：tracepoint、kprobe 与聚合 map

bpftrace 是 eBPF 的前端工具，脚本在运行时被编译成 BPF 字节码交给内核执行，事件触发时在虚拟机里运行并更新 BPF map，用户态再定期把 map 内容打印出来。整个过程不需要安装内核模块，也不需要目标进程配合。相比每次都把事件发到用户态，先在核内用 map 做计数和直方图聚合，能把高频事件的性能开销压下来。

常用挂载点有两类。tracepoint 是内核预先埋好的观测点，字段和格式属于相对稳定的接口，例如 `tcp:tcp_retransmit_skb`、`sock:inet_sock_set_state`、`syscalls:sys_enter_connect`；可以用 `bpftrace -lv 'tracepoint:sock:inet_sock_set_state'` 查看字段。kprobe 能挂到几乎任意内核函数入口和返回处，灵活但更依赖内核内部实现：函数可能被内联、改名，结构体字段在不同内核版本也可能变化。下面脚本里读取 `struct sock` 的地址字段需要内核开启 BTF（`/sys/kernel/btf/vmlinux` 存在），老内核可能要改成 `#include <net/sock.h>` 再编译，或者退回到 tracepoint 里选择更粗的字段。上线前最好在目标内核版本的测试机上先试跑。

## 三个马上能用的观测脚本

先看 TCP 重传。重传次数按进程和远端 IPv4 地址聚合，每 5 秒打印并清空一次，避免长期运行把 map 撑大：

```bash
# 依赖 BTF 读取 struct sock 字段；IPv6 地址需要另外读取 skc_v6_daddr
sudo bpftrace -e '
kprobe:tcp_retransmit_skb {
    $sk = (struct sock *)arg0;
    @retrans[comm, ntop($sk->__sk_common.skc_daddr)] = count();
}
interval:s:5 {
    print(@retrans);
    clear(@retrans);
}
'
```

再看连接建立耗时。`tcp_v4_connect` 对应主动发起连接的内核路径，返回值小于 0 表示失败，比如超时、ECONNREFUSED。用 `hist()` 展示的是微秒级分布，尾部的长耗时通常来自 SYN 重传，因为 TCP 初始重传超时约为 1 秒，再失败会指数退避：

```bash
sudo bpftrace -e '
kprobe:tcp_v4_connect { @start[tid] = nsecs; }
kretprobe:tcp_v4_connect /@start[tid]/ {
    $us = (nsecs - @start[tid]) / 1000;
    @connect_us[comm, retval >= 0] = hist($us);
    if (retval < 0) {
        @connect_fail[comm, retval] = count();
    }
    delete(@start[tid]);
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
nstat -az TcpRetransSegs TcpExtTCPLostRetransmit TcpExtListenOverflows TcpExtListenDrops
ss -tin state established '( dport = :8443 )' | head -20
conntrack -S | head
```

`nstat -az` 输出自启动以来的累计计数，隔一段时间采两次求差更有意义；`ss -ti` 里的 `retrans`、`rtt`、`cwnd` 能看单条连接的重传和拥塞窗口；`conntrack -S` 里的 `insert_failed` 持续增加，往往意味着连接跟踪表满了。

## 一条常见的排查路径

假设现象是某些服务互调偶尔变慢。我会按这个顺序缩小范围：

1. 先跑连接耗时直方图，看长尾是集中在建连还是已经建立连接后的数据阶段。如果 `tcp_v4_connect` 出现明显的秒级长尾，同时 `connect_fail` 有少量超时，重点转向 SYN 阶段。
2. 对比重传 map：重传只集中在某几个远端 IP，还是所有远端都有。只集中在个别节点，更像是对方主机、安全组或链路上有问题；所有远端都重传，要查本机网卡、虚拟化网络或宿主机。
3. 如果全机 `TcpExtListenOverflows`、`ListenDrops` 在增长，说明服务端的 accept 队列满了，客户端 SYN 被丢弃后重传。这时要看应用的 accept 速度、backlog 配置和 `somaxconn`，而不是只盯着网络。`inet_sock_set_state` 也能看到大量 `SYN_SENT → CLOSE` 或异常的连接状态迁移。
4. 如果只有大包重传、小包正常，怀疑 MTU 或路径 MTU 发现被中间设备阻断；如果 `conntrack -S` 的 `insert_failed` 增长，检查连接跟踪表容量和 NAT 规则。
5. 如果响应慢但重传很少，再看 `tcp_sendmsg` 的长尾，确认是应用写得太快把发送缓冲区打满，还是下游消费慢造成的背压。

这套方法的作用是快速把范围从“网络慢”收敛到一个具体阶段和一组对象，之后再用 tcpdump 抓特定地址的包、看交换机或云网络指标，效率比盲目抓包高得多。bpftrace 统计不到 DNS 解析耗时，也不覆盖用户态协议，应用层问题还是要结合 trace 和日志。

## 边界、权限与开销

最重要的限制是权限和内核环境。加载 BPF 程序需要 `CAP_BPF`、`CAP_PERFMON` 或 root，部分内核开启了 lockdown 或 SELinux 限制后会直接拒绝；在容器里运行需要共享宿主机的内核视图，通常要挂载 tracefs、使用 host PID 命名空间并授予相应 capability，生产环境不要为了排查随手给业务容器 `privileged`。内核版本差异也要提前考虑：没有 BTF 时结构体访问会编译失败，旧内核可能缺少某些 tracepoint；`kprobe` 依赖的内核函数在小版本更新后可能被内联，脚本报找不到符号时优先找对应的 tracepoint 替代。

开销方面，bpftrace 的聚合 map 是按 CPU 分片的，计数本身不重，但事件触发频率决定代价。在每秒几万次调用的路径上挂 `tcp_sendmsg`，可能带来可观的额外延迟和丢事件，bpftrace 退出时会打印实际触发次数和丢失次数，丢失比例高就说明结论不可靠。脚本里只保留需要的过滤条件，聚合 key 的基数要有限，像远端 IP 这种 key 最好配定时清空，否则长期运行会占满内存。调试完及时退出进程或者用 `timeout` 限定运行时间，不要把一次性脚本常驻在生产机器上；持续观测应该交给 node_exporter 的网络计数器、eBPF 指标采集器或服务网格的可观测组件。

最后提醒，观测本身要遵守变更管理：记录执行过的脚本和参数，避免在高峰期对高 QPS 进程做无过滤的 kprobe。eBPF 让内核变得可编程，但“看得见”不等于“可以随便看”，控制影响范围是工程使用它的一部分。
