---
title: "本地大模型部署：Ollama 与 llama.cpp"
date: 2024-05-10 12:21:00
description: "解释量化格式与显存占用估算，用 Ollama 和 llama.cpp 部署本地模型并接入兼容接口，总结上下文截断、显存紧张和端口暴露等实践坑点。"
categories:
  - AI 工程
tags:
  - 本地模型
  - Ollama
cover: /img/covers/local-llm-ollama-llamacpp.svg
---

最近在做一个文档不能出内网的问答原型，第一反应是调云端模型 API，但合规这条路走不通，只好把一台带消费级显卡的机器利用起来。原以为装个 Ollama 拉模型就能跑，真正接入后才发现上下文被悄悄截断、并发一开显存就爆、接口还默认暴露在局域网里。这篇把 GGUF、显存估算和 Ollama 与 llama.cpp 的取舍整理一遍，都是本地环境里踩出来的经验。

<!-- more -->

## GGUF 与量化：先算显存账

llama.cpp 现在使用的模型格式是 GGUF，一个文件里打包了权重、分词器、对话模板和元数据。原始模型通常是 16 位浮点，7B 参数就要占十几 GB，消费级显卡放不下，所以要用量化把权重压到 8 位、5 位或 4 位。常见类型里，Q8_0 接近原始效果但体积仍然大；Q5_K_M 更省一点；Q4_K_M 是多数人默认的选择，在体积和质量之间比较平衡；Q3 及以下省显存明显，但中文和代码任务的效果下降会更早出现。

以 7B 模型为例，各量化版本的体积大致如下，单位是本地模型文件的近似大小，实际会因模型结构和导出方式略有差异：

| 量化类型 | 7B 文件大小（约） | 说明 |
| --- | --- | --- |
| Q8_0 | 7.2 GB | 接近 F16 效果，读取带宽压力最大 |
| Q5_K_M | 4.8 GB | 质量优先的折中 |
| Q4_K_M | 4.1 GB | 常用的默认档位 |
| Q3_K_M | 3.3 GB | 显存紧张时用，中文和代码容易掉点 |

模型文件只是显存的一部分，另一大块是 KV Cache。每生成一个 token，每层都要缓存注意力的 Key 和 Value，大小约为 `2 × 层数 × KV 头数 × head_dim × 上下文长度 × 每个元素的字节数`。以 Llama-2-7B 为例，32 层、32 个注意力头、head_dim 128、FP16 KV，每个 token 的 KV 约 512 KiB，4096 上下文就是 2 GiB。换到采用 GQA 的 Llama-3-8B，KV 头只有 8 个，每个 token 约 128 KiB，8192 上下文才 1 GiB。这就是为什么同样 8B 大小的模型，长上下文下的显存表现可以差很多。

实际估算还要加上计算缓冲区、CUDA 上下文和运行时开销，我一般按“文件大小 + KV Cache + 1 到 2 GB 余量”来规划。放不下时有两个选择：缩短上下文，或者用 `-ngl` 把一部分层卸载到 GPU，剩余层留在 CPU。后者能跑起来，但 CPU 层会明显拖慢速度，只能当降级方案。

## Ollama：开箱即用，但默认值要改

Ollama 把 llama.cpp 和模型管理包了一层，提供拉取模型、Modelfile、后台服务和 HTTP 接口，适合快速验证和单机开发。它最容易坑人的地方是上下文长度：默认的 `num_ctx` 只有 2048，喂一段较长的 RAG 上下文时超出部分会被截断，而且不一定报错，模型看起来只是“忘了前面说的话”。解决办法是在 Modelfile 里显式设置，并在日志里确认最终生效的上下文。

```dockerfile
FROM llama3:8b
PARAMETER num_ctx 8192
PARAMETER temperature 0.2
PARAMETER num_predict 1024
SYSTEM """你是一个内网知识库助手。只根据给定资料回答，资料不足时明确说不知道。"""
```

写完保存为 `Modelfile`，用 `ollama create` 生成自己的模型别名，然后就可以通过原生接口或 OpenAI 兼容接口调用。兼容接口的路径是 `/v1/chat/completions`，把 SDK 的 base_url 指过去、api_key 随便填一个非空字符串即可，适合快速接进现有代码。

```bash
ollama create kb-assistant -f Modelfile
ollama run kb-assistant "用一句话解释 LSM Tree"

curl -s http://127.0.0.1:11434/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ollama" \
  -d '{
    "model": "kb-assistant",
    "messages": [{"role": "user", "content": "用一句话解释 LSM Tree"}],
    "temperature": 0.2,
    "stream": false
  }' | jq '.choices[0].message.content, .usage'
```

另外几个默认行为也要留意。Ollama 默认只监听 `127.0.0.1:11434`，如果为了给局域网其他机器用而设置 `OLLAMA_HOST=0.0.0.0`，接口是没有鉴权的，任何人都能拉模型、消耗你的显卡，正确做法是保持本地监听再套一层带鉴权的反向代理。模型空闲一段时间后会被卸载，下次请求要重新加载，导致首 token 很慢，可以在请求里设置 `keep_alive`，或调整环境变量 `OLLAMA_KEEP_ALIVE` 的默认值（以所用版本为准）；开启 `OLLAMA_NUM_PARALLEL` 时，每个并发槽都要分到上下文空间，显存会成倍上涨，不是线程开得越多吞吐越高。当时的 OpenAI 兼容层对基础对话和流式支持较好，但复杂工具调用的兼容性一般，不建议把它当生产 Agent 网关。

## llama.cpp：需要掌控参数时直接用它

如果要自己指定量化、控制 GPU 卸载层数、看详细的 token 速度，直接使用 llama.cpp 的 `llama-server` 更合适。先用 CMake 构建，有 NVIDIA 显卡时打开 CUDA 后端，然后启动服务：

```bash
cmake -B build -DGGML_CUDA=ON
cmake --build build -j

# 二进制路径与部分参数名会随版本变化，用 --help 确认
./build/bin/llama-server \
  -m models/qwen1.5-7b-chat-q4_k_m.gguf \
  -c 8192 -ngl 99 -t 8 --flash-attn \
  --host 127.0.0.1 --port 8080
```

`-c` 是上下文长度，`-ngl` 是卸载到 GPU 的层数，99 表示全部尝试放到显存，`-t` 是 CPU 线程数，一般设成物理核数。`llama-server` 同样提供 OpenAI 风格的接口，用 `curl` 或 SDK 都能接。需要自己量化时，用 `llama-quantize` 把 F16 的 GGUF 转成 Q4_K_M、Q5_K_M 等格式；测速度可以用仓库里的 `llama-bench`，比肉眼看生成过程靠谱。本地示例里，7B Q4_K_M 在短上下文、单请求下，消费级显卡可以达到每秒几十个 token；纯 CPU 通常只有个位数到十几，上下文一长还会继续下降。多用户并发时，本地 llama.cpp 的吞吐和排队表现远不如专门的推理服务，这一点在做容量规划时要提前想清楚。

## 接入建议与边界

本地部署最大的意义是数据不出内网、调用不受外部限流，但它不是免费午餐。模型权重占几 GB 显存和磁盘，留着多个模型别名时磁盘占用会成倍增加；升级 Ollama 或 llama.cpp 后模型模板、量化兼容性和接口参数都可能变化，升级前要在测试环境回归；请求日志如果记录完整 prompt，同样可能把敏感文档落盘，需要脱敏和保留期限。模型许可证也要看，不同开源模型的商用条款不一样。

我的选择比较直接：个人开发与快速原型用 Ollama，把 `num_ctx`、`keep_alive` 和监听地址设好；需要精细控制量化、线程、层卸载，或者做离线批处理时用 llama.cpp；如果目标是给多个业务方提供稳定吞吐，就别在这两者上硬撑，应该上 vLLM 这类面向并发推理的服务。把边界想明白，本地模型才能省事而不是变成新的运维负担。
