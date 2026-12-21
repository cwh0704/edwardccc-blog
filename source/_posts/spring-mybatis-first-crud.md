---
title: "Spring + MyBatis 第一个 CRUD：XML 配置与事务基础"
date: 2017-08-16 22:09:00
description: "用 XML 配置把 Spring、MyBatis 和 MySQL 串起来完成第一个增删改查，讲清 SqlSessionFactory、Mapper 绑定、事务管理器配置，以及绑定失败和事务不回滚的常见原因。"
categories:
  - 后端开发
tags:
  - Spring
  - MyBatis
  - MySQL
cover: /img/covers/spring-mybatis-first-crud.svg
---

不用 Spring Boot，纯靠 XML 把 Spring、MyBatis 和 MySQL 搭成一个能跑的 CRUD 工程，业务代码本身不复杂，容易卡住人的通常是两个报错：调用 Mapper 时抛出 `Invalid bound statement (not found)`；数据已经插进去，方法抛了异常却没有回滚。配置里的几处顺序和引用关系决定了这两个问题会不会出现，沿启动链路逐段看更清楚。

<!-- more -->

## 依赖与工程结构

这套组合可以选 Spring 4.3.x、MyBatis 3.4.x、mybatis-spring 1.3.x、MySQL Connector/J 5.1.x，连接池用 HikariCP 2.x。核心依赖只有 Spring 的 context、jdbc、tx 模块，MyBatis 本身，以及负责粘合的 mybatis-spring；后两者版本要匹配，1.3.x 对应 MyBatis 3.4.x，混用旧版本容易在初始化时报类找不到。

目录结构建议把配置和映射文件都放在 resources 下，让 Mapper 接口包名与 XML 路径一一对应，`jdbc.properties` 里写好连接串、用户名和密码：

```text
src/main/java/com/example/
  entity/User.java
  mapper/UserMapper.java
  service/UserService.java
src/main/resources/
  applicationContext.xml
  jdbc.properties
  mapper/UserMapper.xml
```

## 装配数据源、SqlSessionFactory 和 Mapper

`SqlSessionFactoryBean` 实现了 Spring 的 `FactoryBean`，容器里最终拿到的是它 `getObject()` 返回的 `SqlSessionFactory`；`MapperScannerConfigurer` 扫描 Mapper 接口并注册代理 Bean。三个 Bean 的装配方式：

```xml
<!-- applicationContext.xml 片段，需声明 context 命名空间 -->
<context:property-placeholder location="classpath:jdbc.properties"/>

<bean id="dataSource" class="com.zaxxer.hikari.HikariDataSource"
      destroy-method="close">
  <property name="jdbcUrl" value="${jdbc.url}"/>
  <property name="username" value="${jdbc.username}"/>
  <property name="password" value="${jdbc.password}"/>
  <property name="maximumPoolSize" value="20"/>
</bean>

<bean id="sqlSessionFactory" class="org.mybatis.spring.SqlSessionFactoryBean">
  <property name="dataSource" ref="dataSource"/>
  <property name="mapperLocations" value="classpath*:mapper/*.xml"/>
  <property name="typeAliasesPackage" value="com.example.entity"/>
  <property name="configuration">
    <bean class="org.apache.ibatis.session.Configuration">
      <property name="mapUnderscoreToCamelCase" value="true"/>
    </bean>
  </property>
</bean>

<bean class="org.mybatis.spring.mapper.MapperScannerConfigurer">
  <property name="basePackage" value="com.example.mapper"/>
  <property name="sqlSessionFactoryBeanName" value="sqlSessionFactory"/>
</bean>
```

几个关键点：`mapperLocations` 带 `classpath*:` 前缀可以兼容多模块或多 jar 下的同名路径；`MapperScannerConfigurer` 是 `BeanDefinitionRegistryPostProcessor`，执行时机非常早，必须用 `sqlSessionFactoryBeanName` 传 Bean 名称，如果写成 `ref`，会迫使 `sqlSessionFactory` 提前初始化，此时 `context:property-placeholder` 还没来得及替换 `${jdbc.url}`，数据源拿到的是字面量字符串；`configuration` 属性从 mybatis-spring 1.3.0 才提供，可以直接在 XML 中配置 `Configuration` 属性，它和 `configLocation` 不能同时设置。

## Mapper 接口与 XML：参数和结果映射

接口只声明方法，SQL 写在同名 XML 里。XML 的 `namespace` 必须等于接口全限定名，语句的 `id` 必须等于方法名。参数占位符用 `#{}`，MyBatis 会把它编译成 JDBC 的 `?` 并由 TypeHandler 绑定，能防止 SQL 注入；`${}` 是字符串直接拼接，只适合排序字段这类无法参数化且经过白名单校验的场景。多个参数时用 `@Param` 起名，别依赖编译时保留的参数名。主键回填靠 `useGeneratedKeys` 和 `keyProperty`。

```xml
<mapper namespace="com.example.mapper.UserMapper">
  <select id="findById" parameterType="long"
          resultType="com.example.entity.User">
    SELECT id, user_name, email, created_at
    FROM t_user WHERE id = #{id}
  </select>

  <insert id="insert" parameterType="com.example.entity.User"
          useGeneratedKeys="true" keyProperty="id">
    INSERT INTO t_user (user_name, email, created_at)
    VALUES (#{userName}, #{email}, #{createdAt})
  </insert>
</mapper>
```

前面的配置开启了 `mapUnderscoreToCamelCase`，`user_name` 这类列可以直接映射到 `userName` 属性；列名与属性差异较大时再写 `resultMap` 显式对应。

`Invalid bound statement` 可以按这个顺序排查：接口方法名和语句 `id` 是否完全一致（包括大小写）；XML 的 `namespace` 是否写错；`mapperLocations` 的通配路径能否匹配到文件；接口所在包是否被 `MapperScannerConfigurer` 扫描到；XML 放在 `src/main/java` 下时，Maven 默认不会把它复制到 classpath，需要在 pom 的 resources 里额外声明，或者移到 resources。XML 解析失败也可能让语句没加载，但异常容易埋在一长串启动日志中间，不要只盯着最后一个报错。

## 事务：异常为什么没触发回滚

事务管理器用 `DataSourceTransactionManager`，开启注解事务：

```xml
<!-- applicationContext.xml 片段，需声明 tx 命名空间 -->
<bean id="transactionManager"
      class="org.springframework.jdbc.datasource.DataSourceTransactionManager">
  <property name="dataSource" ref="dataSource"/>
</bean>
<tx:annotation-driven transaction-manager="transactionManager"/>
```

事务管理器引用的 `dataSource` 必须和 `SqlSessionFactoryBean` 用的是同一个，否则 Spring 事务和 MyBatis 拿到的是不同连接，事务自然不生效。进入 `@Transactional` 代理方法后，Spring 取出连接、关闭自动提交并绑定到当前线程；`SqlSessionTemplate` 执行 SQL 时发现线程上有 Spring 事务，就复用这个连接；方法正常结束由 Spring 提交，抛出符合规则的异常则回滚。

```java
@Service
public class UserService {

    @Autowired
    private UserMapper userMapper;

    @Transactional(rollbackFor = Exception.class)
    public void createAndCheck(User user) throws Exception {
        userMapper.insert(user);
        if (user.getEmail() == null) {
            throw new Exception("邮箱不能为空"); // 受检异常，需 rollbackFor 才会回滚
        }
    }
}
```

事务不生效的情况集中在几处。默认只对 `RuntimeException` 和 `Error` 回滚，受检异常必须写 `rollbackFor = Exception.class`，或者包装成运行时异常。同一个类里 `this.otherTransactionalMethod()` 属于自调用，不经过 Spring 代理，事务注解等于没写，需要拆到另一个 Bean。方法不是 `public`、类是 `final` 的（CGLIB 无法生成子类）也不会被拦截。方法里把异常 catch 住不再抛出，也没有调用 `TransactionAspectSupport.currentTransactionStatus().setRollbackOnly()`，事务会照常提交。传播行为默认是 `REQUIRED`，会加入外层事务；希望内层失败不影响外层得用 `REQUIRES_NEW`，代价是同时占用第二个数据库连接。

## 会话管理与自动提交

`SqlSession` 本身不是线程安全的，不要存成单例字段共享；`SqlSessionTemplate` 才是线程安全的，内部通过代理为每次调用获取合适的会话。使用 Spring 管理的 Mapper 时有一个反直觉的行为：即使连接关了自动提交，只要当前不在 Spring 事务中，每次 Mapper 调用都会被自动提交，结束后会话即关闭，对 Spring 管理的 `SqlSession` 调 `commit()`、`rollback()` 或 `close()` 还会抛 `UnsupportedOperationException`。如果绕过 Mapper 直接注入 `SqlSessionFactory` 调 `openSession()`，MyBatis 默认不开自动提交，写操作必须自己 `commit()` 并 `close()`，`openSession(true)` 则脱离 Spring 事务管理。

Web 环境里，`ContextLoaderListener` 加载的根上下文被重复加载，或者事务注解所在的包不在组件扫描范围内，表现同样是不报错但事务没起作用。遇到“怎么都不回滚”，先确认 Service Bean 是不是代理对象，再检查连接上的 `autocommit` 状态，比盲改配置快得多。

## 参考文档

- [MyBatis 3 — Configuration](https://mybatis.org/mybatis-3/configuration.html)
- [MyBatis 3 — Mapper XML Files](https://mybatis.org/mybatis-3/sqlmap-xml.html)
- [mybatis-spring — Mappers](https://mybatis.org/spring/mappers.html)
- [mybatis-spring — Transactions](https://mybatis.org/spring/transactions.html)
- [MyBatis Tutorial: Part 4 – Spring Integration — SivaLabs](https://www.sivalabs.in/blog/mybatis-tutorial-part4-spring-integration/)
