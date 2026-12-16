---
title: "Kubernetes Operator 入门：用 Go 写一个控制器"
date: 2023-10-20 22:54:00
description: "从自定义资源、缓存和调谐循环讲起，用 Go 编写一个简单控制器，并总结幂等创建、状态回写、资源清理和缓存陈旧等实践坑点。"
categories:
  - 云原生
tags:
  - Kubernetes
  - Operator
  - Go
cover: /img/covers/kubernetes-operator-go-controller.svg
---

内部服务部署一直是一堆 YAML：Deployment、Service、ConfigMap 各一份，改个副本数要分别维护。团队想做一个平台化入口，让业务只填镜像和副本数，其余资源自动生成，于是开始接触 Operator。照着示例写完第一版，测试时发现每次 Reconcile 都会无条件更新 status，从而再次触发 watch，日志里事件没完没了；还有一次 Deployment 已经创建成功，但缓存里读不到，重复创建报 AlreadyExists。

这些问题都指向同一件事：Operator 不是“写个监听脚本调 API”，而是要理解控制器的最终一致模型。下面基于 controller-runtime v0.15（kubebuilder v3.12 左右）和 Kubernetes 1.27 的 API，写一个最小可用的 `DemoApp` 控制器。

<!-- more -->

## Operator 的核心是 Reconcile 循环

Kubernetes 里所有控制器都遵循同一个模式：watch 资源变更，把事件放进工作队列，然后调用 Reconcile 比较期望状态（spec）和实际状态（集群中已有对象），执行动作让两者一致。这个过程是 level-triggered 的——控制器不关心事件是新增、修改还是删除，只关心“现在看到的是什么样”，所以重复调用 Reconcile 必须得到相同结果。

底层是 client-go 的 Informer：Reflector 负责 list-watch apiserver，DeltaFIFO 保存增量事件，Indexer 在内存里维护对象缓存，Workqueue 去重并按指数退避重试。controller-runtime 把这套东西封装成 Manager、Client 和 Reconciler，我们只需要实现 `Reconcile(ctx, req)`。注意 `r.Get` 读的是 Informer 缓存，不一定是最新数据，写操作则直接发往 apiserver。

先定义自定义资源。CRD 由 kubebuilder 根据 Go 类型生成，状态字段走独立的 status 子资源：

```go
// api/v1/demoapp_types.go
type DemoAppSpec struct {
	Image    string `json:"image"`
	Replicas *int32 `json:"replicas,omitempty"`
	Port     int32  `json:"port,omitempty"`
}

type DemoAppStatus struct {
	ReadyReplicas int32 `json:"readyReplicas,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Ready",type=integer,JSONPath=`.status.readyReplicas`
type DemoApp struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`
	Spec              DemoAppSpec   `json:"spec,omitempty"`
	Status            DemoAppStatus `json:"status,omitempty"`
}
```

Replicas 用指针是为了区分“用户没填”和“用户填了 0”，配合 `+kubebuilder:validation:Minimum=1` 和默认值 marker 可以让 apiserver 做基本校验。`printcolumn` 让 `kubectl get demoapp` 多出一列 Ready，比每次 `describe` 方便。

## 编写幂等的 Reconcile

Reconcile 要做的第一件事是取出对象，不存在就返回，表示可能已经被删了。然后根据 spec 构造期望的 Deployment。这里用 `controllerutil.CreateOrUpdate` 先读再改，能在对象不存在时创建、存在时只应用差异：

```go
func (r *DemoAppReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var app demoappv1.DemoApp
	if err := r.Get(ctx, req.NamespacedName, &app); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}

	labels := map[string]string{"app.kubernetes.io/name": app.Name}
	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: app.Name, Namespace: app.Namespace},
	}
	_, err := controllerutil.CreateOrUpdate(ctx, r.Client, deploy, func() error {
		replicas := int32(1)
		if app.Spec.Replicas != nil {
			replicas = *app.Spec.Replicas
		}
		deploy.Labels = labels
		deploy.Spec.Replicas = &replicas
		deploy.Spec.Selector = &metav1.LabelSelector{MatchLabels: labels}
		deploy.Spec.Template.Labels = labels
		deploy.Spec.Template.Spec.Containers = []corev1.Container{{
			Name: "app", Image: app.Spec.Image,
		}}
		return controllerutil.SetControllerReference(&app, deploy, r.Scheme)
	})
	if err != nil {
		return ctrl.Result{}, err
	}

	var latest appsv1.Deployment
	if err := r.Get(ctx, types.NamespacedName{Name: deploy.Name, Namespace: deploy.Namespace}, &latest); err != nil {
		return ctrl.Result{}, err
	}
	if app.Status.ReadyReplicas != latest.Status.ReadyReplicas {
		app.Status.ReadyReplicas = latest.Status.ReadyReplicas
		if err := r.Status().Update(ctx, &app); err != nil {
			return ctrl.Result{}, err
		}
	}
	return ctrl.Result{}, nil
}
```

`SetControllerReference` 把 DemoApp 设为 Deployment 的 owner，删除 DemoApp 时垃圾回收器会自动删除 Deployment，同时让事件能映射回父对象。创建 Service 的逻辑类似，可以再写一段 `CreateOrUpdate`，注意 Selector 指向同一组 labels。

状态更新单独说明：`r.Status().Update` 只更新 status 子资源，不会覆盖 spec。但 set 之前要先比较值，相等就跳过写操作，否则每次 Reconcile 都会推进 resourceVersion，触发新一轮事件，形成忙循环。如果更新时遇到冲突，返回 error 让工作队列退避重试即可，不要自己吞掉冲突。

在 `SetupWithManager` 里把拥有的子资源加进 watch：

```go
func (r *DemoAppReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&demoappv1.DemoApp{}).
		Owns(&appsv1.Deployment{}).
		Owns(&corev1.Service{}).
		Complete(r)
}
```

`Owns` 会通过 ownerReference 把 Deployment 的状态变化映射成 DemoApp 的 reconcile 请求，所以副本数就绪后能自动刷新到 status，不需要定时轮询。如果是外部资源（比如云负载均衡），才需要返回 `RequeueAfter` 定期对账。

## CRD 不是高级 ConfigMap

部署前执行 `make manifests generate` 生成 CRD YAML 和 deepcopy 代码，RBAC marker 也要写全，例如允许控制器管理 `demoapps`、Deployment 和 Service。权限漏掉时，controller 会报 forbidden，但事件可能只出现在日志里，注意检查。

一个典型的 DemoApp 对象：

```yaml
apiVersion: demo.example.com/v1
kind: DemoApp
metadata:
  name: order-api
  namespace: default
spec:
  image: registry.example.com/order-api:1.2.0
  replicas: 2
  port: 8080
```

三个设计建议。第一，spec 只放用户希望描述的内容，status 放控制器观察到的结果，不要互相混杂。第二，能用 CRD OpenAPI 校验表达的规则不要留给 Reconcile 里抛错，`Minimum`、`Pattern`、`Enum` 能在入口挡住一批问题，必要时再加 admission webhook 做跨字段校验。第三，CRD 一旦上线，改字段类型或删除字段要谨慎，旧对象可能反序列化失败，升级时用新版本并为旧版本提供转换。

## 写 Operator 时最容易踩的坑

- **把状态存在内存里**：控制器随时可能重启或多个副本同时运行，所有需要持久的状态都要写回 API 对象或外部系统。开启 leader election 防止多副本同时 reconcile。
- **在 Reconcile 里做耗时阻塞操作**：调外部 API、等待 Pod 就绪都不适合同步等待。把动作改成“发指令 + 观察 status + RequeueAfter”，否则单个 workqueue 被拖住。
- **缓存陈旧**：`r.Get` 可能读到旧版本，刚创建的对象未必立刻可见。CreateOrUpdate 依赖读取，如果缓存还没同步，会尝试重复创建并拿到 AlreadyExists 错误；可以靠返回 error 重试，或者创建后使用 `client.IgnoreAlreadyExists` 并等待下一次事件。需要强一致读取时，可以用非缓存 client，但要权衡 apiserver 压力。
- **Finalizer 使用不当**：如果 CR 代表外部云资源，删除前需要先清理。逻辑是：判断 `DeletionTimestamp` 非空时执行清理，成功后移除 finalizer。清理逻辑本身必须幂等，且要防止权限不足或外部 API 超时导致 finalizer 永远删不掉。
- **事件风暴**：父对象和子对象频繁互相触发，或者 status 每次无条件更新，会让队列持续繁忙。必要时用 predicate 过滤掉不关心的更新事件，比如只关心 spec 变化和 generation 变化的 CR 更新。
- **测试**：可以用 envtest 启动本地 apiserver 和 etcd 跑集成测试，验证“创建 → 生成 Deployment → 状态收敛”，比只 mock client 更能暴露缓存和 ownerReference 的问题。

回到最初的需求，这个 DemoApp 控制器只做了一件事：把一组固定结构的资源从“人手维护 YAML”变成“声明一个对象”。Operator 的价值不在于 CRD 本身，而在于把领域知识和运维动作编码进不断收敛的 Reconcile 循环里。先把幂等和状态管理做对，再考虑复杂的多资源编排。
