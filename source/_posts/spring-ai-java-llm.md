---
title: "Spring AI 初探：Java 生态接入大模型"
date: 2024-01-19 23:47:00
description: "在 Spring Boot 3.2 中接入 0.8 里程碑版 Spring AI，演示 ChatClient、提示模板与结构化输出，总结版本演进、超时降级和输出校验坑点。"
categories:
  - AI 工程
tags:
  - Spring AI
  - LLM
cover: /img/covers/spring-ai-java-llm.svg
---

2024 年初，Java 团队想接大模型，遇到的第一个问题是生态：OpenAI 官方没有 Java SDK，大家各自用 OkHttp 拼请求，密钥管理、重试、日志、切换模型全都重复造轮子。Spring AI 在这个阶段还是 0.8.x 的里程碑版本，API 还在频繁调整，但它提供的抽象方向是对的：用 ChatModel 屏蔽各家模型差异，用 ChatClient 提供流畅的调用接口，用 Advisor 机制接入 RAG、日志和记忆，用统一的 VectorStore 抽象封装向量库。

这篇记录我在 Spring Boot 3.2 项目里接入它的一次尝试，代码以 0.8 版本为基准，重点是摸清它能做什么、哪些地方还不能直接上生产。

<!-- more -->

## 依赖与配置：先锁版本

Spring AI 当时只有里程碑仓库，没有进入 Maven Central 的正式版，所以必须在 pom 里显式声明仓库并锁定 BOM 版本，不要用动态版本号，否则一次快照更新就可能编译不过：

```xml
<dependencyManagement>
  <dependencies>
    <dependency>
      <groupId>org.springframework.ai</groupId>
      <artifactId>spring-ai-bom</artifactId>
      <version>0.8.1</version>
      <type>pom</type>
      <scope>import</scope>
    </dependency>
  </dependencies>
</dependencyManagement>

<dependencies>
  <dependency>
    <groupId>org.springframework.ai</groupId>
    <artifactId>spring-ai-openai-spring-boot-starter</artifactId>
  </dependency>
</dependencies>
```

模型配置放在 application.yml，密钥通过环境变量注入，不要提交到仓库：

```yaml
spring:
  ai:
    openai:
      api-key: ${OPENAI_API_KEY}
      chat:
        options:
          model: gpt-4-1106-preview
          temperature: 0.2
```

如果要接本地或私有部署模型，可以换成 Ollama 的 starter，或者把兼容 OpenAI 协议的推理服务地址指过去，代码层面用同一个 ChatModel 接口，这也是这套抽象最实际的价值。

## ChatClient 与提示模板

ChatModel 是底层统一接口，直接调用要自己拼 Prompt、处理返回的 ChatResponse；ChatClient 是 0.8 引入的流畅 API，适合业务代码。我在配置类里注册一个带默认系统提示的 ChatClient，让所有调用都带上统一的角色约束：

```java
@Configuration
public class AiConfig {
    @Bean
    public ChatClient chatClient(ChatModel chatModel) {
        return ChatClient.builder(chatModel)
                .defaultSystem("你是一名严谨的 Java 技术助手。答案必须基于给定资料，资料不足时明确说不知道，不要编造接口和版本号。")
                .build();
    }
}
```

业务里用 PromptTemplate 管理变量，避免字符串拼接导致提示词散落。同时可以用 BeanOutputConverter 要求模型按指定 JSON 结构返回，再映射为 Java record；它的原理是在提示词里附上 JSON Schema 和格式说明，解析时反序列化，模型并不保证一定输出合法 JSON，所以调用方仍要校验并准备重试：

```java
@Service
public class ReviewService {
    private final ChatClient chatClient;
    private final BeanOutputConverter<ReviewResult> converter =
            new BeanOutputConverter<>(ReviewResult.class);

    public ReviewService(ChatClient chatClient) {
        this.chatClient = chatClient;
    }

    public ReviewResult review(String diff) {
        PromptTemplate template = new PromptTemplate("""
                请审查下面的代码变更，按以下格式输出：
                {format}
                变更内容：
                {diff}
                """);
        Prompt prompt = template.create(Map.of(
                "format", converter.getFormat(),
                "diff", diff));
        String content = chatClient.prompt(prompt).call().content();
        try {
            return converter.convert(content);
        } catch (Exception e) {
            throw new IllegalStateException("模型返回不符合预期结构", e);
        }
    }

    public record ReviewResult(String risk, List<String> issues, String suggestion) {}
}
```

工具的用法在 0.8 里还在演进：当时是通过注册 FunctionCallback 包装本地 Bean，并在请求选项里指定启用的函数名，模型返回调用意图后由框架执行并再次请求模型。这个机制本身不复杂，难点在参数校验和权限控制：模型生成的参数不可信，查订单、改状态的工具要像对外接口一样做鉴权和幂等。接口形式在后续里程碑里会从回调式转向注解声明，所以别把调用细节散落在业务代码里。

## RAG、Advisor 与边界

RAG 在 Spring AI 里被包装成 QuestionAnswerAdvisor 加 VectorStore：请求进来时 Advisor 先拿问题去向量库检索，把召回片段拼进提示词，再把模型响应的拼装结果交回给调用方。好处是业务代码只看到一个 ChatClient 调用；坏处是检索参数、重排和引用标注被隐藏在 Advisor 里，调效果时要下去翻源码和日志。

这一年用下来，有几条边界必须提前划清楚。第一，版本和 API 不稳定是最大的工程风险，0.8 到后续里程碑的包名、类名都有调整，务必在项目里封装一层自己的 LlmGateway 接口，Controller 和 Service 只依赖它，升级时改一处。第二，模型调用是慢且贵的远程 IO：连接和读取超时、重试条件（只重试超时和 429，不要对 400 乱重试）、按租户限流、token 计量和降级预案都要有；调用失败时返回缓存答案或规则回复，比直接抛异常体验好。第三，结构化输出要当作弱约束处理，schema 复杂时模型容易少字段或类型错误，解析失败要降级到文本或触发一次修复重试。第四，长上下文不是免费的，多轮对话要裁剪或摘要，RAG 召回不是越多越好。第五，注意线程模型：Spring MVC 里同步调用没问题，WebFlux 的响应式链路要确认 SDK 支持流式与背压，别在事件循环里阻塞。最后是日志与隐私，默认配置下不要把完整提示词和用户数据打到日志里。

当时 Java 侧还有 LangChain4j 可选，它提供注解式 AI Service，和 Spring 的整合较轻。我的判断是：做内部工具和低风险问答，Spring AI 0.8 已经够用，优势是 Boot 自动配置省事；要上核心业务，先把网关封装、评测集和降级做好，等 API 稳定后再扩大范围。
