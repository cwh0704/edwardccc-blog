---
title: "软件供应链安全：SBOM、签名与镜像扫描"
date: 2025-09-14 16:55:00
description: "从 SBOM 生成、Sigstore 与 Cosign 签名到镜像扫描和准入校验，串起一条 CI 安全流水线，并讨论签名身份、扫描误报与溯源完整性等边界问题。"
categories:
  - 云原生
tags:
  - 供应链安全
  - SBOM
cover: /img/covers/software-supply-chain-sbom-signing.svg
---

基础组件爆出高危漏洞时，比打补丁更先卡住的，是没法确认哪些镜像受影响。仓库里的 `pom.xml` 看起来干净，真正进到运行镜像里的组件却可能来自基础镜像、构建插件或下载的二进制；靠翻依赖文件拼清单，既慢又容易漏。SBOM、镜像扫描与签名要回答的是三个问题：镜像里有什么、来自哪次构建、部署时能不能验证它没被换过。

<!-- more -->

## SBOM：先回答镜像里到底有什么

SBOM（软件物料清单）用机器可读格式记录制品包含哪些组件、版本、来源、许可证和哈希值，常见格式有 SPDX 和 CycloneDX，组件定位信息一般写成 PURL 或 CPE。新的 CVE 公布时，拿清单去比对，几分钟就能圈出受影响的服务；平时也能发现无人维护的依赖和许可证风险。

生成方式分源码级和镜像级。源码级从锁文件整理依赖树，适合追溯构建输入；镜像级扫描文件系统里实际安装的包，适合回答运行时带了什么。两者最好都保留，至少把镜像级 SBOM 与镜像摘要一起归档，并支持按摘要反查。

```bash
# 为构建好的镜像生成 CycloneDX 格式的 SBOM（按摘要引用，避免 tag 变化）
syft registry.example.com/team/order-api@sha256:1111... \
  -o cyclonedx-json=sbom.cdx.json

# 扫描镜像漏洞；只对存在修复版本的 HIGH/CRITICAL 失败退出
trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 \
  registry.example.com/team/order-api@sha256:1111...

# 也可以直接拿 SBOM 重扫，不必重新拉取镜像
grype sbom:sbom.cdx.json --fail-on high
```

实际会遇到几个问题。镜像级扫描依赖语言生态的包元数据，静态链接进二进制的 C 库、被 strip 掉版本信息的可执行文件可能识别不到；多阶段构建时不要把编译器、包管理器和测试依赖留在运行镜像里，否则扫描结果会混入根本不会运行的组件；不同扫描器给出的组件数量和命名也不完全一致，选型时最好用 PURL 统一组件身份，并在发布时把 SBOM 作为制品附件随摘要一起保存，避免只临时导出一份放在构建日志里。SBOM 记录的是扫描器在那一刻能看到的组成，不保证完整，这也是两次扫描结果对不上的常见原因。

## 签名与透明日志：证明制品来自可信流水线

镜像扫描管的是“有没有已知漏洞”，签名回答另一个问题：集群拉起的这个镜像，是否由可信流水线构建、是否在中途被替换过。传统做法是维护一对公私钥，密钥保管、轮换和泄露处理都很麻烦。Sigstore 的 keyless 模式用 OIDC 身份替代长期密钥：CI 任务拿平台的短期身份令牌向 Fulcio 换取短期证书，证书里绑定工作流身份，再用临时私钥对镜像摘要签名，签名事件写入 Rekor 透明日志，事后可以验证。

关键是签摘要，签 tag 没有意义，因为 tag 可变；部署侧也应引用 `@sha256:...` 的摘要。归因信息放在 attestation 里，例如把 SBOM 和构建来源声明作为签名附件写进镜像仓库，验证方可以用 `cosign verify-attestation` 检查。SLSA v1.0 把构建等级分为 L1 到 L3：L1 要求生成溯源；L2 要求构建在托管平台完成，溯源由平台控制面生成并签名，租户不能随意填报关键溯源字段；L3 进一步要求溯源不可伪造，每次构建都在隔离的临时环境中运行，签名密钥对构建步骤不可见。普通托管 CI 加签名来源声明通常能到 L2，L3 需要构建平台做更强的隔离，成本不低，不必一上来就追求。

```yaml
name: build-sign-push
on:
  push:
    tags: ['v*']

permissions:
  contents: read
  packages: write
  id-token: write      # keyless 签名需要 OIDC token

jobs:
  image:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/login-action@v3
        with:
          registry: registry.example.com
          username: ${{ secrets.REGISTRY_USER }}
          password: ${{ secrets.REGISTRY_PASSWORD }}
      - id: build
        uses: docker/build-push-action@v6
        with:
          push: true
          tags: registry.example.com/team/order-api:${{ github.ref_name }}
          provenance: true   # 让 buildx 生成 SLSA 构建来源证明
      - uses: aquasecurity/trivy-action@0.28.0
        with:
          image-ref: registry.example.com/team/order-api@${{ steps.build.outputs.digest }}
          severity: HIGH,CRITICAL
          exit-code: '1'
          ignore-unfixed: true
      - uses: sigstore/cosign-installer@v3
      - run: cosign sign --yes registry.example.com/team/order-api@${{ steps.build.outputs.digest }}
      - uses: anchore/sbom-action/download-syft@v0
      - name: Attest SBOM
        run: |
          syft registry.example.com/team/order-api@${{ steps.build.outputs.digest }} \
            -o cyclonedx-json > sbom.cdx.json
          cosign attest --yes --type cyclonedx \
            --predicate sbom.cdx.json \
            registry.example.com/team/order-api@${{ steps.build.outputs.digest }}
```

## 校验必须在部署侧发生

只在构建时签名，没有部署时校验，等于锁了门却没装门禁。常见做法是在准入控制器里校验镜像签名和签名者身份：只允许指定工作流、指定 OIDC 签发方签出的镜像进入集群。手动验证命令长这样：

```bash
cosign verify \
  --certificate-identity-regexp '^https://github\.com/example-org/order-api/\.github/workflows/.+@refs/tags/v.+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  registry.example.com/team/order-api@sha256:1111...
```

Kyverno 的 `verifyImages` 规则里同样可以配置 keyless 的 `issuer` 与 `subjectRegExp`，对未签名、签名身份不符或只用可变 tag 的 Pod 执行拒绝。有两个细节容易写错：身份正则不能宽松到匹配任意 GitHub 仓库，否则别人的流水线也能签出一个通过校验的镜像；签发方 URL 也要精确匹配，不能只匹配域名后缀。GitHub Actions 如果使用可复用工作流，证书里的 subject 指向触发工作流，必要时还要结合证书扩展检查实际执行签名的仓库和工作流，避免被其他仓库复用同一套工作流绕过。

## 推进顺序与例外管理

SBOM 和扫描结果并不等于安全结论。扫描器会报大量“有漏洞但实际不可达”或暂无修复版本的告警，每次构建都一刀切失败，团队很快就会想办法绕开流水线。更稳妥的做法是只对存在修复版本的严重漏洞阻断构建，其余进入带负责人和过期时间的例外清单，必要时用 VEX 声明哪些漏洞在当前使用方式下不受影响，同时尽量选精简的基础镜像减少暴露面。

签名证明的是来源和完整性，不代表镜像本身没被投毒，流水线自身的安全同样重要：第三方 Action 固定到完整提交哈希、令牌最小权限、受保护分支与环境审批、构建日志里不打印敏感信息。依赖混淆、typosquatting、构建时从不可信源下载脚本，也都属于供应链的一部分。

推进顺序可以按收益排：先把部署固定到镜像摘要并禁止可变 tag，再做基础镜像精简和构建扫描；接着每次构建保存 SBOM，并定期用最新漏洞库重扫历史制品；然后上 keyless 签名与准入校验；最后补构建溯源与 SLSA 相关实践。每一步都能独立带来收益，不必等平台一次成型。

## 参考文档

- [SPDX Specification v2.3.1](https://spdx.github.io/spdx-spec/v2.3.1/)
- [CycloneDX Specification Overview](https://cyclonedx.org/specification/overview/)
- [Sigstore — Verifying Signatures](https://docs.sigstore.dev/cosign/verifying/verify/)
- [SLSA Security Levels](https://slsa.dev/spec/v1.0/levels)
- [Achieving SLSA 3 Compliance with GitHub Actions and Sigstore](https://github.blog/security/supply-chain-security/slsa-3-compliance-with-github-actions/)
