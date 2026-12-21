---
title: "Netty 入门：从 BIO 到 Reactor 线程模型"
date: 2019-11-11 12:32:00
description: "从阻塞 IO、多路复用与主从 Reactor 讲起，结合 Netty 4.1 示例解释 EventLoop、Pipeline、粘包解码、ByteBuf 生命周期和零拷贝机制。"
categories:
  - 后端开发
tags:
  - Netty
  - IO
cover: /img/covers/netty-bio-reactor-thread-model.svg
---

长连接推送类服务如果从 `ServerSocket` 加“一连接一线程”起步，连接数上升到几百上千后，线程栈和上下文切换的开销会很快吃掉 CPU；改成手写 NIO 的 `Selector` 循环，半包粘包、空轮询、SelectionKey 取消这些细节又很容易写出 bug。Netty 4.1 把 Reactor 线程模型、帧解码和缓冲区管理封装好了，但只照着模板写启动代码不够，EventLoop 的串行模型和 `ByteBuf` 的生命周期不清楚，仍然会在压测或线上出问题。

<!-- more -->

## 从 BIO 到 NIO 与 epoll

BIO 的模型最直观：`accept()`、`read()` 都会阻塞，每个连接独占一个线程。连接一多，线程栈内存和调度开销就上来了，而大部分线程都在等数据。线程池版本只限制了并发处理数，连接本身仍然是阻塞的，遇到慢客户端照样会把工作线程占住。

NIO 把“等数据”从线程里拿走：Channel 是非阻塞的，Selector 负责监听多个 Channel 上的事件，线程调用 `select()` 阻塞等待就绪事件，返回后只处理就绪的连接。JDK NIO 提供 Channel、Buffer、Selector 三个基础抽象，写起来要手动管理 `ByteBuffer` 的 `flip`、`compact`、注册监听事件，还要处理 SelectionKey 失效和半包，这些琐碎工作是 Netty 要解决的一部分问题。

Linux 上 JDK 的 Selector 底层使用 epoll。`select`/`poll` 每次调用都要把监听的文件描述符集合拷到内核并线性扫描，连接多时复杂度是 O(n)；epoll 把注册和等待分开，`epoll_ctl` 注册 fd，内核用红黑树管理，就绪的 fd 放入就绪链表，每次只需要检查活跃连接。epoll 有水平触发（LT）和边缘触发（ET）两种模式，后者只在状态变化时通知一次，程序必须循环读到 `EAGAIN`，否则会漏事件。另外 JDK NIO 在部分内核上遇到过 `select` 无事件空返回导致 CPU 100% 的问题，Netty 对这种空轮询做了计数，超过阈值会重建 Selector，这也是自己手写 Selector 循环容易忽略的地方。

如果内核支持，Netty 也提供 Linux 原生传输（`EpollEventLoopGroup`、`EpollServerSocketChannel`），比 JDK NIO 多支持一些 socket 选项；普通的 `NioEventLoopGroup` 已经能满足大多数场景，底层同样走 epoll。

## Reactor 模型与 EventLoop

Reactor 模式里，一个或多个事件循环监听事件并分发给对应处理器。常见有三种变体：单线程 Reactor 用一个线程处理 accept 和所有读写，简单但一个慢操作就会阻塞全部；多线程 Reactor 用一组线程处理读写，accept 仍由单独线程负责；主从 Reactor 让主循环只负责 accept 并把新连接注册到从循环，从循环各自处理 IO 事件。

Netty 采用主从结构：`bossGroup` 负责接收连接，`workerGroup` 负责已建立连接的读写。每个 `EventLoop` 绑定一个固定线程，内部维护一个 `Selector` 和一个任务队列；一个 `Channel` 注册到某个 `EventLoop` 后终身绑定，不会被调度到别的线程。因此同一个 Channel 的 `ChannelHandler` 回调始终串行执行，在 handler 里使用成员变量不需要额外加锁。反过来，也绝不能在 EventLoop 线程里做阻塞操作，比如同步查数据库或长耗时计算，那会把它负责的所有连接一起卡住。

```java
EventLoopGroup boss = new NioEventLoopGroup(1);
EventLoopGroup worker = new NioEventLoopGroup(); // 默认线程数为 CPU 核数 * 2
try {
    ServerBootstrap bootstrap = new ServerBootstrap();
    bootstrap.group(boss, worker)
        .channel(NioServerSocketChannel.class)
        .option(ChannelOption.SO_BACKLOG, 1024)
        .childOption(ChannelOption.TCP_NODELAY, true)
        .childOption(ChannelOption.SO_KEEPALIVE, true)
        .childHandler(new ChannelInitializer<SocketChannel>() {
            @Override
            protected void initChannel(SocketChannel ch) {
                ch.pipeline()
                    .addLast(new IdleStateHandler(60, 0, 0))
                    .addLast(new LengthFieldBasedFrameDecoder(64 * 1024, 0, 4, 0, 4))
                    .addLast(new StringDecoder(CharsetUtil.UTF_8))
                    .addLast(new StringEncoder(CharsetUtil.UTF_8))
                    .addLast(new BizHandler());
            }
        });
    ChannelFuture future = bootstrap.bind(9000).sync();
    future.channel().closeFuture().sync();
} finally {
    boss.shutdownGracefully();
    worker.shutdownGracefully();
}
```

业务处理确实耗时的情况，要把逻辑移到自己的业务线程池。Netty 提供了 `EventExecutorGroup`，在挂 handler 时指定即可：

```java
EventExecutorGroup bizGroup = new DefaultEventExecutorGroup(16);
channel.pipeline().addLast(bizGroup, new BizHandler());
```

这样 `BizHandler` 的回调会被提交到该 handler 绑定的 EventExecutor 上串行执行，同一连接在这个 handler 上的事件顺序仍然有保证。如果自己再把任务丢给额外的线程池，或者把同一连接的消息拆给多个 handler 实例，顺序就要自己保证，可以按连接或业务键做队列。另一个常被忽略的区别是 `ctx.writeAndFlush` 和 `channel.writeAndFlush`：前者从当前 handler 的位置沿出站方向传播，只经过前面的出站处理器；后者从 pipeline 尾部开始，会经过所有出站处理器。从业务线程调用 `channel.writeAndFlush` 是线程安全的，Netty 会把写操作包装成任务投递到 Channel 所属的 EventLoop 队列里执行。

## Pipeline、粘包与 ByteBuf

`ChannelPipeline` 是 `ChannelHandler` 的双向链表。入站事件（读到数据、连接建立、异常）从链表头往尾传播，出站操作（写数据、关闭连接）从尾往头传播。上面的初始化里，`LengthFieldBasedFrameDecoder` 先按“4 字节长度 + 消息体”切出完整帧，后面的 `StringDecoder` 才能拿到完整消息而不是半个包。`LengthFieldBasedFrameDecoder` 的几个关键参数是长度字段偏移、长度字段字节数、长度调整值和需要跳过的字节数，长度字段表示的是消息体长度还是含头长度要算清楚，配错后表现是解码错位或一直等不到完整帧。

粘包、半包属于 TCP 字节流语义的一部分，TCP 本身没有消息边界。常见处理方式是长度字段、分隔符或定长帧，对应 `LengthFieldBasedFrameDecoder`、`LineBasedFrameDecoder`、`FixedLengthFrameDecoder`。自己写解码器时不要只继承 `ChannelInboundHandlerAdapter` 再手工拼接缓冲区，边界条件很容易漏；更推荐继承 `ByteToMessageDecoder`，它内部维护累积缓冲区，解码器只需要判断缓冲区里是否够一条完整消息，不够就返回等待下次数据。

Netty 用 `ByteBuf` 代替 `ByteBuffer`：读写指针分离，分别是 `readerIndex` 和 `writerIndex`，不用每次 `flip`；支持池化、引用计数和堆外内存。堆外 Direct Buffer 让 socket 读写可以直接在本地内存进行，少了堆内数组与本地内存之间的额外拷贝，但分配和回收更贵，Netty 4.1 默认使用池化的 `PooledByteBufAllocator` 来摊销。引用计数是另一个必须理解的规则：继承 `SimpleChannelInboundHandler` 时它会在 `channelRead` 后自动释放消息，如果继承普通的 `ChannelInboundHandlerAdapter`，就必须在合适时机调用 `ReferenceCountUtil.release(msg)` 或 `ByteBuf.release()`，否则会看到 `LEAK: ByteBuf.release() was not called before it's garbage-collected`，压测时可以通过 `-Dio.netty.leakDetection.level=paranoid` 加大检测力度。

Netty 常说的“零拷贝”有两类。操作系统层面比如 `FileRegion` 封装 `sendfile`，文件内容不经过用户态直接发给网卡，但它不能和 SSL/TLS 一起用，因为加密必须把数据读进用户态；应用层面比如 `CompositeByteBuf` 把多个缓冲区组合成一个逻辑缓冲区、`slice` 切片不复制内容、`wrappedBuffer` 包装已有数组或直接内存，减少用户态之间的拷贝。

## 停机、背压和超时排查

关掉服务时要调用 `shutdownGracefully()` 释放线程，否则非守护线程可能让进程挂住；最好再等返回的 Future 完成，确保在途任务处理完。连接建立后要设置空闲检测，`IdleStateHandler` 超时后会触发 `IdleStateEvent`，在自定义 handler 的 `userEventTriggered` 里主动关闭连接，防止半开连接耗尽资源。`SO_BACKLOG` 不是越大越好，它受内核 `net.core.somaxconn` 上限约束，调大应用参数还得同时调内核参数；队列满了新连接会被丢弃或重置，如果应用层 accept 不及时，调大 backlog 也没用。

排查超时类问题，先看 `workerGroup` 的线程是不是被某个 handler 里的同步调用卡住，线程栈里看到 `nioEventLoopGroup-x-y` 线程停在业务方法上基本就能确认；再检查解码器是否允许了过大的帧，或者对端发来超长数据把内存顶满。写回速度慢于读入速度时，出站缓冲区会持续增长，可以设置 `WriteBufferWaterMark` 并在 `channel.isWritable()` 为 false 时暂停读（`setAutoRead(false)`），把背压传回对端，别等内存耗尽。

从 BIO 到 Netty，省下的是线程数和上下文切换，换来的是要对回调式编程、线程边界和内存管理负责。EventLoop 的串行模型、帧解码和 `ByteBuf` 生命周期这三处想清楚，压测时大部分奇怪现象都有迹可循。

## 参考文档

- [Netty.docs — User guide for 4.x](https://netty.io/wiki/user-guide-for-4.x.html)
- [Netty.docs — Reference counted objects](https://netty.io/wiki/reference-counted-objects.html)
- [Netty 4.1 API — ChannelPipeline](https://netty.io/4.1/api/io/netty/channel/ChannelPipeline.html)
- [Netty 4.1 API — EventLoop](https://netty.io/4.1/api/io/netty/channel/EventLoop.html)
- [Scalable IO in Java — Doug Lea](https://gee.cs.oswego.edu/dl/cpjslides/nio.pdf)
