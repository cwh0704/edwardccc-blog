---
title: "Kubernetes Operator 入门：用 Go 写一个控制器"
date: 2023-10-20 22:54:00
description: "从自定义资源、缓存和调谐循环讲起，用 Go 编写一个简单控制器，并总结幂等创建、状态回写、finalizer 和缓存陈旧等实践要点。"
categories:
  - 云原生
tags:
  - Kubernetes
  - Operator
  - Go
cover: /img/covers/kubernetes-operator-go-controller.svg
---

控制器创建 Deployment 后，缓存可能还读不到新对象；每次无条件写状态，又会触发新的事件。把 Operator 当成事件脚本，很容易落入重复创建与持续更新。用 controller-runtime v0.15.2 和 Kubernetes 1.27 编写一个完整的小控制器，只管理 DemoApp 对应的 Deployment，再验证权限、收敛和删除边界。

<!-- more -->

## 控制循环为何需要反复收敛

### 事件只是重新检查的通知

Reconcile 读取当前期望与当前实际状态，决定是否需要动作，不依赖某个事件一定被处理一次。事件可能合并、重试或在重启后重新产生，所以创建、更新和清理都需要幂等。工作队列中的请求只携带对象位置，不能把事件顺序当成业务事务顺序。

Informer 负责持续观察并维护缓存，写操作发往 API Server。内置资源的缓存读取可能落后于写入，刚创建成功后立即回读，并不能保证拿到最新对象。示例使用 unstructured 表达 CR，避免安装代码生成器；这类对象的客户端读取默认可直达 API，仍不能消除子资源的缓存延迟。

状态保存到 API 对象，不保存在进程全局变量里。控制器可以重启，多个实例也可能接管同一对象，任何需要恢复的动作都要从持久状态重新判断。创建成功与业务就绪分开记录，不能把一次 API 写入成功标记成应用已经可服务。

| 观察结果 | 控制动作 | 失败后的行为 |
| --- | --- | --- |
| CR 已不存在 | 结束本次调和 | 不尝试复活已删除对象 |
| 子资源不存在 | 按期望创建 | 事件或重试继续观察 |
| 子资源有差异 | 修改自有字段 | 冲突返回错误后重试 |
| 状态没有变化 | 不写 status | 避免自触发事件循环 |
| 同名资源属于别人 | 拒绝接管 | 由操作者解决名称冲突 |

## CRD 与最小权限必须一起安装

实验前提是 Go 1.20、kubectl 1.27、已有 CNI 与 DNS 的 Kubernetes 1.27 测试集群，能够拉取 nginx 镜像。只操作 `operator-lab`。保存资源为 `operator-api.yaml`，管理员安装 CRD 与 Role，控制器使用命名空间 ServiceAccount，不持有管理集群的凭据。

```yaml
apiVersion: v1
kind: Namespace
metadata: {name: operator-lab}
---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: {name: demoapps.demo.example.com}
spec:
  group: demo.example.com
  scope: Namespaced
  names:
    plural: demoapps
    singular: demoapp
    kind: DemoApp
  versions:
    - name: v1
      served: true
      storage: true
      subresources: {status: {}}
      additionalPrinterColumns:
        - {name: Ready, type: boolean, jsonPath: .status.ready}
        - {name: Replicas, type: integer, jsonPath: .status.readyReplicas}
      schema:
        openAPIV3Schema:
          type: object
          required: [spec]
          properties:
            spec:
              type: object
              required: [image]
              properties:
                image: {type: string, minLength: 1}
                replicas: {type: integer, format: int32, minimum: 1, maximum: 5, default: 1}
            status:
              type: object
              properties:
                ready: {type: boolean}
                readyReplicas: {type: integer, format: int64}
                observedGeneration: {type: integer, format: int64}
---
apiVersion: v1
kind: ServiceAccount
metadata: {name: controller, namespace: operator-lab}
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: {name: controller, namespace: operator-lab}
rules:
  - apiGroups: [demo.example.com]
    resources: [demoapps]
    verbs: [get, list, watch]
  - apiGroups: [demo.example.com]
    resources: [demoapps/status, demoapps/finalizers]
    verbs: [get, update, patch]
  - apiGroups: [apps]
    resources: [deployments]
    verbs: [get, list, watch, create, update, patch, delete]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: {name: controller, namespace: operator-lab}
subjects:
  - {kind: ServiceAccount, name: controller, namespace: operator-lab}
roleRef: {apiGroup: rbac.authorization.k8s.io, kind: Role, name: controller}
```

首次安装时 CRD 建立与 CR 创建分开执行，避免 API 尚未发现资源类型。状态启用独立子资源，客户端更新状态不会覆盖用户 spec。副本数在入口限制为一到五，复杂字段关系应在准入层补校验，控制器错误日志不能代替入口拒绝。

所有者引用会影响垃圾回收与子资源事件映射，相关权限也需检查。示例给控制器访问自身 CR 状态与 finalizers 的权限，但不授予修改任意 Pod 或命名空间的权力。子资源以普通工作负载运行，不把控制器的令牌自动挂载给应用。

## 完整控制器只修改自有字段

### 保留默认字段才能避免持续更新

控制器源码保存为 `main.go`。

```go
package main

import (
    "context"
    "fmt"
    "os"
    "reflect"

    appsv1 "k8s.io/api/apps/v1"
    corev1 "k8s.io/api/core/v1"
    "k8s.io/apimachinery/pkg/api/resource"
    metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
    "k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
    "k8s.io/apimachinery/pkg/runtime/schema"
    "k8s.io/apimachinery/pkg/util/intstr"
    ctrl "sigs.k8s.io/controller-runtime"
    "sigs.k8s.io/controller-runtime/pkg/cache"
    "sigs.k8s.io/controller-runtime/pkg/client"
    "sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
    "sigs.k8s.io/controller-runtime/pkg/healthz"
)

var gvk = schema.GroupVersionKind{Group: "demo.example.com", Version: "v1", Kind: "DemoApp"}

type reconciler struct { client.Client }

func (r *reconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
    app := &unstructured.Unstructured{}
    app.SetGroupVersionKind(gvk)
    if err := r.Get(ctx, req.NamespacedName, app); err != nil {
        return ctrl.Result{}, client.IgnoreNotFound(err)
    }
    if !app.GetDeletionTimestamp().IsZero() { return ctrl.Result{}, nil }
    image, _, _ := unstructured.NestedString(app.Object, "spec", "image")
    count, found, _ := unstructured.NestedInt64(app.Object, "spec", "replicas")
    if !found { count = 1 }
    replicas := int32(count)
    labels := map[string]string{"app.kubernetes.io/name": app.GetName()}
    dep := &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: app.GetName(), Namespace: app.GetNamespace()}}
    _, err := controllerutil.CreateOrUpdate(ctx, r.Client, dep, func() error {
        if !dep.CreationTimestamp.IsZero() {
            owner := metav1.GetControllerOf(dep)
            if owner == nil || owner.UID != app.GetUID() { return fmt.Errorf("foreign deployment") }
        }
        dep.Spec.Replicas = &replicas
        if dep.CreationTimestamp.IsZero() { dep.Spec.Selector = &metav1.LabelSelector{MatchLabels: labels} }
        if dep.Spec.Template.Labels == nil { dep.Spec.Template.Labels = map[string]string{} }
        dep.Spec.Template.Labels["app.kubernetes.io/name"] = app.GetName()
        dep.Spec.Template.Spec.RestartPolicy = corev1.RestartPolicyAlways
        noToken := false
        dep.Spec.Template.Spec.AutomountServiceAccountToken = &noToken
        index := -1
        for i := range dep.Spec.Template.Spec.Containers {
            if dep.Spec.Template.Spec.Containers[i].Name == "web" { index = i }
        }
        if index < 0 {
            dep.Spec.Template.Spec.Containers = append(dep.Spec.Template.Spec.Containers, corev1.Container{Name: "web"})
            index = len(dep.Spec.Template.Spec.Containers) - 1
        }
        c := &dep.Spec.Template.Spec.Containers[index]
        c.Image = image
        c.Resources = corev1.ResourceRequirements{
            Requests: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("100m"), corev1.ResourceMemory: resource.MustParse("64Mi")},
            Limits: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("500m"), corev1.ResourceMemory: resource.MustParse("128Mi")},
        }
        if c.ReadinessProbe == nil {
            c.ReadinessProbe = &corev1.Probe{ProbeHandler: corev1.ProbeHandler{HTTPGet: &corev1.HTTPGetAction{Path: "/", Port: intstr.FromInt(80)}}, PeriodSeconds: 5}
        }
        if c.LivenessProbe == nil {
            c.LivenessProbe = &corev1.Probe{ProbeHandler: corev1.ProbeHandler{TCPSocket: &corev1.TCPSocketAction{Port: intstr.FromInt(80)}}, InitialDelaySeconds: 10, PeriodSeconds: 10}
        }
        return controllerutil.SetControllerReference(app, dep, r.Scheme())
    })
    if err != nil { return ctrl.Result{}, err }
    ready := dep.Status.ObservedGeneration >= dep.Generation && dep.Status.ReadyReplicas == replicas
    status := map[string]interface{}{"readyReplicas": int64(dep.Status.ReadyReplicas), "observedGeneration": app.GetGeneration(), "ready": ready}
    old, _, _ := unstructured.NestedMap(app.Object, "status")
    if !reflect.DeepEqual(old, status) {
        app.Object["status"] = status
        if err := r.Status().Update(ctx, app); err != nil { return ctrl.Result{}, err }
    }
    return ctrl.Result{}, nil
}

func main() {
    mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), ctrl.Options{
        Cache: cache.Options{Namespaces: []string{"operator-lab"}},
        MetricsBindAddress: "0", HealthProbeBindAddress: "127.0.0.1:8081",
    })
    if err != nil { panic(err) }
    app := &unstructured.Unstructured{}
    app.SetGroupVersionKind(gvk)
    err = ctrl.NewControllerManagedBy(mgr).For(app).Owns(&appsv1.Deployment{}).Complete(&reconciler{mgr.GetClient()})
    if err != nil { panic(err) }
    if err = mgr.AddHealthzCheck("health", healthz.Ping); err != nil { panic(err) }
    if err = mgr.AddReadyzCheck("ready", healthz.Ping); err != nil { panic(err) }
    if err = mgr.Start(ctrl.SetupSignalHandler()); err != nil { os.Exit(1) }
}
```

创建或更新先读取现有对象，仅调整副本、受控标签和名为 web 的容器。探针在缺失时设置，保留 API 补全的超时与阈值，避免每次重新构造整个容器使默认字段反复丢失。额外容器不会因切片整体替换被删除，同名且属于其他对象的 Deployment 则明确拒绝接管。

拥有的 Deployment 发生状态变化时，`Owns` 会把事件映射回 CR。状态比较一致就不写回，减少自身更新引起的事件。就绪判断同时要求子资源已经观察到最新版本和就绪副本达到期望，避免新镜像刚提交时把旧副本的就绪状态归到新配置。

代码只管理 Deployment，不宣称自动提供 Service、数据库迁移或外部资源。示例固定 nginx 的八十端口，探针分别检查 HTTP 首页与监听端口，不调用外部依赖。添加领域功能时应明确新的受控字段，不随意接管用户已经维护的同名资源。

## 验证编译、权限、扩容与回退

### 回退应修改期望资源

首次安装仅提交 Namespace、CRD 与权限资源，待 CRD Established 后再创建 DemoApp。对象保存为 `demo-app.yaml`。控制器直接在本地运行，使用短期令牌与命名空间限定的缓存，这就是本实验的控制器安装方式；本地八千零八十一端口需空闲。

```yaml
apiVersion: demo.example.com/v1
kind: DemoApp
metadata: {name: demo, namespace: operator-lab}
spec: {image: nginx:1.25.2-alpine, replicas: 1}
```

```bash
set -eu
go mod init demo.example.com/controller
go get sigs.k8s.io/controller-runtime@v0.15.2
go mod tidy
go build -o demo-controller .
kubectl apply -f operator-api.yaml
kubectl wait --for=condition=Established crd/demoapps.demo.example.com --timeout=90s
kubectl -n operator-lab auth can-i create deployments.apps --as=system:serviceaccount:operator-lab:controller
kubectl -n operator-lab auth can-i delete pods --as=system:serviceaccount:operator-lab:controller
kubectl config view --raw --minify > operator.kubeconfig
CONTEXT=$(kubectl config current-context)
TOKEN=$(kubectl -n operator-lab create token controller)
kubectl --kubeconfig operator.kubeconfig config set-credentials local-controller --token="$TOKEN" >/dev/null
kubectl --kubeconfig operator.kubeconfig config set-context "$CONTEXT" --user=local-controller --namespace=operator-lab >/dev/null
KUBECONFIG="$PWD/operator.kubeconfig" ./demo-controller > controller.log 2>&1 &
CONTROLLER_PID=$!
trap 'kill "$CONTROLLER_PID" 2>/dev/null || true; rm -f operator.kubeconfig' EXIT
kubectl apply -f demo-app.yaml
kubectl -n operator-lab wait --for=jsonpath='{.status.ready}'=true demoapp/demo --timeout=120s
kubectl -n operator-lab get demoapp demo -o jsonpath='ready={.status.ready} replicas={.status.readyReplicas} observed={.status.observedGeneration}{"\n"}'
kubectl -n operator-lab patch demoapp demo --type=merge -p '{"spec":{"replicas":2}}'
GENERATION=$(kubectl -n operator-lab get demoapp demo -o jsonpath='{.metadata.generation}')
kubectl -n operator-lab wait --for=jsonpath='{.status.observedGeneration}'="$GENERATION" demoapp/demo --timeout=120s
kubectl -n operator-lab wait --for=jsonpath='{.status.readyReplicas}'=2 demoapp/demo --timeout=120s
kubectl -n operator-lab rollout status deployment/demo --timeout=120s
kubectl -n operator-lab get deployment demo -o jsonpath='{range .status.conditions[*]}{.type}={.status}{"\n"}{end}'
kubectl -n operator-lab patch demoapp demo --type=merge -p '{"spec":{"replicas":1}}'
kubectl -n operator-lab wait --for=jsonpath='{.status.readyReplicas}'=1 demoapp/demo --timeout=120s
kubectl -n operator-lab delete demoapp demo
kubectl -n operator-lab wait --for=delete deployment/demo --timeout=90s
kubectl delete namespace operator-lab
```

本地测试环境预期输出，仅完成 Go 源码语法解析，未下载依赖编译，也未运行真实控制面或控制器集群实验。编译通过仍不能证明 informer、默认值与权限行为已经通过集成验收。短期令牌到期后需要重新申请；临时 kubeconfig 可能含原上下文凭据，不显示内容、不提交仓库并及时清理。

```text
yes
no
ready=true replicas=1 observed=1
Available=True
Progressing=True
deployment.apps/demo condition met
```

回滚修改 DemoApp 的期望配置。直接对受控 Deployment 执行回滚，会在下一次调和中被 CR 的当前 spec 覆盖。缩容与镜像回退也不同，数据库或外部系统已变化时，恢复副本数不等于恢复业务状态，领域控制器需要额外定义恢复操作。

权限失败时检查具体资源、子资源与操作，不能直接扩大到集群管理员。状态停在旧版本时，要同时看控制器日志、子资源条件与观察版本；队列正在重试仍可能暂时保留旧状态。对资源冲突返回错误，使工作队列退避，不吞掉失败后继续宣告成功。

## Finalizer、缓存与故障预算

### 删除通知不能被过滤掉

只管理 Kubernetes 子资源时，所有者引用足以驱动垃圾回收，不需要添加空的 finalizer。外部资源才需要在删除前执行幂等清理：不存在视为成功，超时保留 finalizer，成功后移除。人工移除 finalizer 会绕过清理，应先核对外部资源并记录剩余责任。

`GenerationChangedPredicate` 会过滤只改元数据的更新，删除时间与 finalizer 变化可能不推进 generation。添加 finalizer 后需继续调和或显式重新入队，删除路径也必须允许触发。示例不挂这类过滤器，避免把删除通知或子资源状态更新一起丢掉。

外部 API 调用设置超时与取消，不能在工作线程里一直等 Pod 就绪。改成提交动作、观察状态、必要时定时对账；重试应限制失败放大，持续错误要暴露可诊断原因。控制器重启后可以重新构造期望对象，不能依赖内存中的已完成标记。

本地单进程实验没有开启 leader election。生产多副本需要租约与对应 RBAC，但选主不能替代动作幂等，交接时仍可能重新观察同一资源。集成测试应使用真实 API 默认机制验证重复调和无持续写入、删除可完成和权限不足时状态不误报。

### 状态契约还需要失败用例

状态中的观察版本只描述已处理的期望配置，不能单凭数字增长判断应用健康。消费者同时比较期望版本、就绪结果与子资源条件，错误时保留旧观察版本有助于识别尚未完成的变化。需要明确失败原因时增加结构化状态，但不能把敏感外部响应直接塞进公共对象。

缓存延迟可能让重复创建得到已经存在，也可能让状态更新遇到资源版本冲突。返回错误后重新读取与比较，比在原对象上无限重试更可靠。强一致读取只用于确有需要的检查，否则会增加控制面压力；更多读取并不自动消除外部动作与状态回写之间的事务缺口。

默认字段之外还要考虑准入修改的字段。注入容器、标签与安全设置可能不属于本控制器，更新时保留非自有内容；不可变选择器需要在对象创建前定好。遇到不兼容的旧子资源应暴露冲突并停止接管，不能通过反复删除强行覆盖别的控制器管理结果。

外部清理失败时，删除对象可能长期停留，必须能查询原因与剩余资源。手工移除终结标记前确认是否留下计费资源或存储，再记录补偿任务。控制器升级也要测试旧对象和删除中的对象，避免新版本只处理正常创建，却失去完成旧清理流程的能力。

## 参考文档

- [Kubernetes Documentation — Operator pattern](https://kubernetes.io/docs/concepts/extend-kubernetes/operator/)
- [Kubernetes Documentation — Custom Resource Definitions](https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/)
- [The Kubebuilder Book — Implementing a controller](https://book.kubebuilder.io/cronjob-tutorial/controller-implementation.html)
- [controller-runtime v0.15.2 — controllerutil package](https://pkg.go.dev/sigs.k8s.io/controller-runtime@v0.15.2/pkg/controller/controllerutil)
- [Tutorial — Kubernetes Operator with Kubebuilder part 2](https://janosmiko.com/blog/2023-03-03-tutorial-kubebuilder-2/)
