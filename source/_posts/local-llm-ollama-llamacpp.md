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

把本地模型接进不能出内网的问答场景时，装个 Ollama 拉模型跑起来只是第一步，真正接入后常见的坑是：上下文被悄悄截断、并发一开显存就爆、服务默认暴露在局域网里却没有鉴权。把 GGUF 量化、显存估算和 Ollama 与 llama.cpp 的取舍理清楚，可以少走不少弯路。

<!-- more -->

## GGUF 与量化：先算显存账

llama.cpp 现在使用的模型格式是 GGUF，一个文件里打包了权重、分词器、对话模板和元数据。原始模型通常是 16 位浮点，7B 参数光权重就要占约 14 GB，消费级显卡放不下，所以要用量化把权重压到 8 位、5 位或 4 位。常见的 K 系列量化会对不同张量分配不同精度：对效果影响大的层用更高位数，其余用更低位数，Q4_K_M 平均大约 4.5 比特每权重，是多数人默认的选择；Q8_0 接近原始效果但读取带宽压力最大；Q3 及以下省显存明显，但中文和代码任务的效果下降会更早出现。有些发布者会用 importance matrix 校准低比特量化，同一种量化标签下质量也可能不同，选模型时要看实际来源和评测。

以 7B 模型为例，各量化版本的体积大致如下，单位是本地模型文件的近似大小，实际会因模型结构和导出方式略有差异；Llama 3 8B 这类 8B 模型整体还要再大 10% 到 15%：

| 量化类型 | 7B 文件大小（约） | 说明 |
| --- | --- | --- |
| Q8_0 | 7.2 GB | 接近 F16 效果，读取带宽压力最大 |
| Q5_K_M | 4.8 GB | 质量优先的折中 |
| Q4_K_M | 4.1 GB | 常用的默认档位 |
| Q3_K_M | 3.3 GB | 显存紧张时用，中文和代码容易掉点 |

模型文件只是显存的一部分，另一大块是 KV Cache。每生成一个 token，每层都要缓存注意力的 Key 和 Value，大小约为 `2 × 层数 × KV 头数 × head_dim × 上下文长度 × 每个元素的字节数`。以 Llama-2-7B 为例，32 层、32 个注意力头、head_dim 128、FP16 KV，每个 token 的 KV 约 512 KiB，4096 上下文就是 2 GiB。换到采用 GQA 的 Llama-3-8B，KV 头只有 8 个，每个 token 约 128 KiB，8192 上下文才 1 GiB。这就是为什么同样 8B 大小的模型，长上下文下的显存表现可以差很多。并发请求或并行槽位会按数量线性放大 KV Cache，部分构建还支持量化 KV Cache 来再省一部分显存，代价是精度下降，参数名和可用性要以所用版本为准。

实际估算还要加上计算缓冲区、CUDA 上下文、CUDA Graph 和运行时开销，一般按“文件大小 + KV Cache + 1 到 2 GB 余量”来规划。放不下时有两个选择：缩短上下文，或者用 `-ngl` 把一部分层卸载到 GPU，剩余层留在 CPU。后者能跑起来，但每次生成都要经过 CPU 做部分层的矩阵乘，速度会明显掉一截，只能当降级方案。生成阶段受显存或内存带宽限制，权重每产出一个 token 都要读一遍，所以把全部层放进 GPU 通常比半载半 CPU 快很多。

## Ollama：开箱即用，但默认值要改

Ollama 把 llama.cpp 和模型管理包了一层，提供拉取模型、Modelfile、后台服务和 HTTP 接口，适合快速验证和单机开发。它最容易坑人的地方是上下文长度：这一时期默认的 `num_ctx` 只有 2048，喂一段较长的 RAG 上下文时超出部分会被截断，而且不一定报错，模型看起来只是“忘了前面说的话”。解决办法是在 Modelfile 里显式设置，或者每次请求通过原生 API 的 `options.num_ctx` 传入；不同版本的默认值可能变化，接入前用 `ollama show` 或启动日志里的 `n_ctx` 确认实际生效值。

```dockerfile
FROM llama3:8b
PARAMETER num_ctx 8192
PARAMETER temperature 0.2
PARAMETER num_predict 1024
SYSTEM """你是一个内网知识库助手。只根据给定资料回答，资料不足时明确说不知道。"""
```

写完保存为 `Modelfile`，用 `ollama create` 生成自己的模型别名，然后就可以通过原生接口或 OpenAI 兼容接口调用。兼容接口的路径是 `/v1/chat/completions`，把 SDK 的 base_url 指到 `http://localhost:11434/v1`，api_key 填任意非空字符串即可，适合快速接进现有代码：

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

另外几个默认行为也要留意。Ollama 默认只监听 `127.0.0.1:11434`，如果为了给局域网其他机器用而设置 `OLLAMA_HOST=0.0.0.0`，接口是没有鉴权的，任何人都能调用模型消耗你的显卡，还能拉取、创建甚至删除模型，正确做法是保持本地监听再套一层带鉴权的反向代理或加防火墙规则。模型空闲 5 分钟后会被卸载，下次请求要重新加载，导致首 token 很慢；原生 API 的 `/api/chat`、`/api/generate` 支持 `keep_alive` 参数，可以设成 `30m` 或 `-1` 保持常驻，而当时的 OpenAI 兼容层对 keep_alive 的控制有限，通常要通过 `OLLAMA_KEEP_ALIVE` 环境变量统一调整。

并发方面，Ollama 在 2024 年 4 月底的 0.1.33 版本才加入实验性的 `OLLAMA_NUM_PARALLEL` 和 `OLLAMA_MAX_LOADED_MODELS`，默认仍是一次只处理一个请求。开启并行后，每个槽位都要分到完整的上下文窗口，例如 2K 上下文配 4 路并行，实际会按 8K 分配 KV 空间，显存会成倍上涨，不是线程开得越多吞吐越高。队列满了之后新请求会收到 503，客户端要处理排队和重试。OpenAI 兼容层在 2024 年 2 月才推出，基础对话和流式支持较好，但工具调用、结构化输出等能力还不完整，不建议直接把它当生产 Agent 网关。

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

`-c` 是上下文长度，`-ngl` 是卸载到 GPU 的层数，99 表示全部尝试放到显存，`-t` 是 CPU 线程数，一般设成物理核数，`--flash-attn` 在支持的 GPU 上能减少 KV 显存占用并加速长上下文注意力。`llama-server` 同样提供 OpenAI 风格的 `/v1/chat/completions` 接口，用 `curl` 或 SDK 都能接；需要注意 `-c` 是总的上下文预算，如果通过 `--parallel` 开多个并发槽位，每个请求能分到的窗口会变小，要按并发数留足余量。接入前还要确认 GGUF 里的对话模板和实际模型匹配，直接用 `/completion` 裸接口时模型不会自动套模板。

需要自己量化时，用 `llama-quantize` 把 F16 的 GGUF 转成 Q4_K_M、Q5_K_M 等格式；测速度可以用仓库里的 `llama-bench`，它会把 prompt 处理和生成速度分开报告，比肉眼看生成过程靠谱：

```bash
./build/bin/llama-quantize models/Qwen1.5-7B-Chat-f16.gguf \
  models/qwen1.5-7b-chat-q4_k_m.gguf Q4_K_M

./build/bin/llama-bench -m models/qwen1.5-7b-chat-q4_k_m.gguf \
  -p 512 -n 128 -t 8 -ngl 99
```

在短上下文、单请求下，7B Q4_K_M 模型在消费级显卡上通常能达到每秒几十个 token；纯 CPU 通常只有个位数到十几，上下文一长、注意力计算变重，速度还会继续下降。prompt 处理阶段是计算密集的，通常比逐 token 生成快得多；生成阶段受内存带宽限制。多用户并发时，llama.cpp 的槽位和调度能力有限，吞吐和排队表现远不如专门的推理服务，这一点在做容量规划时要提前想清楚。另外，超出上下文长度时不同版本的处理方式不同，可能截断、报错或丢弃最早的 token，接入层最好自己按 tokenizer 先裁剪。

## 接入建议与边界

本地部署最大的意义是数据不出内网、调用不受外部限流，但它不是免费午餐。模型权重占几 GB 显存和磁盘，留着多个模型别名时磁盘和显存占用会成倍增加；升级 Ollama 或 llama.cpp 后模型模板、量化兼容性和接口参数都可能变化，升级前要在测试环境回归并固定版本；请求日志如果记录完整 prompt，同样可能把敏感文档落盘，需要脱敏和保留期限。模型许可证也要看，不同开源模型的商用条款不一样，有的还对月活规模有限制。

选择上可以这样分：个人开发与快速原型用 Ollama，把 `num_ctx`、`keep_alive` 和监听地址设好，并注意并行槽位的显存放大；需要精细控制量化、线程、层卸载、对话模板，或者做离线批处理、自动化评测时用 llama.cpp，配合 `llama-bench` 做基线；如果目标是给多个业务方提供稳定吞吐和并发，就别在这两者上硬撑，应该上 vLLM 这类面向并发推理的服务。把边界想明白，本地模型才能省事而不是变成新的运维负担。

## 参考文档

- [Ollama Docs — Modelfile Reference](https://docs.ollama.com/modelfile#parameter)
- [Hugging Face Hub Docs — GGUF](https://huggingface.co/docs/hub/gguf)
- [llama.cpp — llama-server README](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md)
- [Ollama Blog — OpenAI Compatibility](https://ollama.com/blog/openai-compatibility)
- [Simon Willison — Run Llama 2 on Your Own Mac Using LLM and Homebrew](https://simonwillison.net/2023/Aug/1/llama-2-mac/)
