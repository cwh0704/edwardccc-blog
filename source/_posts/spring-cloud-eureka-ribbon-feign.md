---
title: "Spring Cloud 微服务入门：Eureka、Ribbon 与 Feign"
date: 2019-02-16 15:55:00
description: "用 Eureka、Ribbon 和 Feign 搭建基础微服务调用链，解释注册续约与感知延迟、自我保护、客户端负载均衡以及超时重试的配置边界，并列出实际使用中容易误判的地方。"
categories:
  - 架构与分布式
tags:
  - Spring Cloud
  - 微服务
cover: /img/covers/spring-cloud-eureka-ribbon-feign.svg
---

调用方从写死地址改成服务名之后，仍可能继续访问已经退出的实例。服务发现、实例选择和 HTTP 调用各自保存状态，也各自处理失败。以 Spring Cloud Greenwich 与 Spring Boot 2.1 为例，沿着这三层检查缓存和超时，比把全部异常归为“注册中心不稳定”更容易定位。

<!-- more -->

## Eureka 的租约与缓存不是健康检查

服务端通过 server starter 与 `@EnableEurekaServer` 提供注册接口；业务客户端通过 client starter 注册并拉取列表。应用名决定服务标识，实例标识需要能区分同一个应用的多个进程。仅设置相同应用名，不会让消费者自动知道哪个实例真的能处理业务。

客户端默认每三十秒续约，租约过期配置默认九十秒，注册表拉取默认三十秒。租约到期也不等于立刻剔除，服务端清理任务还有自己的周期。正常关闭可主动取消注册，强制终止只能等待过期与缓存刷新；自我保护期间，旧记录可能保留更久。

服务端有读写缓存与只读缓存，客户端也保留本地注册表。注册和取消会影响服务端缓存，但只读同步、客户端抓取和 Ribbon 列表更新仍可能晚一步。读写缓存的过期时间不能直接加到每次感知延迟上，失效机制与周期刷新需要分开看。

自我保护根据近期续约量判断是否发生大面积连接异常，触发后会停止剔除租约，以免把可用实例一起清掉。默认阈值使用期望续约量的百分之八十五。修改客户端心跳周期时，应同步检查服务端期望周期，否则阈值可能与实际发送频率不一致。

它保护注册表的可用性，不保证缓存中每个地址健康。节点间注册信息允许暂时不一致，消费者必须面对旧地址和连接失败。生产上不应仅为了控制台警告就关闭保护；排障时先核对续约数量、服务端连接与实例真实状态，再决定是否手工下线。

## Ribbon 的列表、规则与调用路径

`@LoadBalanced` 的 RestTemplate 使用服务名作为 URL 的 host，拦截器从负载均衡器获取实例，再替换成实际地址。Eureka 负责提供候选列表，Ribbon 负责选择一次调用的目标，两者的缓存更新时间并不必然相同。

Spring Cloud 的默认规则是 ZoneAvoidanceRule，兼顾区域与可用性信息，不能直接把原生 Ribbon 的轮询规则当成框架默认值。实验显式指定 RoundRobinRule，用两个正常实例检查交替选择；随机、权重和可用性过滤规则需要额外样本和状态，不能拿同一输出断言。

每个服务名有独立客户端上下文，默认可能懒加载，第一次调用会创建相关组件。预热可以降低初始化干扰，但不能保证新实例已被所有消费者拉取。通过 `@RibbonClient` 定义专用配置时，应放在业务组件扫描范围外，避免变成所有服务共享的配置。

| 层次 | 保存的状态 | 典型失败 |
| --- | --- | --- |
| Eureka 服务端 | 租约与响应缓存 | 地址仍在列表但进程已退出 |
| Eureka 客户端 | 本地注册表 | 拉取失败后继续使用旧数据 |
| Ribbon | 服务列表、选择规则、失败统计 | 可选实例为空或选到失效地址 |
| Feign | 编码解码、请求选项、代理 | 协议错误、超时或降级未启用 |

## 本地验证 Ribbon 与 Feign

### 绕开注册中心的可控实验

实验使用 JDK 8、Maven、Python 3、Boot 2.1.2 和 Greenwich.RELEASE。两个本地 HTTP 服务分别返回 A 和 B，客户端使用固定服务列表。这样能验证实际 Ribbon 与 Feign 调用，不需要把注册中心缓存和租约干扰加入断言。

依赖保存为 `pom.xml`，程序保存为 `src/main/java/demo/CloudProbe.java`。

```xml
<project xmlns="http://maven.apache.org/POM/4.0.0"
         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>2.1.2.RELEASE</version></parent>
  <groupId>demo</groupId><artifactId>cloud-probe</artifactId><version>1.0</version>
  <properties><java.version>1.8</java.version></properties>
  <dependencyManagement><dependencies>
    <dependency><groupId>org.springframework.cloud</groupId><artifactId>spring-cloud-dependencies</artifactId><version>Greenwich.RELEASE</version><type>pom</type><scope>import</scope></dependency>
  </dependencies></dependencyManagement>
  <dependencies>
    <dependency><groupId>org.springframework.cloud</groupId><artifactId>spring-cloud-starter-openfeign</artifactId></dependency>
    <dependency><groupId>org.springframework.cloud</groupId><artifactId>spring-cloud-starter-netflix-ribbon</artifactId></dependency>
    <dependency><groupId>org.springframework.cloud</groupId><artifactId>spring-cloud-starter-netflix-eureka-client</artifactId></dependency>
  </dependencies>
  <build><plugins>
    <plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin>
  </plugins></build>
</project>
```

```java
package demo;

import java.util.Arrays;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.cloud.client.loadbalancer.LoadBalanced;
import org.springframework.cloud.openfeign.EnableFeignClients;
import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.client.RestTemplate;

@SpringBootApplication
@EnableFeignClients(clients = CloudProbe.StockClient.class)
public class CloudProbe {
    @Bean @LoadBalanced public RestTemplate restTemplate() { return new RestTemplate(); }
    @FeignClient(name = "inventory-service")
    public interface StockClient {
        @GetMapping("/stock") String stock();
    }
    public static void main(String[] args) {
        try (ConfigurableApplicationContext ctx = SpringApplication.run(CloudProbe.class, args)) {
            RestTemplate rest = ctx.getBean(RestTemplate.class);
            String[] hosts = {
                rest.getForObject("http://inventory-service/stock", String.class),
                rest.getForObject("http://inventory-service/stock", String.class)
            };
            Arrays.sort(hosts);
            if (!Arrays.equals(hosts, new String[]{"A", "B"})) throw new AssertionError(Arrays.toString(hosts));
            System.out.println("restHosts=" + Arrays.toString(hosts));
            String reply = ctx.getBean(StockClient.class).stock();
            if (!"A".equals(reply) && !"B".equals(reply)) throw new AssertionError(reply);
            System.out.println("feignHealthy=true");
        }
    }
}
```

```bash
mkdir -p src/main/resources
cat > src/main/resources/application.properties <<'PROPS'
spring.main.web-application-type=none
spring.main.banner-mode=off
logging.level.root=OFF
eureka.client.enabled=false
ribbon.eureka.enabled=false
inventory-service.ribbon.listOfServers=127.0.0.1:18081,127.0.0.1:18082
inventory-service.ribbon.NFLoadBalancerRuleClassName=com.netflix.loadbalancer.RoundRobinRule
inventory-service.ribbon.ConnectTimeout=500
inventory-service.ribbon.ReadTimeout=1000
inventory-service.ribbon.MaxAutoRetries=0
inventory-service.ribbon.MaxAutoRetriesNextServer=0
feign.client.config.inventory-service.connectTimeout=500
feign.client.config.inventory-service.readTimeout=1000
PROPS
cat > stub.py <<'PY'
import signal
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = self.server.label.encode('ascii')
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, fmt, *args):
        return

servers = []
for port, label in [(18081, 'A'), (18082, 'B')]:
    server = HTTPServer(('127.0.0.1', port), Handler)
    server.label = label
    threading.Thread(target=server.serve_forever, daemon=True).start()
    servers.append(server)
print('ready', flush=True)
signal.pause()
PY
python3 stub.py > stub.log 2>&1 &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true' EXIT
for i in $(seq 1 50); do
  grep -q '^ready$' stub.log && break
  kill -0 "$server_pid"
  sleep 0.1
done
grep -q '^ready$' stub.log
mvn -q package
java -jar target/cloud-probe-1.0.jar
```

本地测试环境预期输出，客户端实验尚未运行：

```text
restHosts=[A, B]
feignHealthy=true
```

程序将两次 RestTemplate 结果排序后检查，因此不依赖轮询计数器的初始位置。Feign 也实际请求同一服务名，但输出只检查返回来自候选集合。端口冲突或服务启动失败会终止命令，不能把空响应当成可用结果。

静态服务列表实验的验证范围是 Ribbon 选择与 Feign HTTP 调用。Eureka 租约剔除、自我保护、Hystrix 熔断和集群故障感知需要独立环境与用例；注册中心验证应覆盖正常取消、强制退出和客户端断网，并记录各层列表变化时间。

## Feign 代理与超时重试的组合

Feign 为接口创建 HTTP 代理，Spring MVC 契约负责解析映射注解，底层负载均衡客户端再使用 Ribbon。带路径参数的方法应显式指定参数名，避免依赖编译参数。状态码、业务失败码和网络失败需要分别处理，返回字符串成功不代表业务已经完成。

Greenwich 中 Spring Cloud 提供的 Feign 重试器默认不重试，但 Ribbon 仍可能重试。常见默认值是同实例重试零次、换实例重试一次。最大尝试次数按“同实例次数加一”乘以“下一实例次数加一”估算，外层网关或业务重试再叠加，会扩大实际请求量。

`OkToRetryOnAllOperations=false` 不能代替非幂等保护。连接失败和读取失败的处理可能不同，也可能由定制客户端改变；服务端已经写入但响应丢失时，任何重试都可能重复扣减。写接口应使用业务幂等号，并明确在哪一层允许重试。

Feign 的显式连接与读取选项会传给负载均衡客户端，可能覆盖 Ribbon 的选项。实验把两组值设成相同并关闭重试，便于验证基础调用；正式配置应选一个管理入口，再确认实际生效值。不能看到 Ribbon 文件里写了超时，就认定 Feign 使用的是它。

启用 Hystrix 才会使用 Feign 的 fallback 或 fallbackFactory，`feign.hystrix.enabled` 默认关闭。命令超时要覆盖内层尝试预算和额外开销，网关截止时间又要覆盖整个服务调用。预算是上界规划，不是实测延迟；客户端提前返回也不保证服务端工作已经停止。

## 故障定位与回滚边界

失败时先打印所选实例、服务列表和异常类型，判断发生在发现、连接、读取还是解码。Feign 日志需要接口 logger 为 DEBUG，并配置相应 Logger.Level；FULL 会包含报文和敏感信息，只适合受控排查，日志量也需要上限。

服务端下线前先停止接收新业务，主动取消注册并等待消费者感知，同时允许旧连接排空。仅删除注册记录不会中断已经开始的请求；仅停掉进程又会让缓存消费者继续碰到旧地址。请求幂等和有限重试是下线期间必要的失败边界。

回滚重试或超时配置时，检查调用方实例是否真的重启并加载旧值，同时检查网关和下游配置。只改一层可能留下相反的预算，造成内层仍在处理、外层已经返回降级结果。恢复后用固定服务列表验证调用，再观察真实注册表，避免把基础 HTTP 问题带进服务发现排查。

固定服务列表适合隔离发现问题，不宜长期作为生产旁路。使用哪一种列表来源应在诊断时明确记录，否则恢复注册客户端后仍可能沿用静态地址，扩缩容和下线都不会同步。切回动态发现时清理静态配置，重新建立客户端上下文，并验证新旧实例的实际请求分布。

## 参考文档

- [Spring Cloud Netflix — Service Discovery: Eureka Server](https://cloud.spring.io/spring-cloud-netflix/multi/multi_spring-cloud-eureka-server.html)
- [Spring Cloud Netflix — Client Side Load Balancer: Ribbon](https://cloud.spring.io/spring-cloud-netflix/multi/multi_spring-cloud-ribbon.html)
- [Spring Cloud OpenFeign 2.1.x Reference](https://cloud.spring.io/spring-cloud-openfeign/2.1.x/single/spring-cloud-openfeign.html)
- [Part 1: Creating microservice using Spring Cloud, Eureka and Zuul](https://piotrminkowski.com/2017/02/05/part-1-creating-microservice-using-spring-cloud-eureka-and-zuul/)
