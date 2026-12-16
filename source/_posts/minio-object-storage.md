---
title: "对象存储与文件服务设计：MinIO 实践"
date: 2021-11-22 12:26:00
description: "以文件服务落地为线索，讲清 MinIO 的 S3 兼容接口、纠删码与桶策略，演示预签名 URL 直传与权限设计，并整理域名签名、分片上传和故障恢复中的常见坑。"
categories:
  - 云原生
tags:
  - MinIO
  - 对象存储
cover: /img/covers/minio-object-storage.svg
---

本地联调时，两个应用实例前面挂了负载均衡，用户上传头像的请求落到 A 实例成功，刷新后请求被转到 B 实例直接 404。临时方案是挂一块 NFS 共享目录，结果一次 NFS 卡顿把所有上传接口的 Tomcat 线程都拖住了。这次排查之后，我们把文件存储当成独立的基础设施来设计，最终选了兼容 S3 协议的 MinIO。

<!-- more -->

## 对象存储与文件系统的差别

对象存储对外只有桶（bucket）和对象（object）两层概念，对象一旦写入内容不可原地修改，所谓“重命名”其实是复制一份新对象再删除旧对象。目录树是通过对象键里的 `/` 前缀模拟出来的，`list` 按前缀枚举。它换来了扁平扩展、多副本或纠删码存储和 HTTP 访问，但也意味着不能把对象存储当成本地磁盘：随机写、追加写、文件锁和按字节范围并发改写都不存在或者代价很高。

S3 协议已经成了对象存储的事实标准。MinIO 用单个二进制就能启动，同时提供 S3 兼容 API 和管理控制台，既可以单机跑，也能多节点组成纠删码集群。对于不想绑定某家云厂商的内部文件服务，它最大的价值是应用侧只需要依赖 S3 API，以后迁到别的对象存储或云上 S3 时，业务代码基本不用动。

## 部署形态与纠删码

单机模式就是把数据目录交给 MinIO，没有任何副本保护，只适合本地开发和测试。生产用分布式模式时，至少需要多块数据盘（示例环境通常用 4 块盘起步），MinIO 把盘组成 erasure set，对象被切成数据块和校验块分散写入。以 4 块盘、2 块校验为例，任意 2 块盘损坏仍然能读，写操作则需要足够多的分片确认，具体取决于当时的校验配置。每个分片还带 HighwayHash 校验，后台扫描发现比特翻转时可以自动修复损坏的块。

启动一个单机实例做本地验证：

```bash
# 示例：数据目录和配置目录分开挂载，API 端口 9000，控制台 9001
docker run -d --name minio \
  -p 9000:9000 -p 9001:9001 \
  -v /data/minio/data:/data \
  -v /data/minio/config:/root/.minio \
  -e MINIO_ROOT_USER=minioadmin \
  -e MINIO_ROOT_PASSWORD='change-this-example' \
  minio/minio:<release-tag> server /data --console-address ":9001"
```

生产里镜像版本要固定到明确的 release tag，不要用 `latest`。集群模式还需要所有节点的时钟同步，因为 S3 V4 签名会校验请求时间，节点时间偏差过大会直接返回 `RequestTimeTooSkewed`，这类错误在容器里没有挂载 NTP 客户端时尤其常见。

## 文件服务：预签名 URL 直传

最省事的方案是浏览器把文件传给业务后端，后端再转发给 MinIO。小文件没问题，视频或大附件会把应用带宽和内存吃满。更好的流程是：业务库只保存文件元数据和对象键，文件本体由客户端直传对象存储。

具体做法是，前端先向后端申请上传凭证，后端校验登录态和业务权限后，用 MinIO SDK 签发一个带过期时间的 PUT URL，同时记录 `file_id → bucket/object_key` 的对应关系；前端拿到 URL 后直接 PUT 二进制内容；上传完成后调用确认接口，后端对对象做 `statObject` 检查大小、类型，必要时补写 Content-Type，再把文件状态改为可用。下载同样签发 GET URL，把 `response-content-disposition` 放进签名参数里控制浏览器是预览还是下载。

```java
// MinIO Java SDK 8.x 示例：为已通过权限校验的文件签发 10 分钟上传链接
MinioClient client = MinioClient.builder()
        .endpoint("https://minio.example.com")
        .credentials(accessKey, secretKey)
        .build();

String objectKey = "tmp/2021/11/22/" + UUID.randomUUID() + ".jpg";
String putUrl = client.getPresignedObjectUrl(
        GetPresignedObjectUrlArgs.builder()
                .method(Method.PUT)
                .bucket("biz-files")
                .object(objectKey)
                .expiry(10, TimeUnit.MINUTES)
                .build());
```

桶默认保持私有，只有需要公开访问的静态资源才配置只读策略。控制台里的策略修改可以用 `mc` 完成，例如给某个前缀开放匿名只读，或者给上传服务单独创建一把只能写 `tmp/` 前缀的 Access Key：

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {"AWS": ["*"]},
      "Action": ["s3:GetObject"],
      "Resource": ["arn:aws:s3:::biz-public/static/*"]
    }
  ]
}
```

## 预签名与分片上传的坑

第一个坑是签名域名。预签名 URL 的签名内容包含 Host，如果后端配的是内网地址 `http://minio-internal:9000` 来签发，返回给浏览器的链接也会指向内网地址，或者被反向代理改掉 Host 后签名对不上，表现为 403 `SignatureDoesNotMatch`。解决办法是 SDK 的 endpoint 直接配置为对外可访问的域名，并让代理透传 Host。第二，预签名 URL 如果额外指定了 `Content-Type` 或自定义头，客户端上传时必须带同样的头，否则签名校验失败。

第三个坑是大文件分片。S3 分片上传要求除最后一片外每片至少 5 MiB，片数也有上限；很多人用普通 PUT 传几百兆文件，中途断线只能重传。分片上传要由后端签发多个 part 的上传 URL，或者由前端通过 STS 临时凭证调用 SDK，完成后再调 `CompleteMultipartUpload`。要注意分片上传的 ETag 不是整个文件的 MD5，不能拿它做内容去重；真正的文件哈希应该在客户端或服务端计算后单独存到元数据里。

最后是运维边界。对象存储没有真正的目录，删桶前必须先清空所有对象；开启版本控制后删除只是加一个删除标记，存储空间不会立刻释放，要配合生命周期规则清理。分布式集群坏盘后需要执行 heal 补齐副本，监控要盯着盘使用率、离线盘数量和纠删集状态。还有，MinIO 不适合当作强一致的文件锁服务或者小文件高频改写的数据库来用；如果业务需要频繁修改同一个文件，应该在上层拆成不可变版本，而不是反复覆盖同一个对象键。
