---
title: "大模型辅助编程：Copilot 与 ChatGPT 的使用边界"
date: 2023-12-21 20:08:00
description: "结合 2023 年 Copilot 与 ChatGPT 的真实使用场景，总结代码补全、测试生成和排查问题的有效方法，明确安全、审查与架构决策上不可外包的边界。"
categories:
  - AI 工程
tags:
  - AI 编程
  - Copilot
cover: /img/covers/ai-coding-assistants-boundaries.svg
---

2023 年把 Copilot 和 ChatGPT 这类工具放进日常开发，比较常见的体验是：一开始觉得它什么都能写，用久了发现最稳定的产出其实是样板代码、测试草稿和陌生 API 的解释，而在业务规则、并发边界和架构取舍上经常一本正经地给出不能用的方案。比较合理的定位是把它当成知识面广、生成速度快、但完全不了解项目上下文的协作者，所有产出都要经过验证。

<!-- more -->

## 哪些环节收益最大

局部代码补全的收益最稳定。IDE 里的 Copilot 根据当前文件和已打开文件的上下文给建议，适合写 getter、DTO 映射、Builder、参数校验和重复的 if 分支；引导它的技巧是先把函数名、签名、关键注释和一段调用示例写好，把意图缩到最小，再逐段接受。补全看不到整个仓库，对开放式问题（比如“帮我设计一个订单系统”）的输出往往泛泛而谈，价值远不如自己先画出接口和边界。

测试生成是第二个高收益场景。给一段已有实现，让它列边界用例、异常路径和参数化测试，人工再补业务断言，能省下不少时间。下面是一个折扣计算服务的测试片段，初稿由工具生成，参数和期望值经过人工核对：

```java
@ParameterizedTest(name = "[{index}] amount={0}, member={1} -> {2}")
@CsvSource({
    "0,      false, 0",
    "100,    false, 100",
    "100,    true,  95",
    "999.99, true,  949.9905",
    "1000,   true,  850"
})
void shouldCalculatePayableAmount(BigDecimal amount, boolean member, BigDecimal expected) {
    BigDecimal actual = calculator.payable(amount, member);
    assertEquals(0, expected.compareTo(actual));
}

@Test
void shouldRejectNegativeAmount() {
    assertThrows(IllegalArgumentException.class,
            () -> calculator.payable(new BigDecimal("-1"), false));
}
```

这里假设会员打 95 折、满 1000 再按 85 折，非会员不打折。这类测试很容易犯一个错：工具会照着实现写断言，实现有 bug 测试也跟着错。所以凡是涉及金额、权限、状态流转的用例，期望值必须回到需求核对，不能因为“测试通过”就放心。让工具专门生成“实现可能漏掉的边界输入”通常比让它生成期望值更有用。

重构、迁移和正则/SQL 草稿也适合交给工具。比如把 Java 8 的匿名类改成 lambda、替换废弃 API、给老代码补日志、把一个框架的配置翻成另一个版本，它对这些模式化改写很擅长。风险在于版本差异：模型可能把 Java 17 的 API 写进 Java 8 项目，或者给出已经改签名的框架方法，改完必须编译并跑现有测试，最好把机械性改动和逻辑改动分开提交。

排查问题时，把异常栈、相关版本、配置和最小复现代码贴进去，让它列出可能原因和验证步骤，比直接要一个修复补丁更有用。补丁经常只处理表面症状，比如用 `try-catch` 吞掉异常、加锁掩盖竞态；把它当排查助手，逐个验证假设，效率更高。学习新库时也一样，可以先要一个最小示例和概念地图，但参数、默认值和版本差异要回到项目锁定版本的文档和源码确认。模型训练数据有时间截止，2023 年新发布的版本很可能不在它的知识里，它会按旧版本自信作答。

## 不可外包的部分

最不能交给工具的是业务规则和系统权衡。一个需求背后往往有历史原因：为什么这里要做幂等、为什么这个状态不能回退、为什么并发量低但延迟要求高。模型看不到这些上下文，它给出的“最佳实践”可能是为另一套约束服务的。事务边界、缓存一致性、分库分表键选择、消息重试语义、并发模型的设计，需要根据数据特征和故障模型判断，不能靠一段生成文本拍板。

安全边界要划得更清楚。第一，不要把密钥、内网地址、客户数据、未公开源码贴到公共模型服务，先确认公司的代码与数据政策，能用私有化或企业版就优先用企业版；贴日志前做脱敏，假设输入可能被服务方保留。第二，生成的代码要按不可信代码审查，硬编码凭据、关闭证书校验、不安全的反序列化、SQL 拼接、命令注入、路径穿越和弱加密算法都是常见模式：

```java
// 不要合并：直接拼接用户输入
String sql = "SELECT id, email FROM users WHERE email = '" + email + "'";

// 使用参数绑定，由驱动处理转义
PreparedStatement ps = conn.prepareStatement(
        "SELECT id, email FROM users WHERE email = ?");
ps.setString(1, email);
ResultSet rs = ps.executeQuery();
```

第三，小心依赖幻觉：模型可能推荐一个不存在或名字近似的包和版本，恶意包也会利用这种习惯抢注相似名称。合并前要到包仓库核对 artifact 是否存在、维护者、源码仓库和下载情况，版本尽量锁定并配合依赖扫描。第四，注意许可证：逐字复现训练语料中的代码存在版权风险，大段生成逻辑优先自己重写或要求给出思路。第五，测试数据同样不能是真实用户数据。还有一点容易被忽略：把 issue、第三方 README 或日志整段贴进对话时，里面可能夹带针对模型的指令，诱导它忽略约束或输出不安全代码，贴之前裁掉无关内容，别把生成结果直接当命令执行。

## 审查流程与团队实践

把 AI 产出当普通 PR 审查，是最简单也最有效的制度。具体做法是：任何生成的代码都要能通过编译、单测、静态扫描和现有门禁；作者必须能解释每一行为什么这样写，解释不了就不合并；审查者不要因为代码“看起来整齐”就放松警惕，反而要重点看边界条件、错误处理和资源释放。团队还要防止审查疲劳，可以约定在提交说明里标注哪些部分是工具生成的，方便审查者分配精力，但不降低标准；一次提交尽量小，机械改动和逻辑改动分开。

对初级工程师尤其要强调：先自己写接口和关键逻辑，再用 AI 补实现或写测试；直接让工具生成整个模块会跳过最重要的建模练习，长期看会削弱排查和设计能力。团队层面可以积累一份内部提示词与避坑清单，比如项目常用分层、错误码规范、测试框架版本和已知的不安全写法，写进仓库里的开发说明文档，比每个人临时摸索高效。

比较稳妥的边界是：让模型加速编写和验证，把需求澄清、接口设计、安全审查和最终责任留在人这边。模型能力继续提升后，具体分工还会移动，但可验证性和责任归属不会因为工具变化而外包。

## 参考文档

- [GitHub Docs — Responsible use of GitHub Copilot features](https://docs.github.com/en/copilot/responsible-use)
- [The GitHub Blog — Responsible AI pair programming with GitHub Copilot](https://blog.github.com/ai-and-ml/github-copilot/responsible-ai-pair-programming-with-github-copilot/)
- [OWASP Top 10 for Large Language Model Applications 2023 (PDF)](https://owasp.github.io/www-project-top-10-for-large-language-model-applications/assets/PDF/OWASP-Top-10-for-LLMs-2023-v1_1.pdf)
- [Simon Willison — Prompt injection: What's the worst that can happen?](https://simonwillison.net/2023/Apr/14/worst-that-can-happen/)
- [Asleep at the Keyboard? Assessing the Security of GitHub Copilot's Code Contributions (arXiv)](https://arxiv.org/abs/2108.09293)
