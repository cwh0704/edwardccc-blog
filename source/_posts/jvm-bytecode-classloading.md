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

本地排查一个问题方法时，源码里 `finally` 块中的 `return` 把异常吞掉了，单看代码很容易忽略。用 `javap -c` 把 class 文件反编译之后，能清楚看到编译器把 `finally` 的代码复制到了正常返回和异常抛出的两条路径上，方法执行顺序一目了然。另一次排查 `NoSuchMethodError` 时，也是靠 javap 对比两个依赖 jar 里同名类的指令和方法签名，才定位到 classpath 上混进了旧版本。字节码和类加载不是面试题，它们直接决定了代码运行期到底是什么行为。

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

JVM 是基于栈的虚拟机。实例方法的局部变量表 0 号槽位是 `this`，参数 `a`、`b` 占 1、2 号，`iload_1` 和 `iload_2` 把两个 int 压到操作数栈，`iadd` 弹出两个值相加再压回结果，`istore_3` 存进局部变量 `c`，最后 `iload_3` 加 `ireturn` 返回。构造器里 `aload_0` 压入 `this`，`invokespecial #1` 调用父类构造器，`#1` 是常量池里的符号引用。

`javap -c` 看指令，加 `-v` 还能看到常量池、访问标志和 `major version`。Java 8 编译出来的 class 是 52，Java 11 是 55，版本号高于当前 JVM 支持的上限就会在加载阶段报 `UnsupportedClassVersionError`。`invokestatic`、`invokevirtual`、`invokespecial`、`invokeinterface` 以及 Java 7 引入的 `invokedynamic` 分别对应静态方法、虚方法、构造器和私有方法、接口方法以及动态调用（lambda 的常见落点，Java 9 之后字符串拼接也会编译成 `invokedynamic`）。看懂这些指令，再回头看 `synchronized` 编译出的 `monitorenter` 与 `monitorexit`、自动拆箱产生的 `Integer.intValue()` 调用，就不觉得神秘了。

## 类加载的五个阶段

类从 class 文件变成能创建实例的 `Class` 对象，生命周期里和加载相关的部分可以分成五步：

1. **加载（Loading）**：类加载器通过全限定名找到字节流，生成运行时数据结构，并创建对应的 `java.lang.Class` 对象。
2. **验证（Verification）**：检查文件格式、元数据、字节码指令和符号引用是否合法，防止恶意或损坏的 class 让 JVM 崩溃。例如方法字节码超过限制、栈映射表不匹配，都会在这一步被拦下。
3. **准备（Preparation）**：为静态变量在方法区分配内存并设置零值（0、false、null），此时还没有执行任何 Java 赋值语句。
4. **解析（Resolution）**：把常量池里的符号引用替换成直接引用（类、字段、方法的地址或偏移）。JVM 允许延迟到首次使用时再解析。
5. **初始化（Initialization）**：执行编译期收集到 `<clinit>` 中的静态变量赋值语句和静态初始化块。JVM 会在类初始化时加锁，保证只执行一次且线程安全；如果父类还没初始化，会先初始化父类。

这里有两个容易混淆的点。编译期常量（`static final` 的基本类型或字符串字面量）会直接写进调用方的常量池，调用方运行时根本不需要触发定义类的初始化；如果一个依赖 jar 只改了常量值而没有重新编译调用方，调用方用的还是旧值。另一个是 `Class.forName("com.example.Foo")` 和 `ClassLoader.loadClass("com.example.Foo")` 的差别：前者默认会初始化类，后者只加载和链接，不执行 `<clinit>`，JDBC 驱动注册、反射框架里选择哪个 API 会影响静态块是否执行。

排查类加载顺序可以用 `-verbose:class`，Java 9 以后 JVM 统一日志里对应的是 `-Xlog:class+load=info`，能打印类名和加载它的类加载器。

## 双亲委派与自定义 ClassLoader

默认情况下，类加载器收到加载请求时不会自己直接加载，而是先委托给父加载器，只有父加载器反馈找不到，自己才调用 `findClass` 去特定路径找字节码。这条链路从启动类加载器（Bootstrap）到扩展类加载器（Java 8 的 ExtClassLoader，Java 9 之后改为 PlatformClassLoader），再到应用类加载器（Application ClassLoader）。双亲委派的好处是核心类库只由可信的父加载器加载一次，避免应用伪造 `java.lang.String`，也避免同一个类被重复加载。

但双亲委派不是铁律，SPI 就是一个典型反例。JDBC 接口由启动类加载器加载，实现类在应用的 classpath 上，启动类加载器看不到应用类。`DriverManager` 于是通过当前线程的上下文类加载器 `Thread.currentThread().getContextClassLoader()` 去加载驱动实现，等于临时把加载任务交还给下层。类似的打破场景还有 Tomcat 的 WebappClassLoader：每个 Web 应用先加载自己的类，只有 JRE 核心类才交给父加载器，以此实现应用隔离，同时支持重新部署时丢掉旧加载器。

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

注意，同一个类的全限定名相同，但只要由不同的类加载器加载，对 JVM 来说就是两个不同的类型，互相强制转换会抛 `ClassCastException`。如果两个加载器有父子关系，父加载器已经加载过，子加载器按双亲委派不会再加载一次，所以自定义加载器要么确保命名空间隔离，要么接受这个约束。

## 运行期类问题的排查与边界

`ClassNotFoundException` 是显式调用 `loadClass` 或 `Class.forName` 时找不到类，通常意味着依赖没有打进包或者名字写错；`NoClassDefFoundError` 是某个类在编译时存在、运行期却找不到或者之前初始化失败，错误信息里的 `wrong name` 往往提示包名路径不对。`NoSuchMethodError`、`AbstractMethodError` 则常见于同一个依赖的多个版本同时出现在 classpath，编译时用了新接口，运行期加载到旧实现。Java 7 及之前类元数据放在永久代，Java 8 挪到了 Metaspace，但类仍然可能泄漏——只要自定义类加载器还被某个静态变量、线程或者 `ThreadLocal` 引用，它加载的类就无法卸载，反复热部署后 Metaspace 会持续增长。排查时先确认类的来源加载器，再看加载器为什么没有释放，比盲目调大 Metaspace 有效得多。
