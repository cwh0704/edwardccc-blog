---
title: "软件供应链安全：SBOM、签名与镜像扫描"
date: 2025-09-14 16:55:00
description: "从 SBOM 生成、Sigstore 与 Cosign 签名到镜像扫描和准入校验，给出一条可落地的 CI 安全流水线，并讨论签名身份、扫描误报与溯源完整性等边界问题。"
categories:
  - 云原生
tags:
  - 供应链安全
  - SBOM
cover: /img/covers/software-supply-chain-sbom-signing.svg
---

有天凌晨接到安全通报，某个广泛使用的 Java 基础组件爆出高危漏洞，要求尽快确认影响范围。团队第一反应是翻各仓库的依赖文件，结果排查到一半才发现，有一批服务是通过基础镜像和构建脚本间接带进去的组件，仓库的 `pom.xml` 里根本看不出来。花了几个小时才凑出一份可能不完整的清单，那次之后我决定把 SBOM、镜像扫描和签名校验补进构建流水线。

<!-- more -->

## SBOM：先回答镜像里到底有什么

SBOM（软件物料清单）是用机器可读格式记录制品包含哪些组件、版本、来源、许可证和哈希值的清单，常见格式有 SPDX 和 CycloneDX。它的价值不在“交差”，而在于当新的 CVE 公布时，你可以拿清单去比对，几分钟内圈出受影响的服务；平时也能发现没人维护的依赖和许可证风险。

生成方式分源码级和镜像级。源码级从锁文件整理依赖树，适合追溯构建输入；镜像级扫描文件系统里实际安装的包，适合回答“这个镜像运行时带了什么”。两者最好都做，至少把镜像级 SBOM 与镜像摘要一起归档。

```bash
# 为构建好的镜像生成 CycloneDX 格式的 SBOM（按摘要引用，避免 tag 变化）
syft registry.example.com/team/order-api@sha256:1111... \
  -o cyclonedx-json=sbom.cdx.json

# 扫描镜像漏洞；只对存在修复版本的 HIGH/CRITICAL 失败退出
trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 \
  registry.example.com/team/order-api@sha256:1111...
```

这里有几个实际会遇到的问题：镜像级扫描依赖语言生态的元数据，静态链接进二进制里的 C 库、被 `strip` 掉版本信息的可执行文件可能识别不到；多阶段构建时不要把构建工具链残留在运行镜像里，否则扫描结果会混入一堆根本不会运行的包；不同扫描器给出的组件数量和命名格式也不完全一致，选型时要统一口径并把 SBOM 当作随构建产物一起发布的文件，而不是临时导出一次。

## 签名与透明日志：证明制品来自可信流水线

镜像扫描管的是“有没有已知漏洞”，签名回答的是另一个问题：我在集群里拉起的这个镜像，是不是我们流水线构建、并且没有被中途替换过。传统做法是维护一对公私钥，但密钥保管、轮换和泄露处理都很麻烦。Sigstore 体系的 keyless 模式用 OIDC 身份代替长期密钥：CI 任务拿着平台的短期身份令牌去换取 Fulcio 签发的短期证书，用临时私钥对镜像摘要签名，再把签名事件写进 Rekor 透明日志，事后可以验证。

关键是**签摘要而不是签 tag**，因为 tag 是可变的；部署时引用 `@sha256:...` 的摘要。归因信息则靠 attestation 保存，比如把 SBOM 和构建来源声明作为签名附件写进镜像仓库；SLSA 规范用不同等级描述构建溯源的可信程度，普通托管 CI 加上签名来源声明大致能做到中等级别的可追溯，更高的等级要求构建环境隔离和可复现构建，落地成本很高，不必一上来就追求。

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
      - uses: aquasecurity/trivy-action@0.28.0
        with:
          image-ref: registry.example.com/team/order-api@${{ steps.build.outputs.digest }}
          severity: HIGH,CRITICAL
          exit-code: '1'
          ignore-unfixed: true
      - uses: sigstore/cosign-installer@v3
      - run: cosign sign --yes registry.example.com/team/order-api@${{ steps.build.outputs.digest }}
      - name: Attest SBOM
        run: |
          syft registry.example.com/team/order-api@${{ steps.build.outputs.digest }} \
            -o cyclonedx-json > sbom.cdx.json
          cosign attest --yes --type cyclonedx \
            --predicate sbom.cdx.json \
            registry.example.com/team/order-api@${{ steps.build.outputs.digest }}
```

## 校验必须在部署侧发生

只在构建时签名，没有部署时校验，等于给门上了锁却不装门禁。通常的做法是在准入控制器里校验镜像签名和签名者身份：只允许指定的 CI 身份、指定的 OIDC 签发方签出的镜像进入集群。手动验证命令长这样：

```bash
cosign verify \
  --certificate-identity-regexp '^https://github\.com/example-org/order-api/\.github/workflows/.+@refs/tags/v.+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  registry.example.com/team/order-api@sha256:1111...
```

Kyverno 或策略控制器可以把同样的校验写进集群策略，对未签名、签名身份不符或用了可覆盖 tag 的 Pod 直接拒绝。注意身份正则不能写成任意 GitHub 仓库都放行，否则任何人的流水线都能签出一个通过校验的镜像；同样，签发方的 URL 也必须精确匹配。

## 现实边界与推进顺序

第一，SBOM 和扫描结果不等于安全结论。扫描器会报出大量“有漏洞但实际不可达”或没有修复版本的告警，如果每次构建都一刀切失败，团队很快就会绕开流水线。我的做法是只对可修复的严重漏洞阻断，其余进入带负责人和过期时间的例外清单，基础镜像尽量选精简发行版从源头减少面。第二，签名证明的是来源和完整性，不代表镜像本身没被投毒，流水线自身的安全（Action 固定到提交哈希、最小权限、受保护分支；上面的示例为了可读性按 release 版本引用）同样重要。第三，幽灵依赖和构建环境也是供应链的一部分，依赖混淆、构建时的密钥泄露都要纳入检查。

推进顺序上，我倾向于先固定摘要部署和不可变 tag，再做基础镜像精简与构建扫描，接着给每次构建保存 SBOM 并定期用最新漏洞库重扫，然后上 keyless 签名与准入校验，最后再补构建溯源和 SLSA 相关实践。每一步都能独立产生收益，不需要等大而全的平台。
