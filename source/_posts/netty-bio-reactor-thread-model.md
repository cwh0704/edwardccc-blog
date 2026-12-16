---
title: "Netty 入门：从 BIO 到 Reactor 线程模型"
date: 2019-11-11 12:32:00
description: "梳理从阻塞 IO 到多路复用与主从 Reactor 线程模型的演进，结合 Netty 4.1 示例解释事件循环、流水线、粘包处理、内存释放和零拷贝机制。"
categories:
  - 后端开发
tags:
  - Netty
  - IO
cover: /img/covers/netty-bio-reactor-thread-model.svg
---

写一个设备长连接推送服务，最初用 `ServerSocket` 加“一个连接一个线程”。本地压测几百个连接时线程数就涨上去了，上下文切换吃掉不少 CPU；改成手写 NIO 的 `Selector` 循环，又因为半包、空轮询和取消键处理写出一堆 bug。后来用 Netty 4.1 重写，代码短了很多，但要真正用稳，还是得回头把 Reactor 线程模型和 `ByteBuf` 的规则搞清楚。

<!-- more -->

## 从 BIO 到 NIO 与 epoll

BIO 的模型最直观：`accept()`、`read()` 都会阻塞，每个连接要独占一个线程。连接数一多，线程栈内存和调度开销就上来了，而且大部分线程其实在等数据。线程池版本只是限制了并发处理数，连接本身还是阻塞的，遇到慢客户端照样会把工作线程占住。

NIO 的核心是把“等数据”从线程里拿走：Channel 是非阻塞的，Selector 负责监听多个 Channel 上的事件，线程调用 `select()` 阻塞等待“有就绪事件”，返回后只处理就绪的那些连接。JDK 的 NIO 提供 Channel、Buffer、Selector 三个基础抽象，写起来要手动管理 `ByteBuffer` 的 `flip`、`compact` 和注册事件，还要处理 SelectionKey 失效，这也是它比 Netty 难用的地方。

底层多路复用 Linux 上是 epoll（JDK 在 Linux 上通过 epoll 实现 Selector）。`select`/`poll` 每次调用都要把监听的文件描述符集合拷到内核并线性扫描，连接多时是 O(n)；epoll 把注册和等待分开，`epoll_ctl` 注册 fd，内核用红黑树管理并由就绪链表返回结果，事件回调只需要关注活跃连接。epoll 还有水平触发和边缘触发之分，前者只要缓冲区有数据就持续通知，后者只在状态变化时通知一次，需要一次读到 `EAGAIN`。这些细节 JDK 帮我们封装了，但理解它才能明白为什么“一个线程搞定很多连接”成立。

## Reactor 模型与 EventLoop

Reactor 模式里有一个或多个事件循环负责监听事件，把就绪事件分发给对应的处理器。常见有三种变体：单线程 Reactor 用一个线程处理 accept 和所有读写，简单但一个慢操作就会阻塞全部；多线程 Reactor 用一组线程处理读写，accept 仍由单独线程负责；主从 Reactor 则是主循环只负责 accept 并把新连接注册到从循环，从循环组各自跑事件循环处理 IO。

Netty 采用的就是主从结构：`bossGroup` 负责接收连接，`workerGroup` 负责已建立连接的读写。每个 `EventLoop` 绑定一个固定的线程，内部维护一个 `Selector` 和一个任务队列；一个 `Channel` 注册到某个 `EventLoop` 后终身绑定，不会被调度到别的线程。因此同一个 Channel 的 `ChannelHandler` 调用总是串行执行，在 handler 里可以放心使用成员变量，不需要加锁。反过来说，`EventLoop` 线程里绝对不能做阻塞操作，比如同步查询数据库或者长耗时计算，那会把它负责的所有连接一起卡住。

```java
EventLoopGroup boss = new NioEventLoopGroup(1);
EventLoopGroup worker = new NioEventLoopGroup(); // 默认约为 CPU 核数 * 2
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
              .addLast(new LengthFieldBasedFrameDecoder(1024 * 64, 0, 4, 0, 4))
              .addLast(new StringDecoder(Charset.forName("UTF-8")))
              .addLast(new StringEncoder(Charset.forName("UTF-8")))
              .addLast(new BizHandler());
        }
    });
ChannelFuture future = bootstrap.bind(9000).sync();
future.channel().closeFuture().sync();
```

如果业务处理确实耗时，需要把逻辑丢到自己的业务线程池，但要注意两点：一是返回结果写回 Channel 时要调用 `channel.writeAndFlush`，Netty 会自动把写操作提交给该 Channel 所属的 EventLoop 执行，不会真的跨线程操作；二是如果多个线程池任务依赖顺序，同一连接的连续消息可能乱序，需要按业务键做队列或者交给单独的有序线程处理。也可以让 Netty 自己管理执行器，在挂 handler 时指定 `EventExecutorGroup`：

```java
EventExecutorGroup bizGroup = new DefaultEventExecutorGroup(16);
Pipeline pipeline = channel.pipeline();
pipeline.addLast(bizGroup, new BizHandler());

// 进程退出前释放线程资源，避免非守护线程把进程挂住
boss.shutdownGracefully();
worker.shutdownGracefully();
```

## Pipeline、粘包与 ByteBuf

`ChannelPipeline` 是 `ChannelHandler` 的双向链表。入站事件（读到数据、连接建立、异常）从头往尾传播，出站操作（写数据、关闭连接）从尾往头传播。上面的初始化里，解码、编码、业务处理器按顺序挂在 pipeline 上，`LengthFieldBasedFrameDecoder` 先按“4 字节长度 + 消息体”切出完整帧，后面的 `StringDecoder` 才能拿到完整的半个包。

“粘包/半包”不是 TCP 的 bug，而是 TCP 是字节流协议，没有消息边界。常见处理方式是长度字段、分隔符或定长帧，对应 Netty 的 `LengthFieldBasedFrameDecoder`、`LineBasedFrameDecoder`、`FixedLengthFrameDecoder`。自己写解码器时如果只继承 `ChannelInboundHandlerAdapter` 并简单拼接缓冲区，很容易在边界场景出错，更推荐继承 `ByteToMessageDecoder`，它内部维护累积缓冲区，解码器只需判断“是否够一个完整消息”，不够就返回等待下次数据。

Netty 用 `ByteBuf` 代替 `ByteBuffer`：读写指针分离，分别是 `readerIndex` 和 `writerIndex`，不用每次 `flip`；支持池化、引用计数和堆外内存。堆外 Direct Buffer 减少了一次从 JVM 堆到内核的拷贝，适合作为 IO 缓冲区，但分配和回收成本更高，Netty 用池化来摊销。使用了 `SimpleChannelInboundHandler` 时它会在 `channelRead` 后自动释放消息，如果继承普通 `ChannelInboundHandlerAdapter`，就必须在合适时机调用 `ReferenceCountUtil.release(msg)` 或者 `ByteBuf.release()`，否则会看到 `LEAK: ByteBuf.release() was not called before it's garbage-collected`。

Netty 常说的“零拷贝”有两类：一类是操作系统层面的，比如 `FileRegion` 封装 `sendfile`，文件内容不经过用户态直接发给网卡；另一类是 Netty 应用层面的，比如 `CompositeByteBuf` 把多个缓冲区组合成一个逻辑缓冲、`slice` 不复制切片、包装堆外内存，避免在用户态反复拷贝数据。

## 实践中的边界

关掉服务时要调用 `boss.shutdownGracefully()` 和 `worker.shutdownGracefully()`，否则进程可能挂着不退。连接建立后要设置空闲检测，`IdleStateHandler` 配合自定义 handler 在超时后主动关闭，防止半开连接耗尽资源。`SO_BACKLOG` 不是越大越好，它只是内核全连接队列的上限，队列满了新连接会被丢弃或重置，应用层 accept 不及时调大也没用。排查时如果发现某类请求偶发超时，先看 `workerGroup` 的线程是不是被某个 handler 里的同步调用卡住了，再检查解码器是否把超大消息读进了内存。

从 BIO 到 Netty，换来的是更少的线程和更高的连接密度，付出的是对回调式编程和内存管理的理解成本。把 EventLoop 的串行模型、帧解码和 ByteBuf 生命周期这三件事守住，大部分坑都能避开。
