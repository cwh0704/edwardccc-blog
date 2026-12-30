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

发现漏洞后，需要确认受影响的是哪个实际制品；准备部署时，还要确认制品来自允许的构建流程。依赖清单、镜像扫描和签名分别提供不同证据，任何一项都不能代替其他检查。用固定版本的工具串起流水线，再用离线模型验证摘要与身份策略，避免把工具成功退出误写成供应链已经可信。

<!-- more -->

## SBOM 记录的范围与遗漏

### 源码依赖与运行镜像分别盘点

SBOM 保存组件名称、版本、许可证与定位信息，常见格式有 SPDX 和 CycloneDX。源码清单帮助追踪锁文件与构建输入，镜像清单描述最终文件系统中的组件。多阶段构建丢弃的编译器不应算进运行制品，基础镜像带入的组件也不能从业务依赖文件中推断出来。

扫描器需要可识别的包元数据，静态链接、手工复制和缺少版本信息的二进制可能漏报。组件数量变多不一定代表风险变大，也可能是扫描器识别能力变化。比较清单时同时保存工具版本、扫描源与组件定位信息，避免只对名称字符串做脆弱的关联。

发布时按镜像摘要保存 SBOM，保留扫描时间与漏洞库版本，支持历史制品重新检查。漏洞库更新后，同一个摘要也可能得到不同结论，原来的通过结果不能无限期复用。清单本身还需要签名或可信存储，单独上传一份 JSON 无法证明它对应当前部署镜像。

| 证据 | 回答的问题 | 不能证明的事情 |
| --- | --- | --- |
| SBOM | 识别出了哪些组件 | 所有组件完整可见 |
| 漏洞扫描 | 当前漏洞库匹配到什么 | 未知漏洞不存在 |
| 镜像签名 | 谁签署了哪个摘要 | 制品没有恶意逻辑 |
| 构建溯源 | 构建输入与执行过程 | 声明内容天然可信 |

## 固定版本的构建与签名流水线

### 摘要由实际推送结果取得

实验流水线要求公开测试仓库中已有可构建的 Dockerfile，GitHub Actions 使用 Ubuntu 22.04，允许向对应 GHCR 包写入。第三方 Action 固定完整提交，Syft 1.18.1、Trivy 0.58.1 与 Cosign 2.4.3 都明确安装或运行。文件名为 `supply-chain.yml`，只在版本标签触发。

```yaml
name: supply-chain
on:
  push:
    tags: ['v*']
permissions:
  contents: read
  packages: write
  id-token: write
jobs:
  release:
    runs-on: ubuntu-22.04
    env:
      GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
      - name: Build and push
        shell: bash
        run: |
          set -euo pipefail
          REPOSITORY="ghcr.io/${GITHUB_REPOSITORY,,}"
          TAG="$REPOSITORY:$GITHUB_SHA"
          printf '%s' "$GH_TOKEN" | docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin
          docker build -t "$TAG" .
          docker push "$TAG"
          IMAGE=$(docker inspect "$TAG" --format '{{index .RepoDigests 0}}')
          case "$IMAGE" in
            "$REPOSITORY"@sha256:*) ;;
            *) printf 'missing pushed digest\n' >&2; exit 1 ;;
          esac
          printf 'IMAGE=%s\n' "$IMAGE" >> "$GITHUB_ENV"
      - id: syft
        uses: anchore/sbom-action/download-syft@55dc4ee22412511ee8c3142cbea40418e6cec693
        with:
          syft-version: v1.18.1
      - name: Generate SBOM
        shell: bash
        run: |
          set -euo pipefail
          "${{ steps.syft.outputs.cmd }}" "registry:$IMAGE" -o cyclonedx-json=sbom.cdx.json
      - name: Scan final image
        shell: bash
        run: |
          set -euo pipefail
          export TRIVY_USERNAME="$GITHUB_ACTOR"
          export TRIVY_PASSWORD="$GH_TOKEN"
          docker run --rm -e TRIVY_USERNAME -e TRIVY_PASSWORD aquasec/trivy:0.58.1 \
            image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 "$IMAGE"
      - uses: sigstore/cosign-installer@3454372f43399081ed03b604cb2d021dabca52bb
        with:
          cosign-release: v2.4.3
      - name: Sign attest and verify
        shell: bash
        run: |
          set -euo pipefail
          IDENTITY="https://github.com/$GITHUB_WORKFLOW_REF"
          ISSUER=https://token.actions.githubusercontent.com
          cosign sign --yes "$IMAGE"
          cosign attest --yes --type cyclonedx --predicate sbom.cdx.json "$IMAGE"
          cosign verify --certificate-identity "$IDENTITY" \
            --certificate-oidc-issuer "$ISSUER" "$IMAGE"
          cosign verify-attestation --type cyclonedx --certificate-identity "$IDENTITY" \
            --certificate-oidc-issuer "$ISSUER" "$IMAGE"
```

推送后从 RepoDigests 取得完整引用，后续扫描、签名与验证都使用同一摘要，不手工填截断哈希。标签仍可用于展示，部署输入应保持摘要不可变。仓库权限只授予必要写入范围，示例发布任务需要 OIDC 签名权限，不向不可信的合并请求代码开放。生产可拆分构建与签名任务，进一步收窄权限与审批范围。

流水线会先推送未签名镜像，扫描失败时仓库可能已经存在该制品。部署侧必须禁止没有完整证据的摘要，不能把可拉取误当成可发布。更严格的流程可以使用暂存仓库，验证通过后再提升制品；发布与仓库清理分别管理，不删除仍被运行环境引用的摘要。

公开透明日志可能暴露签名事件、证书身份与关联元数据。私有制品先确认公开范围，再选择受控签名和日志设施，不把敏感仓库名称与构建参数随意写入公开声明。此流水线未实际运行，在线 OIDC、仓库写入与透明日志验证仍属于待执行检查。

## 部署侧校验身份与声明内容

### 有效签名还需要符合本地策略

keyless 签名使用短期身份与证书，Fulcio 负责证书签发，Rekor 提供透明日志证据。校验需要检查签名、证书身份、签发方与日志相关证据，不能仅看签名对象存在。证书主体应精确限制到允许的仓库、工作流与引用，不使用匹配任意仓库的宽泛表达式。

镜像签名与 SBOM attestation 是不同对象。验证签名通过后，还要验证声明类型、目标摘要和谓词内容，检查所需组件与构建信息是否齐全。正确身份也可能签出错误清单，可信流水线的生成步骤与制品存储责任仍需审核。

构建溯源不能由构建脚本随意自报就被认定为高等级。SLSA v1.0 的 L2 要求托管构建平台生成并签署溯源，L3 还要求更强隔离与保护签名材料。普通任务自己写一份来源 JSON 并签名，不足以自动满足这些平台要求，扫描和签名也不直接赋予等级。

准入校验应明确失败策略：无签名、身份不符、声明缺失或证据不可验证时拒绝发布。网络访问失败与确认为不可信都应阻止未审核制品进入受保护环境，但诊断原因分别记录。可以缓存已验证摘要的证据，缓存范围、有效期与撤销机制需要可审计。

部署固定摘要后，还需管住旁路，例如人工修改镜像、其他发布入口与不受规则覆盖的命名空间。准入组件的安装、CRD、Webhook、权限与可用性必须单独验收。示例范围限于 CI 内验证，集群入口强制校验需在准入控制器安装并验收后单独验证。

## 离线模型验证摘要绑定与拒绝路径

### 模型没有证书或数字签名

实验仅需 Python 3.9 标准库，离线运行且不安装扫描器。两条组件与身份字符串均为人工预置输入，用于检查清单和目标摘要的绑定及策略拒绝逻辑。真实镜像扫描、Cosign 签名、证书链、透明日志和 Kubernetes 准入均在模型范围之外。

```python
import hashlib
import json

artifact = b'{"schemaVersion":2,"config":{"digest":"local-demo"}}'
digest = hashlib.sha256(artifact).hexdigest()
inventory = {
    "bomFormat": "CycloneDX",
    "specVersion": "1.5",
    "version": 1,
    "components": [
        {"type": "library", "name": "demo-a", "version": "1.0.0"},
        {"type": "library", "name": "demo-b", "version": "2.0.0"},
    ],
}
statement = {
    "subject": [{"name": "local-image", "digest": {"sha256": digest}}],
    "predicateType": "cyclonedx-model",
    "predicate": inventory,
}
trusted = {"issuer": "local-test-issuer", "subject": "approved-workflow"}

def accept(payload, identity):
    return (
        hashlib.sha256(payload).hexdigest() == statement["subject"][0]["digest"]["sha256"]
        and identity == trusted
        and statement["predicateType"] == "cyclonedx-model"
        and len(statement["predicate"]["components"]) == 2
    )

results = {
    "digest_match": accept(artifact, trusted),
    "tampered_rejected": not accept(artifact + b"changed", trusted),
    "wrong_identity_rejected": not accept(artifact, {"issuer": "local-test-issuer", "subject": "other"}),
}
assert all(results.values())
print(json.dumps(results, sort_keys=True))
```

本地离线模型实测输出仅包含预置输入的策略判断。生产校验需要通过密码学验证将身份与签名关联，不能接受客户端提供的同名身份字段；实验中的 JSON 仅表示策略输入与结果。

```json
{"digest_match": true, "tampered_rejected": true, "wrong_identity_rejected": true}
```

线上验收还需要对正确制品、无签名制品、错误工作流、缺失声明和不可用日志服务分别测试，输出区分策略拒绝与基础设施错误。验证失败应停止部署，不临时关闭签名校验来恢复业务；回退到已验证的旧摘要，通常比放松全局准入规则影响更小。

## 漏洞例外与回滚的持续责任

### 安全结论需要有效期

只阻断有修复版本的严重漏洞是一种可用性取舍，未修复漏洞仍需跟踪，不能因扫描命令没有失败就忽略。例外记录包含组件、漏洞、影响判断、负责人和到期条件，不能长期按宽泛名称忽略。VEX 可以描述当前使用方式不受影响，但需要可核验的依据。

基础镜像减少组件有助于降低扫描噪声，不能通过删除包数据库隐藏风险。历史摘要定期重扫，漏洞出现后关联 SBOM 定位使用环境，再决定升级或限制暴露面。清单、扫描结果与部署记录保存相同摘要，避免补丁已经构建却仍运行旧标签缓存。

回滚制品需要兼容已有数据与配置，旧签名有效不代表旧版本仍满足当前漏洞政策。应急回退使用经过重新评估的摘要，必要的策略例外限定环境和时长，并留下审批记录。全局信任规则不随一次故障宽松修改，避免恢复后遗留永久旁路。

构建平台也要控制依赖来源、第三方动作与令牌暴露。固定提交减少版本漂移，不证明代码本身安全；隔离执行、受保护标签与环境审批仍需配合。签名、扫描与溯源形成可检查的证据集合，最终判断由明确的发布策略承担。

## 参考文档

- [SPDX Specification v2.3 — Package Information](https://spdx.github.io/spdx-spec/v2.3/package-information/)
- [CycloneDX v1.5 — JSON Reference](https://cyclonedx.org/docs/1.5/json/)
- [Sigstore — Verifying Signatures](https://docs.sigstore.dev/cosign/verifying/verify/)
- [SLSA Security Levels](https://slsa.dev/spec/v1.0/levels)
- [Achieving SLSA 3 Compliance with GitHub Actions and Sigstore](https://github.blog/security/supply-chain-security/slsa-3-compliance-with-github-actions/)
