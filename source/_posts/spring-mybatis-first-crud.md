---
title: "Spring + MyBatis 第一个 CRUD：XML 配置与事务基础"
date: 2017-08-16 22:09:00
description: "用 XML 配置把 Spring、MyBatis 和 MySQL 串起来完成第一个增删改查，讲清 SqlSession 的生命周期、Mapper 绑定、事务管理器配置，以及绑定失败和事务不回滚的常见原因。"
categories:
  - 后端开发
tags:
  - Spring
  - MyBatis
  - MySQL
cover: /img/covers/spring-mybatis-first-crud.svg
---

不用 Spring Boot，纯靠 XML 把 Spring、MyBatis 和 MySQL 搭成一个能跑的 CRUD 工程，最容易卡住人的通常不是业务代码，而是两个报错：调用时抛出 `Invalid bound statement (not found)`，以及数据明明插进去了，方法抛异常却没有回滚。下面按实际配置顺序把这条链路走一遍，并把这两个问题拆开讲。

<!-- more -->

## 依赖与工程结构

当时的常见组合是 Spring 4.3.x、MyBatis 3.4.x、mybatis-spring 1.3.x、MySQL Connector/J 5.1.x，连接池用 HikariCP 2.x。核心依赖只有三块：Spring 的 context、jdbc、tx 模块，MyBatis 本身，以及把两者粘起来的 mybatis-spring。Maven 里注意 mybatis-spring 的版本要和 MyBatis 匹配，混用旧版容易在 `SqlSessionTemplate` 初始化时报类找不到。

目录结构建议把配置和映射文件都放在 resources 下，避免接口在 java 目录、XML 在 resources 目录却对不上路径：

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

`SqlSessionFactory` 负责创建会话，`MapperScannerConfigurer` 会扫描接口并注册成 Spring Bean，真正的代理逻辑由 mybatis-spring 提供。几个关键点：用 `classpath*:` 前缀兼容多模块或多 jar 下的映射文件；`MapperScannerConfigurer` 使用 `sqlSessionFactoryBeanName` 而不是 `ref`，因为它是 BeanDefinitionRegistryPostProcessor，过早注入 `sqlSessionFactory` 会导致 `jdbc.properties` 里的占位符还没被替换就初始化数据源；`configuration` 可以直接打开下划线转驼峰。

```xml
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

## Mapper 接口与 XML：参数和结果映射

接口只声明方法，SQL 写在同名 XML 里，`namespace` 必须等于接口全限定名，语句的 `id` 必须等于方法名。参数占位符用 `#{}`，它会生成 JDBC 的 `?` 并由 TypeHandler 绑定参数，能防止 SQL 注入；`${}` 是字符串直接拼接，只适合排序字段这类无法参数化的白名单场景。多个参数时用 `@Param` 起名，或者老老实实使用 `param1`、`arg0`，别依赖调试时看到的参数名。主键回填靠 `useGeneratedKeys` 和 `keyProperty`。

```xml
<mapper namespace="com.example.mapper.UserMapper">
  <select id="findById" parameterType="long" resultMap="userMap">
    SELECT id, user_name, email, created_at
    FROM t_user WHERE id = #{id}
  </select>

  <insert id="insert" parameterType="com.example.entity.User"
          useGeneratedKeys="true" keyProperty="id">
    INSERT INTO t_user (user_name, email, created_at)
    VALUES (#{userName}, #{email}, #{createdAt})
  </insert>

  <resultMap id="userMap" type="com.example.entity.User">
    <id column="id" property="id"/>
    <result column="user_name" property="userName"/>
    <result column="created_at" property="createdAt"/>
  </resultMap>
</mapper>
```

`Invalid bound statement` 按这个顺序排查：接口方法名和语句 id 是否一致（大小写也要管）；XML 的 namespace 是否写对；`mapperLocations` 的通配路径能否匹配到文件；接口是否真的被 `MapperScannerConfigurer` 扫到；如果 XML 放在 `src/main/java` 下，Maven 默认不会把它打进 classpath，需要在 pom 的 resources 里额外配置。还有一种情况是 MyBatis 全局配置里写错了别名导致 XML 解析失败，启动日志里通常能看到解析异常，不要只盯着最后一个报错。

## 事务：异常为什么没触发回滚

事务管理器用 `DataSourceTransactionManager`，再开启 `<tx:annotation-driven/>`。它的工作原理是：进入带 `@Transactional` 的代理方法时从数据源取出连接，关闭自动提交并绑定到当前线程；MyBatis 的 `SqlSessionTemplate` 在执行 SQL 时发现线程上存在 Spring 事务，就复用同一个连接，不再自己提交；方法正常结束由 Spring 提交，抛出符合回滚规则的异常则回滚。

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

事务不生效的坑集中在几个地方。默认只对 `RuntimeException` 和 `Error` 回滚，受检异常必须写 `rollbackFor = Exception.class`，或者把异常包装成运行时异常。同一个类里 `this.otherTransactionalMethod()` 是自调用，不经过 Spring 代理，事务注解等于没写，需要拆分到另一个 Bean 或注入自身代理。方法不是 `public`、类是 `final` 的（CGLIB 无法覆写）也不会被拦截。方法内部把异常 catch 住没有再抛，也没有调用 `TransactionAspectSupport.currentTransactionStatus().setRollbackOnly()`，事务会正常提交。还有传播行为，默认 `REQUIRED` 会加入外层事务，想让内层失败不影响外层得用 `REQUIRES_NEW`，但同时会占用第二个数据库连接。

## 两个易忽略的边界

`SqlSession` 本身不是线程安全的，不要把它存成单例字段共享；`SqlSessionTemplate` 才是线程安全的，内部通过代理为每次调用获取合适的会话。如果绕过 Mapper 直接注入 `SqlSessionFactory` 调 `openSession()`，记得 MyBatis 默认不会自动提交，用完必须 `commit()` 和 `close()`，而入参为 `true` 的 `openSession(true)` 又会脱离 Spring 事务管理。最后，web 环境里 `ContextLoaderListener` 加载的根上下文如果被重复加载，或者事务注解所在的包不在组件扫描范围内，表现同样是不报错但事务没起作用。遇到“怎么都不回滚”，先确认 Service Bean 到底是不是代理对象，再去看连接上的 `autocommit` 状态，比盲改配置快得多。
