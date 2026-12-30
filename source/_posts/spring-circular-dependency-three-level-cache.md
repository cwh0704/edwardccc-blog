---
title: "Spring 循环依赖：三级缓存与代理"
date: 2022-01-20 21:14:00
description: "由 Spring Boot 2.6 启动时的循环依赖报错引出三级缓存源码，解释三个缓存 Map 的协作方式、AOP 提前代理的原因，以及无法解决的场景和改造建议。"
categories:
  - 后端开发
tags:
  - Spring
  - 源码
cover: /img/covers/spring-circular-dependency-three-level-cache.svg
---

Spring Boot 2.6 起，循环引用默认被禁止：`OrderService` 字段注入 `StockService`，`StockService` 又反过来字段注入 `OrderService`，启动会直接失败并抛出 `BeanCurrentlyInCreationException`，同样的代码在 2.5 上还能启动。默认禁用循环引用后，需要区分三级缓存可处理的创建路径与应用应保留的依赖关系，同时检查 AOP 提前代理是否影响注入。

<!-- more -->

## 三级缓存里分别放着什么

循环依赖的解决发生在单例 Bean 的创建过程中，核心类 `DefaultSingletonBeanRegistry` 维护了三个 Map：

- `singletonObjects`：一级缓存，已经完成实例化、属性填充和初始化的成品 Bean。
- `earlySingletonObjects`：二级缓存，提前暴露出来的 Bean 引用，可能是原始对象，也可能是提前生成的代理对象。
- `singletonFactories`：三级缓存，存的是 `ObjectFactory`，调用它才能拿到提前暴露的引用。

创建 A 的过程大致是：`doGetBean` 发现没有成品 Bean，进入创建流程并标记 A 正在创建；`createBeanInstance` 实例化 A 之后、`populateBean` 填充属性之前，`doCreateBean` 判断 `earlySingletonExposure` 成立时调用 `addSingletonFactory`，把 A 的 `ObjectFactory` 放进三级缓存；接着填充属性时发现需要 B，于是转去创建 B；

B 填充属性时又需要 A，调用 `getSingleton("a", true)` 依次查一级、二级、三级缓存，在三级里命中工厂，执行后得到 A 的早期引用，把它升级到二级缓存并删除三级缓存项；B 拿到 A 引用后完成初始化进入一级缓存；A 继续填充 B、执行初始化，最后进入一级缓存并清理二级缓存。

`earlySingletonExposure` 的条件是单例、允许循环引用、且当前 Bean 正在创建中。Spring Boot 2.6 关闭 `allowCircularReferences` 后，A 的工厂根本不会被放进三级缓存，B 再次请求 A 时查不到早期引用，就会在创建阶段抛出 `BeanCurrentlyInCreationException`，错误信息里通常能直接看到依赖链。

二级缓存的作用是避免同一个 Bean 每次被循环查询都重复调用工厂，保证拿到的是同一个对象引用。不涉及代理时，两级缓存就够了；第三级专门为 AOP 代理留了位置。

## 为什么代理需要第三级缓存

假设 A 上有 `@Transactional`，最终对外暴露的应该是代理对象。创建 A 的过程中，B 需要拿到 A 的引用，但此刻 A 还没执行到初始化后的 `postProcessAfterInitialization`，不知道最终会不会被某个后置处理器包装成代理。如果此时把原始 A 暴露给 B，等 A 初始化完成后 Spring 又生成了一个代理对象放进容器，就会同时存在两个“A”：容器里的 A 是代理，B 里持有的却是原始对象。

B 调用 A 的方法时，事务、缓存、异步这些基于代理的增强全部失效，而且很难察觉。

三级缓存里的 `ObjectFactory` 不直接返回原始对象，而是把要不要代理的决定交给 `SmartInstantiationAwareBeanPostProcessor#getEarlyBeanReference`。`AbstractAutoProxyCreator` 是其中最关键的一个，核心逻辑简化后是这样：

```java
// Spring 5.x 中 AbstractAutoProxyCreator 的核心逻辑（简化）
private final Map<Object, Object> earlyProxyReferences = new ConcurrentHashMap<>();

@Override
public Object getEarlyBeanReference(Object bean, String beanName) {
    Object cacheKey = getCacheKey(bean.getClass(), beanName);
    this.earlyProxyReferences.put(cacheKey, bean);
    return wrapIfNecessary(bean, beanName, cacheKey);
}

@Override
public Object postProcessAfterInitialization(Object bean, String beanName) {
    Object cacheKey = getCacheKey(bean.getClass(), beanName);
    if (this.earlyProxyReferences.remove(cacheKey) != bean) {
        // 没有被提前代理过：正常在这里创建代理
        return wrapIfNecessary(bean, beanName, cacheKey);
    }
    // 已经提前代理过，这里不再重复包装；doCreateBean 随后会用二级缓存中的代理替换 exposedObject
    return bean;
}
```

所以当循环依赖发生、三级缓存的工厂被触发时，`AbstractAutoProxyCreator` 会提前判断 A 是否需要代理，需要的话就在这里生成代理并记下 `earlyProxyReferences`。

后续 `initializeBean` 走到 `postProcessAfterInitialization` 时发现已经提前代理过，直接返回原始 Bean，不再重复包装；回到 `doCreateBean` 末尾，由于 `earlySingletonExposure` 为真，它会调用 `getSingleton(beanName, false)` 从二级缓存取出那个早期代理，把 `exposedObject` 替换成代理对象。

这样 B 持有的早期引用和容器最终暴露的 Bean 是同一个代理，增强不会丢。

这里还有一个容易忽略的保护逻辑：如果 A 被提前暴露后，初始化阶段又被别的后置处理器包装了一次，导致 `exposedObject != bean`，而原始 A 已经注入到其他 Bean 里，`doCreateBean` 会发现这种“原始版本被注入、最终版本却被包装”的情况。

默认 `allowRawInjectionDespiteWrapping=false`，它会抛出 `BeanCurrentlyInCreationException`，提示有 Bean 注入了原始版本。

## 哪些循环依赖解决不了

三级缓存本身只能处理“单例 + 字段或 setter 注入”这一种路径。构造器注入时，创建 A 的实例必须先把 B 构造出来，B 构造又必须先构造 A，此时 A 连实例都没有，更没有可以提前暴露的引用，只能报错。原型（prototype）作用域的 Bean 不会被放进单例缓存，同样无法处理。`@DependsOn` 造成的顺序循环、`@Bean` 方法之间的构造循环，也绕不过这条限制。

还有一类问题更隐蔽：A 依赖的是 B 的具体类，但 B 提前生成的是 JDK 动态代理，只实现了接口。字段注入时 Spring 按类型找不到匹配的候选对象，可能在类型转换时抛出 `BeanNotOfRequiredTypeException`；把注入声明改成接口类型，或者让代理走 CGLIB（`proxyTargetClass=true`，Spring Boot 2.x 默认就是如此），才能解决。依赖接口还是依赖具体类，在 Spring 里会直接影响注入结果。

Spring Boot 2.6 对循环引用的检测本质上是关闭了三级缓存的提前暴露，报错信息里会直接给出依赖链。想临时恢复旧行为，可以显式打开开关：

```yaml
spring:
  main:
    allow-circular-references: true
```

这个开关只是回到 2.5 的宽松策略，并没有改变底层限制，构造器循环照样报错，也不该长期依赖它。

## 从源头拆掉循环依赖

排查完源码，更实际的做法是把循环依赖当作设计信号，别急着用配置掩盖它。三个 Service 互相依赖，通常意味着某个职责放错了位置，抽出一个只依赖底层仓储的领域服务，或者把同步调用改成领域事件，依赖图就会变成单向。如果只是启动阶段需要延迟获取另一个 Bean，可以在注入点加 `@Lazy`：

```java
@Service
public class OrderService {
    private final StockService stockService;

    public OrderService(@Lazy StockService stockService) {
        this.stockService = stockService;
    }
}
```

`@Lazy` 注入懒代理，首次调用时再解析目标 Bean，错开启动阶段的实例化顺序。它也可通过代理延迟解析构造器循环中的真实实例。类似方式是注入 `ObjectProvider<StockService>`，需要时调用 `getObject()`。这些方式保留了循环关系，将解析与代理调用失败推迟到运行期；测试应覆盖首次调用，避免只确认容器启动成功。

新代码可使用构造器注入和 `final` 字段，在启动阶段暴露循环依赖；兼容遗留代码时，再评估拆模块、引入 `@Lazy` 或临时开启循环引用。三级缓存提供的是尚未完成初始化的引用，AOP 代理可在循环查询触发工厂时提前创建，B 持有的引用需要与最终暴露对象一致。这条处理路径仅覆盖单例的字段或 setter 注入，构造循环和代理类型不匹配仍需分别修复。

## 参考文档

- [Spring Framework 5.3 Reference — Dependency Injection](https://docs.spring.io/spring-framework/docs/5.3.x/reference/html/core.html#beans-dependencies)
- [Spring Framework 5.3.15 API — DefaultSingletonBeanRegistry](https://docs.spring.io/spring-framework/docs/5.3.15/javadoc-api/org/springframework/beans/factory/support/DefaultSingletonBeanRegistry.html)
- [Spring Framework 5.3.15 API — AbstractAutowireCapableBeanFactory](https://docs.spring.io/spring-framework/docs/5.3.15/javadoc-api/org/springframework/beans/factory/support/AbstractAutowireCapableBeanFactory.html#setAllowCircularReferences-boolean-)
- [Spring Boot 2.6 Release Notes — Circular References Prohibited by Default](https://github.com/spring-projects/spring-boot/wiki/Spring-Boot-2.6-Release-Notes#circular-references-prohibited-by-default)
- [Baeldung — Circular Dependencies in Spring](https://www.baeldung.com/circular-dependencies-in-spring#Workarounds)
