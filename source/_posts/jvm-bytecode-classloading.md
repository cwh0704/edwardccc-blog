---
title: "JVM 字节码入门：javap 与类加载过程"
date: 2022-02-07 23:45:00
description: "用 javap 反编译示例类讲清字节码、常量池与方法调用指令，梳理类加载五个阶段和双亲委派模型，并通过自定义类加载器与常见链接错误说明运行期类加载的边界。"
categories:
  - 后端开发
tags:
  - JVM
  - 字节码
cover: /img/covers/jvm-bytecode-classloading.svg
---

`finally` 块里出现 `return` 会把异常吞掉，只看源码不容易察觉，用 `javap -c` 反编译后能看到编译器把 `finally` 的代码复制到了正常返回和异常抛出两条路径上。排查 `NoSuchMethodError` 时，对比两个依赖 jar 里同名类的指令和方法签名，也往往比逐个猜 classpath 更快。字节码和类加载不是只拿来应付面试的，它们直接决定了代码在运行期到底是什么行为。

<!-- more -->

## 用 javap 看懂一个方法的指令

先写一个最简单的类，编译后执行 `javap -c -p Adder.class`：

```java
public class Adder {
    public int add(int a, int b) {
        int c = a + b;
        return c;
    }
}
```

反编译结果里除了默认构造器，重点是 `add` 方法：

```text
Compiled from "Adder.java"
public class Adder {
  public Adder();
    Code:
       0: aload_0
       1: invokespecial #1                  // Method java/lang/Object."<init>":()V
       4: return

  public int add(int, int);
    Code:
       0: iload_1
       1: iload_2
       2: iadd
       3: istore_3
       4: iload_3
       5: ireturn
}
```

JVM 是基于栈的虚拟机。实例方法的局部变量表 0 号槽位是 `this`，参数 `a`、`b` 占 1、2 号，`iload_1` 和 `iload_2` 把两个 int 压到操作数栈，`iadd` 弹出两个值相加再压回结果，`istore_3` 存进局部变量 `c`，最后 `iload_3` 加 `ireturn` 返回。构造器里 `aload_0` 压入 `this`，`invokespecial #1` 调用父类构造器，`#1` 指向常量池里的方法符号引用。

`javap -c` 看指令，加 `-v` 还能看到常量池、访问标志、`StackMapTable` 和 `major version`，加 `-l` 能看到行号表和局部变量表。`-p` 让 javap 把私有成员也列出来，默认会隐藏 private 成员。Java 8 编译出来的 class 是 52，Java 11 是 55，Java 17 是 61，版本号高于当前 JVM 支持的上限就会在加载阶段报 `UnsupportedClassVersionError`。`invokestatic`、`invokevirtual`、`invokespecial`、`invokeinterface` 以及 Java 7 引入的 `invokedynamic` 分别对应静态方法、虚方法、构造器和私有方法及 `super` 调用、接口方法以及动态调用。lambda 是 `invokedynamic` 的典型落点，Java 9 之后连字符串拼接也改由 `invokedynamic` 引导到 `StringConcatFactory`，不再直接生成 `StringBuilder` 链。

看懂这些指令，再回头看 `synchronized` 就清楚多了：同步代码块编译成 `monitorenter` 和成对的 `monitorexit`，同步方法则不生成这两个指令，而是在方法访问标志里设置 `ACC_SYNCHRONIZED`，由 JVM 在方法调用时加锁。自动拆箱会生成对 `Integer.intValue()` 的调用，自动装箱会调用 `Integer.valueOf(int)`，这也是为什么循环里频繁装箱会额外产生大量对象。

## 类加载的五个阶段

类从 class 文件变成能创建实例的 `Class` 对象，生命周期中与加载相关的部分通常分成五个阶段，其中验证、准备、解析合起来属于链接（Linking）：

1. **加载（Loading）**：类加载器通过全限定名找到字节流，生成运行时数据结构，并创建对应的 `java.lang.Class` 对象。
2. **验证（Verification）**：检查文件格式、元数据、字节码指令和符号引用是否合法，防止恶意或损坏的 class 让 JVM 崩溃。例如魔数不是 `0xCAFEBABE`、方法字节码超过限制、栈映射表不匹配，都会在这一步被拦下。
3. **准备（Preparation）**：为静态变量在方法区分配内存并设置零值（0、false、null），此时还没有执行任何 Java 赋值语句。带 `ConstantValue` 属性的编译期常量（`static final` 的基本类型或字符串字面量）会在这一步直接赋成常量值。
4. **解析（Resolution）**：把常量池里的符号引用替换成直接引用（类、字段、方法的地址或偏移）。JVM 允许延迟到首次使用时再解析。
5. **初始化（Initialization）**：执行编译期收集到 `<clinit>` 中的静态变量赋值语句和静态初始化块，按源码顺序执行。JVM 会在类初始化时加锁，保证只执行一次且线程安全；如果父类还没初始化，会先初始化父类，带默认方法的父接口也会触发初始化。

这里有两个容易混淆的点。编译期常量会直接写进调用方的常量池，调用方运行时根本不需要触发定义类的初始化；如果一个依赖 jar 只改了常量值而没有重新编译调用方，调用方用的还是旧值。另一个是 `Class.forName("com.example.Foo")` 和 `ClassLoader.loadClass("com.example.Foo")` 的差别：前者默认会初始化类，后者只加载类，不执行 `<clinit>`，链接和解析可以延迟到首次使用时；`Class.forName(name, false, loader)` 可以显式关闭初始化。JDBC 驱动注册、反射框架里选择哪个 API，会直接影响静态块是否执行。

初始化失败的行为也值得记住：`<clinit>` 第一次抛出异常时，JVM 会抛出 `ExceptionInInitializerError`；之后再次使用这个类，得到的不是同一个异常，而是 `NoClassDefFoundError: Could not initialize class ...`，说明类已经不可用。排查时看到后者，往往要先找第一次初始化失败的异常堆栈。

排查类加载顺序可以用 `-verbose:class`，Java 9 以后 JVM 统一日志里对应的是 `-Xlog:class+load=info`，`-verbose:class` 等价于 `-Xlog:class+load=info,class+unload=info`，能打印类名和加载它的类加载器；排查类卸载则看 `-Xlog:class+unload=info`。

## 双亲委派与自定义 ClassLoader

默认情况下，类加载器收到加载请求时不会自己直接加载，而是先查自己是否已经加载过，再委托给父加载器，只有父加载器反馈找不到，自己才调用 `findClass` 去特定路径找字节码。这条链路从启动类加载器（Bootstrap）到扩展类加载器（Java 8 的 ExtClassLoader，Java 9 之后改为 PlatformClassLoader），再到应用类加载器（Application ClassLoader）。启动类加载器由 C++ 实现，Java 代码里看到的是 `null`；它负责核心类库，应用类加载器负责 classpath。双亲委派的好处是核心类库只由可信的父加载器加载一次，避免应用伪造 `java.lang.String`，也避免同一个类被重复加载；实际上即使自定义加载器尝试定义 `java.lang` 下的类，`ClassLoader#defineClass` 也会直接拒绝。

但双亲委派不是铁律，SPI 就是一个典型反例。JDBC 接口由启动类加载器加载，实现类在应用的 classpath 上，启动类加载器看不到应用类。`DriverManager` 于是通过当前线程的上下文类加载器 `Thread.currentThread().getContextClassLoader()` 去加载驱动实现，相当于临时把加载任务交还给下层。类似的打破场景还有 Tomcat 的 WebappClassLoader：它默认以本地优先、父加载器兜底的方式加载 Web 应用自己的类，只把 Java SE 核心类和容器过滤的包交给父加载器，以此实现应用隔离，同时支持重新部署时丢掉旧加载器。

自己写一个从目录加载类的加载器，核心是重写 `findClass` 并调用 `defineClass`：

```java
// 简化示例：父加载器找不到时，从指定目录读取字节码并定义类
public class DirClassLoader extends ClassLoader {
    private final Path classDir;

    public DirClassLoader(Path classDir, ClassLoader parent) {
        super(parent);
        this.classDir = classDir;
    }

    @Override
    protected Class<?> findClass(String name) throws ClassNotFoundException {
        Path file = classDir.resolve(name.replace('.', '/') + ".class");
        try {
            byte[] bytes = Files.readAllBytes(file);
            return defineClass(name, bytes, 0, bytes.length);
        } catch (IOException e) {
            throw new ClassNotFoundException(name, e);
        }
    }
}
```

如果需要并发加载多个类，可以给加载器注册 `registerAsParallelCapable()`，并按 `getClassLoadingLock(name)` 加锁；否则默认以加载器对象作为锁，并发加载会串行化。还要注意，同一个类的全限定名相同，但只要由不同的类加载器加载，对 JVM 来说就是两个不同的类型，互相强制转换会抛 `ClassCastException`；同一个加载器重复定义同一个类名则会得到 `LinkageError: duplicate class definition`。如果两个加载器有父子关系，父加载器已经加载过，子加载器按双亲委派不会再加载一次，所以自定义加载器要么确保命名空间隔离，要么接受这个约束。

## 运行期类问题的排查与边界

`ClassNotFoundException` 是显式调用 `loadClass` 或 `Class.forName` 时找不到类，通常意味着依赖没有打进包或者名字写错；`NoClassDefFoundError` 是某个类在编译时存在、运行期却找不到或者之前初始化失败，错误信息里的 `wrong name` 往往提示 class 文件内部的类名与路径不一致。`NoSuchMethodError`、`AbstractMethodError` 则常见于同一个依赖的多个版本同时出现在 classpath，编译时用了新接口，运行期加载到旧实现。排查时先拿到异常里的类名，再用 `-Xlog:class+load=info` 找到它从哪个 jar 加载，配合 `javap -c -p` 对比签名，比盲猜依赖版本有效。

Java 7 及之前类元数据放在永久代，Java 8 挪到了 Metaspace，但类仍然可能泄漏。类的卸载前提是加载它的类加载器本身可以被回收；只要自定义类加载器还被某个静态变量、线程或者 `ThreadLocal` 引用，它加载的类和元数据就无法卸载，反复热部署后 Metaspace 会持续增长。Web 容器里最典型的是 JDBC 驱动、线程池线程里的 `ThreadLocal` 以及未注销的监听器，它们会把 Web 应用的类加载器钉住。确认类是否在被卸载，Java 8 可用 `-XX:+TraceClassUnloading`，Java 9 以后用 `-Xlog:class+unload=info`，再结合堆转储里类加载器的 GC 根引用，往往能直接找到泄漏源。

排查类问题时，先确认类的来源加载器，再看加载器为什么没有释放，比盲目调大 Metaspace 有效得多。类加载器的边界决定了同名类是否相同，也决定了应用能否被完整卸载，这两点是排查大多数运行期类冲突和元空间泄漏的起点。

## 参考文档

- [JVM Specification SE 8 — Chapter 5: Loading, Linking, and Initializing](https://docs.oracle.com/javase/specs/jvms/se8/html/jvms-5.html)
- [JVM Specification SE 8 — Chapter 4: The class File Format](https://docs.oracle.com/javase/specs/jvms/se8/html/jvms-4.html)
- [Oracle Java SE 8 Tools — javap](https://docs.oracle.com/javase/8/docs/technotes/tools/unix/javap.html)
- [Java SE 8 API — ClassLoader](https://docs.oracle.com/javase/8/docs/api/java/lang/ClassLoader.html)
- [Baeldung — Class Loaders in Java](https://www.baeldung.com/java-classloaders#delegation)
