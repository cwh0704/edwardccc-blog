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

这套组合在 Java 8 环境下可以选 Spring 4.3.x、MyBatis 3.4.x、mybatis-spring 1.3.x、MySQL Connector/J 5.1.x，连接池用 HikariCP 2.x。核心依赖只有 Spring 的 `context`、`jdbc`、`tx` 模块，MyBatis 本体，以及负责桥接两者的 `mybatis-spring`。

版本匹配关系不能混搭：`mybatis-spring` 1.3.x 对应 MyBatis 3.4.x 与 Spring 4.x，如果误引旧版 1.2.x，初始化 `SqlSessionFactoryBean` 时容易直接报 `NoSuchMethodError` 或类找不到。

### 目录组织约定

目录结构建议把 Spring 配置、数据库连接属性和 SQL 映射文件统一放在 `src/main/resources` 下，让 Mapper 接口包名与 XML 相对路径保持一致，避免打包时漏掉映射文件。

```text
src/main/java/com/example/
  entity/User.java
  entity/UserProfile.java
  mapper/UserMapper.java
  service/UserService.java
src/main/resources/
  applicationContext.xml
  jdbc.properties
  mapper/UserMapper.xml
```

## 装配数据源、SqlSessionFactory 和 Mapper

`SqlSessionFactoryBean` 实现了 Spring 的 `FactoryBean` 接口，容器注入给其他组件的是它 `getObject()` 返回的 `SqlSessionFactory` 实例。`MapperScannerConfigurer` 则扫描指定包下的 Mapper 接口，为每个接口动态注册 `MapperFactoryBean` 代理。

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
      <property name="logImpl" value="org.apache.ibatis.logging.stdout.StdOutImpl"/>
    </bean>
  </property>
</bean>

<bean class="org.mybatis.spring.mapper.MapperScannerConfigurer">
  <property name="basePackage" value="com.example.mapper"/>
  <property name="sqlSessionFactoryBeanName" value="sqlSessionFactory"/>
</bean>
```

### 容器初始化顺序陷阱

`mapperLocations` 带上 `classpath*:` 前缀可以扫描多模块或依赖 jar 里的同名目录，单写 `classpath:` 只会匹配第一个找到的路径。`configuration` 属性从 mybatis-spring 1.3.0 起提供，能直接在 Spring XML 里调整 MyBatis 全局设置，但不能和 `configLocation` 同时配置，否则启动期会抛出参数冲突异常。

`MapperScannerConfigurer` 实现了 `BeanDefinitionRegistryPostProcessor`，在 Spring 容器刷新周期里的执行阶段远早于 `PropertySourcesPlaceholderConfigurer`。

正因执行时机偏早，配置里必须用 `sqlSessionFactoryBeanName` 传入字符串形式的 Bean 名称。如果误写成 `sqlSessionFactory` 的 `ref` 引用，会迫使 `sqlSessionFactory` 和 `dataSource` 提前实例化，此时 `${jdbc.url}` 还没被占位符处理器替换，连接池拿到的就是字面量字符串，启动直接报错。

### 数据源连接串与连接池超时

纯 XML 工程里的 `jdbc.properties` 除了账号密码，最好把编码与时区参数显式写全，例如在 MySQL 5.1 驱动连接串上附带 `useUnicode=true&characterEncoding=utf8&useSSL=false`，避免中文插入变成问号或启动日志刷屏 SSL 警告。

连接池层面，`HikariDataSource` 的 `maxLifetime` 应当比 MySQL 服务端的 `wait_timeout`（默认 8 小时）略短几分钟。若池内空闲连接存活时间超过了服务端主动断开的阈值，业务线程借出失效连接执行第一条 SQL 时就会抛出 `Communications link failure`。

## Mapper 接口与完整 CRUD 映射

接口只声明方法签名，SQL 集中在同名 XML 中。XML 的 `namespace` 必须与接口全限定名逐字一致，语句 `id` 必须对应方法名。方法有多个入参时，统一加上 `@Param` 注解指定参数名，不依赖编译选项保留形参名称。

```java
package com.example.mapper;

import com.example.entity.User;
import org.apache.ibatis.annotations.Param;
import java.util.List;

public interface UserMapper {
    User findWithProfileById(@Param("id") Long id);
    List<User> listOrdered(@Param("status") Integer status, @Param("orderCol") String orderCol);
    int insert(User user);
    int updateSelective(User user);
    int deleteById(@Param("id") Long id);
}
```

### 增删改查与 resultMap 联表映射

单表查询靠 `mapUnderscoreToCamelCase` 就能把 `user_name` 映射到 `userName`，涉及联表或字段名差异较大时，需要显式定义 `resultMap`。更新语句使用 `<set>` 配合 `<if>` 做动态字段拼接，`<set>` 会自动裁剪末尾多余的逗号，避免只传部分字段时拼出非法 SQL。

```xml
<mapper namespace="com.example.mapper.UserMapper">
  <resultMap id="UserWithProfileMap" type="com.example.entity.User">
    <id column="id" property="id"/>
    <result column="user_name" property="userName"/>
    <result column="email" property="email"/>
    <result column="status" property="status"/>
    <result column="created_at" property="createdAt"/>
    <association property="profile" javaType="com.example.entity.UserProfile">
      <id column="profile_id" property="id"/>
      <result column="city" property="city"/>
      <result column="phone" property="phone"/>
    </association>
  </resultMap>

  <select id="findWithProfileById" resultMap="UserWithProfileMap">
    SELECT u.id, u.user_name, u.email, u.status, u.created_at,
           p.id AS profile_id, p.city, p.phone
    FROM t_user u
    LEFT JOIN t_user_profile p ON p.user_id = u.id
    WHERE u.id = #{id}
  </select>

  <select id="listOrdered" resultType="com.example.entity.User">
    SELECT id, user_name, email, status, created_at
    FROM t_user
    WHERE status = #{status}
    ORDER BY ${orderCol} DESC
  </select>

  <insert id="insert" parameterType="com.example.entity.User"
          useGeneratedKeys="true" keyProperty="id">
    INSERT INTO t_user (user_name, email, status, created_at)
    VALUES (#{userName}, #{email}, #{status}, #{createdAt})
  </insert>

  <update id="updateSelective" parameterType="com.example.entity.User">
    UPDATE t_user
    <set>
      <if test="userName != null and userName != ''">user_name = #{userName},</if>
      <if test="email != null">email = #{email},</if>
      <if test="status != null">status = #{status},</if>
    </set>
    WHERE id = #{id}
  </update>

  <delete id="deleteById">
    DELETE FROM t_user WHERE id = #{id}
  </delete>
</mapper>
```

插入语句开启 `useGeneratedKeys="true"` 并指定 `keyProperty="id"`，MySQL 生成的自增主键会自动回填到入参对象的 `id` 字段，后续关联写子表时可以直接取用。更新语句如果所有 `<if>` 条件都不满足，`<set>` 会生成空子句导致语法报错，Service 层调用前应校验至少有一个变更字段，或把 `updated_at = NOW()` 固定放进 `<set>` 里。

### 占位符 `#{}` 与 `${}` 的编译差异

`#{}` 和 `${}` 在 MyBatis 解析 SQL 时的行为截然不同，选错会直接引入 SQL 注入风险或导致预编译缓存失效。

| 对比维度 | `#{}` 占位符 | `${}` 字符串替换 |
| :--- | :--- | :--- |
| JDBC 编译结果 | 编译为 `PreparedStatement` 的 `?` 占位符 | 解析阶段直接拼接为原始 SQL 文本 |
| 类型与引号处理 | 交由 `TypeHandler` 绑定，字符串自动转义 | 无类型处理，原样拼入语句 |
| SQL 注入防护 | 天然隔离参数值与语句结构，防止注入 | 存在注入风险，严禁直接接收用户输入 |
| 适用场景 | `WHERE` 条件值、`INSERT`/`UPDATE` 字段值 | 动态表名、列名或 `ORDER BY` 排序字段 |

`listOrdered` 里排序列无法用 `?` 参数化，只能写成 `${orderCol}`，但 Service 层在传入前必须经过固定白名单集合校验（例如只允许 `id`、`created_at`），不匹配直接抛参数异常或回落到默认列。

### Invalid bound statement 排查顺序

遇到 `Invalid bound statement (not found)` 时，按固定顺序核对五处即可定位：接口方法名与 XML 语句 `id` 是否大小写完全一致；`namespace` 是否等于接口全限定名；`mapperLocations` 通配路径是否覆盖了实际文件；接口包是否在 `MapperScannerConfigurer` 的 `basePackage` 下。

还有一种隐蔽情况是把 XML 放在 `src/main/java` 目录里。Maven 默认打包只复制 `src/main/resources` 下的静态文件，不会把 Java 源码目录中的 XML 拷贝到 `target/classes`，这类工程要么把映射文件挪回 `resources`，要么在 `pom.xml` 的 `<resources>` 里显式放行 `**/*.xml`。

XML 本身存在标签闭合错误或 DTD 解析失败时，MyBatis 同样不会注册该文件下的语句。相关异常往往夹在较长的启动日志中间，排查时要往前翻看 `SqlSessionFactoryBean` 初始化阶段的栈信息，别只看最后一次请求报错。

## Spring 与 MyBatis 的事务协作链路

事务管理器采用 `DataSourceTransactionManager`，并启用注解驱动事务：

```xml
<!-- applicationContext.xml 片段，需声明 tx 命名空间 -->
<bean id="transactionManager"
      class="org.springframework.jdbc.datasource.DataSourceTransactionManager">
  <property name="dataSource" ref="dataSource"/>
</bean>
<tx:annotation-driven transaction-manager="transactionManager"/>
```

事务管理器引用的 `dataSource` 必须与 `SqlSessionFactoryBean` 指向同一个 Bean。如果各自配了两个连接池实例，Spring 开启事务绑定的是一条连接，MyBatis 执行 SQL 时取到的是另一条连接，回滚无从谈起。

### 连接绑定与复用的调用链

进入带 `@Transactional` 的 Service 方法后，Spring AOP 代理先通过 `DataSourceTransactionManager` 取出连接、关闭自动提交并注册到当前线程的 `ThreadLocal`。随后方法内多次调用 Mapper，都会沿同一条链路拿到已经绑定的 `SqlSession` 和 JDBC `Connection`。

```text
UserService (AOP Proxy, @Transactional)
  │
  ├─1. 开启事务: DataSourceTransactionManager.doBegin()
  │    └─ 从 dataSource 取 Connection, setAutoCommit(false)
  │    └─ TransactionSynchronizationManager.bindResource(dataSource, ConnectionHolder)
  │
  ├─2. 执行 Mapper: UserMapper (JDK Dynamic Proxy -> MapperProxy)
  │    └─ SqlSessionTemplate
  │         └─ SqlSessionInterceptor.invoke()
  │              └─ SqlSessionUtils.getSqlSession(sessionFactory, executorType, exTranslator)
  │                   ├─ 查 TransactionSynchronizationManager.getResource(sessionFactory)
  │                   ├─ 首次命中为空 -> 新建 SqlSession 并注册事务同步器
  │                   │    └─ SpringManagedTransaction 通过 DataSourceUtils.getConnection()
  │                   │       复用到第 1 步绑定的同一条 JDBC Connection
  │                   └─ 后续调用命中缓存 -> 直接复用当前事务内的 SqlSession
  │
  └─3. 退出方法: 正常结束 -> commit 并释放连接；命中回滚规则 -> rollback 并释放连接
```

### 本地 DEBUG 日志印证连接复用

在本地单元测试环境下，把 `logImpl` 设为 `StdOutImpl` 并打开 `org.mybatis.spring` 与 `org.springframework.jdbc` 的 DEBUG 日志，调用一次包含插入和更新两步操作的 `@Transactional` 方法，可以看到完整的连接复用过程：

```text
DEBUG DataSourceTransactionManager - Creating new transaction with name [com.example.service.UserService.createAndActivate]
DEBUG DataSourceTransactionManager - Acquired Connection [HikariProxyConnection@184329102 wrapping com.mysql.jdbc.JDBC4Connection@61e717c2] for JDBC transaction
DEBUG DataSourceTransactionManager - Switching JDBC Connection [HikariProxyConnection@184329102] to manual commit
DEBUG SqlSessionUtils - Creating a new SqlSession
DEBUG SqlSessionUtils - Registering transaction synchronization for SqlSession [org.apache.ibatis.session.defaults.DefaultSqlSession@3e27ba32]
DEBUG SpringManagedTransaction - JDBC Connection [HikariProxyConnection@184329102] will be managed by Spring
==>  Preparing: INSERT INTO t_user (user_name, email, status, created_at) VALUES (?, ?, ?, ?)
==> Parameters: alice(String), alice@example.com(String), 0(Integer), 2017-08-16 20:15:00.0(Timestamp)
<==    Updates: 1
DEBUG SqlSessionUtils - Releasing transactional SqlSession [org.apache.ibatis.session.defaults.DefaultSqlSession@3e27ba32]
DEBUG SqlSessionUtils - Fetched SqlSession [org.apache.ibatis.session.defaults.DefaultSqlSession@3e27ba32] from current transaction
==>  Preparing: UPDATE t_user SET status = ? WHERE id = ?
==> Parameters: 1(Integer), 1001(Long)
<==    Updates: 1
DEBUG SqlSessionUtils - Releasing transactional SqlSession [org.apache.ibatis.session.defaults.DefaultSqlSession@3e27ba32]
DEBUG SqlSessionUtils - Transaction synchronization committing SqlSession [org.apache.ibatis.session.defaults.DefaultSqlSession@3e27ba32]
DEBUG DataSourceTransactionManager - Committing JDBC transaction on Connection [HikariProxyConnection@184329102]
```

日志里两次 SQL 执行前后的 `DefaultSqlSession@3e27ba32` 和 `HikariProxyConnection@184329102` 地址完全一致。第一次执行完出现的 `Releasing transactional SqlSession` 只是减少事务引用计数，并不会关闭底层连接，真正的提交和归还连接池发生在退出 Service 方法之时。

## 异常不回滚的常见原因与会话边界

明确了代理与连接绑定机制后，事务代码里的异常行为就容易预判：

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
        user.setStatus(1);
        userMapper.updateSelective(user);
    }
}
```

### 事务失效场景对照

Spring 声明式事务基于 AOP 代理实现，配置和写法上常见几类失效原因：

- 默认只对 `RuntimeException` 和 `Error` 回滚，抛出受检异常（如 `IOException`、`Exception`）时必须显式声明 `rollbackFor = Exception.class`，或包装成运行时异常再抛出。
- 同一个 Service 类里用 `this.innerMethod()` 自调用带注解的方法，请求没有经过外部代理对象，事务拦截器不会介入，需要拆分到独立 Bean。
- 方法可见性不是 `public`，或者类声明为 `final` 导致 CGLIB 无法生成子类代理，注解会被静默忽略。
- 方法内 `catch` 了异常但没有继续抛出，也没有调用 `TransactionAspectSupport.currentTransactionStatus().setRollbackOnly()`，代理感知不到异常，事务仍会正常提交。
- 默认传播行为 `REQUIRED` 会加入外层事务；需要内层独立提交且失败不连累外层时应选 `REQUIRES_NEW`，代价是同一线程同时持有两条数据库连接，池容量偏小时可能引发连接等待死锁。

### SqlSession 线程安全与自动提交规则

`DefaultSqlSession` 内部持有执行器、一级缓存和连接状态，不是线程安全的，绝不能作为单例字段注入到多线程共享的 Bean 里。Spring 注入 Mapper 代理时底层封装的是 `SqlSessionTemplate`，它通过 `SqlSessionInterceptor` 按每次调用动态获取或复用会话，因此可以安全地作为单例使用。

使用 Spring 托管的 Mapper 时，即使底层连接池关闭了自动提交，只要当前线程不在 Spring 事务内，每次调用结束后 `SqlSessionTemplate` 都会自动提交并关闭本次临时会话。如果业务代码尝试对 Spring 管理的 `SqlSession` 手工调用 `commit()`、`rollback()` 或 `close()`，会直接抛出 `UnsupportedOperationException`。

反过来，如果绕过 Mapper 直接注入 `SqlSessionFactory` 手工调 `openSession()`，MyBatis 默认关闭自动提交，写操作必须自行 `commit()` 和 `close()`，且该会话完全脱离 Spring 事务管理，外层 `@Transactional` 抛出异常也不会帮它回滚。

### 一级缓存在事务内外的差异

MyBatis 默认开启基于 `SqlSession` 作用域的一级缓存。没有开启 Spring 事务时，每次调用 Mapper 都会新建并关闭一个临时 `SqlSession`，一级缓存跨调用无法复用；一旦方法加上 `@Transactional`，整个事务期间多次查询复用同一个 `SqlSession`，相同 SQL 和参数会直接命中一级缓存，不再发往 MySQL。

当同一事务内既用了 MyBatis 查询，又通过 `JdbcTemplate` 或存储过程修改了同一行数据时，一级缓存可能返回过期的旧对象。这类混合访问场景可以在对应 `<select>` 标签上设置 `flushCache="true"`，或在全局 `Configuration` 中把 `localCacheScope` 调整为 `STATEMENT` 关闭会话级缓存。

Web 工程使用 `ContextLoaderListener` 配合 `DispatcherServlet` 时，如果父子容器把同一个 Service 包扫描了两遍，子容器里的未代理 Bean 可能覆盖掉父容器带事务代理的 Bean，表现是不报任何错但回滚不生效。

遇到事务失灵，先在断点里检查注入的 Service 对象是不是 `$Proxy` 或 `$$EnhancerBySpringCGLIB` 代理实例，再对照 DEBUG 日志核对连接地址与 `manual commit` 状态，比反复试改 XML 快得多。

## 参考文档

- [MyBatis 3 — Configuration](https://mybatis.org/mybatis-3/configuration.html)
- [MyBatis 3 — Mapper XML Files](https://mybatis.org/mybatis-3/sqlmap-xml.html)
- [mybatis-spring — Mappers](https://mybatis.org/spring/mappers.html)
- [mybatis-spring — Transactions](https://mybatis.org/spring/transactions.html)
- [MyBatis Tutorial: Part 4 – Spring Integration — SivaLabs](https://www.sivalabs.in/blog/mybatis-tutorial-part4-spring-integration/)
