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

把一组固定结构的 Kubernetes 资源从人手维护 YAML 变成声明一个新对象，是 Operator 最典型的用途。照着示例写完第一版，测试里常见几个现象：每次 Reconcile 都无条件更新 status，事件没完没了；Deployment 刚创建成功，缓存里却读不到，下一次调谐尝试重复创建并拿到 AlreadyExists。这些现象都来自同一个前提：Operator 是最终一致的控制循环，不是监听脚本加 API 调用。

代码基于 controller-runtime v0.15（kubebuilder v3.12 左右）和 Kubernetes 1.27 的 API，写一个最小可用的 `DemoApp` 控制器。

<!-- more -->

## Reconcile 循环为什么必须幂等

Kubernetes 里所有控制器都遵循同一个模式：watch 资源变更，把事件放进工作队列，然后调用 Reconcile 比较期望状态（spec）和实际状态（集群中已有对象），执行动作让两者一致。这个过程是 level-triggered 的：控制器不关心事件是新增、修改还是删除，只关心“现在看到的是什么样”，所以重复调用 Reconcile 必须得到相同结果。

底层是 client-go 的 Informer：Reflector 负责 list-watch apiserver，DeltaFIFO 保存增量事件，Indexer 在内存里维护对象缓存，Workqueue 去重并按指数退避重试。controller-runtime 把这套东西封装成 Manager、Client 和 Reconciler，只需要实现 `Reconcile(ctx, req)`。`r.Get` 读的是 Informer 缓存，不一定是最新数据，写操作则直接发往 apiserver。

先定义自定义资源。CRD 由 kubebuilder 根据 Go 类型生成，状态字段走独立的 status 子资源：

```go
// api/v1/demoapp_types.go
type DemoAppSpec struct {
	Image string `json:"image"`

	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:default=1
	Replicas *int32 `json:"replicas,omitempty"`

	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=65535
	Port int32 `json:"port,omitempty"`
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

`Replicas` 用指针是为了区分“用户没填”和“用户填了 0”，配合 `Minimum` 和默认值 marker 可以让 apiserver 做基本校验和补全。`printcolumn` 让 `kubectl get demoapp` 多出一列 Ready，比每次 `describe` 方便。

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
	result, err := controllerutil.CreateOrUpdate(ctx, r.Client, deploy, func() error {
		replicas := int32(1)
		if app.Spec.Replicas != nil {
			replicas = *app.Spec.Replicas
		}
		deploy.Labels = labels
		deploy.Spec.Replicas = &replicas
		if deploy.CreationTimestamp.IsZero() {
			// Selector 是不可变字段，仅在新建 Deployment 时设置
			deploy.Spec.Selector = &metav1.LabelSelector{MatchLabels: labels}
		}
		deploy.Spec.Template.Labels = labels

		// 保留 API Server 已补全的容器字段，避免每次调谐都判定为有变更
		containers := deploy.Spec.Template.Spec.Containers
		if len(containers) == 0 {
			containers = []corev1.Container{{Name: "app"}}
		}
		containers[0].Name = "app"
		containers[0].Image = app.Spec.Image
		if app.Spec.Port > 0 {
			containers[0].Ports = []corev1.ContainerPort{{
				Name:          "http",
				ContainerPort: app.Spec.Port,
				Protocol:      corev1.ProtocolTCP,
			}}
		}
		deploy.Spec.Template.Spec.Containers = containers
		return controllerutil.SetControllerReference(&app, deploy, r.Scheme)
	})
	if err != nil {
		return ctrl.Result{}, err
	}
	if result == controllerutil.OperationResultCreated {
		// 新建对象还没进缓存，等待 Owns 触发下一次调谐再同步状态
		return ctrl.Result{}, nil
	}

	if app.Status.ReadyReplicas != deploy.Status.ReadyReplicas {
		app.Status.ReadyReplicas = deploy.Status.ReadyReplicas
		if err := r.Status().Update(ctx, &app); err != nil {
			return ctrl.Result{}, err
		}
	}
	return ctrl.Result{}, nil
}
```

这里有几个容易忽略的点。`SetControllerReference` 把 DemoApp 设为 Deployment 的 owner，删除 DemoApp 时垃圾回收器会自动删除 Deployment，同时让事件能映射回父对象。更新容器时不要每次整段替换 `Containers` 切片：apiserver 会给容器补上 `imagePullPolicy`、`terminationMessagePath` 等默认值，整段重建会让 `CreateOrUpdate` 每次都判定有差异，进而触发回写和新的 watch 事件，形成持续调谐的循环。Service 的创建逻辑类似，同样用 `CreateOrUpdate`，Selector 指向同一组 labels。

状态更新单独说明：`r.Status().Update` 只更新 status 子资源，不会覆盖 spec。写之前先比较值，相等就跳过，否则每次 Reconcile 都会推进 resourceVersion，触发新一轮事件。如果更新时遇到冲突，返回 error 让工作队列退避重试即可，不要自己吞掉冲突。

在 `SetupWithManager` 里把拥有的子资源加进 watch：

```go
func (r *DemoAppReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&demoappv1.DemoApp{}, builder.WithPredicates(predicate.GenerationChangedPredicate{})).
		Owns(&appsv1.Deployment{}).
		Owns(&corev1.Service{}).
		Complete(r)
}
```

`Owns` 会通过 ownerReference 把 Deployment 的状态变化映射成 DemoApp 的 reconcile 请求，所以副本数就绪后能自动刷新到 status，不需要定时轮询。predicate 只挂在主资源的 `For` 上，过滤掉自己更新 status 引发的重复调谐；如果把 `GenerationChangedPredicate` 加到所有 watch 上，Deployment 的 status 变化会被一起过滤掉，状态就刷不进来了。外部资源（比如云负载均衡）没有子资源事件可等，才需要返回 `RequeueAfter` 定期对账。

## CRD 不是高级 ConfigMap

部署前执行 `make manifests generate` 生成 CRD YAML 和 deepcopy 代码，RBAC marker 也要写全，例如允许控制器管理 `demoapps`、Deployment 和 Service：

```go
// +kubebuilder:rbac:groups=demo.example.com,resources=demoapps,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=demo.example.com,resources=demoapps/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=apps,resources=deployments,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=services,verbs=get;list;watch;create;update;patch;delete
```

权限漏掉时 controller 会报 forbidden，事件可能只出现在日志里，部署后要检查启动日志和第一个对象的状态。一个典型的 DemoApp 对象：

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

设计上有三处取舍。spec 只放用户希望描述的内容，status 放控制器观察到的结果，不要互相混杂。能用 CRD OpenAPI 校验表达的规则不要留给 Reconcile 里抛错，`Minimum`、`Pattern`、`Enum` 能在入口挡住一批问题，跨字段校验再加 admission webhook。CRD 一旦上线，改字段类型或删除字段要谨慎，旧对象可能反序列化失败，升级时用新版本并为旧版本提供转换。

如果 CR 代表外部云资源，删除前需要先清理，这时要加 finalizer：

```go
const finalizerName = "demo.example.com/cleanup"

// 在 Reconcile 开头、Get 到 app 之后处理删除
if !app.DeletionTimestamp.IsZero() {
	if controllerutil.ContainsFinalizer(&app, finalizerName) {
		if err := r.cleanupExternal(ctx, &app); err != nil {
			return ctrl.Result{}, err
		}
		controllerutil.RemoveFinalizer(&app, finalizerName)
		if err := r.Update(ctx, &app); err != nil {
			return ctrl.Result{}, err
		}
	}
	return ctrl.Result{}, nil
}
if !controllerutil.ContainsFinalizer(&app, finalizerName) {
	controllerutil.AddFinalizer(&app, finalizerName)
	if err := r.Update(ctx, &app); err != nil {
		return ctrl.Result{}, err
	}
	// 添加 finalizer 不改变 metadata.generation，挂了 GenerationChangedPredicate 时
	// 不会收到这次 Update 事件，需显式 Requeue 才能继续创建 Deployment 等子资源
	return ctrl.Result{Requeue: true}, nil
}
```

清理逻辑本身必须幂等，外部 API 超时要设置上限，权限不足或依赖服务不可用会让 finalizer 一直挂着，需要能人工移除的预案。另外，写入 finalizer 只改 metadata 而不推进 `metadata.generation`，如果 `For` 上挂了 `GenerationChangedPredicate`，`r.Update` 后直接返回空结果会导致永远收不到这次更新事件、Deployment 也就不会被创建，必须显式返回 `Requeue: true` 或继续执行后续调谐逻辑。

## 状态、缓存与测试上的几个问题

- 把状态存在内存里。控制器随时可能重启或多个副本同时运行，需要持久的状态都要写回 API 对象或外部系统。开启 leader election（`LeaderElection: true` 并设置 `LeaderElectionID`）可以防止多副本同时 reconcile。
- 在 Reconcile 里做耗时阻塞操作。调外部 API、等待 Pod 就绪都不适合同步等待。把动作改成“发指令、观察 status、需要时 RequeueAfter”，否则单个工作队列会被拖住。
- 缓存陈旧。`r.Get` 可能读到旧版本，刚创建的对象未必立刻可见；不要在创建后立刻从缓存回读，按上面的写法等下一次事件，或者用 `RequeueAfter` 兜底。需要强一致读取时，可以用 Manager 提供的非缓存 Reader 或单独构造非缓存 client，但要权衡 apiserver 压力。
- 事件风暴。父对象和子对象频繁互相触发，或者 status 每次无条件更新，会让队列持续繁忙。用 predicate 过滤不关心的更新事件时，要分清主资源和子资源的不同需求。
- 测试。可以用 envtest 启动本地的 kube-apiserver 和 etcd 跑集成测试，验证“创建对象、生成 Deployment、状态收敛”的完整过程，比只 mock client 更能暴露缓存、默认值和 ownerReference 的问题。

回到最初的需求，这个 DemoApp 控制器只做了一件事：把一组固定结构的资源从“人手维护 YAML”变成“声明一个对象”。CRD 本身只是一个入口，把领域知识和运维动作写进不断收敛的 Reconcile 循环才是重点。先把幂等、状态回写和子资源变更做对，再考虑复杂的多资源编排。

## 参考文档

- [Kubernetes Documentation — Operator pattern](https://kubernetes.io/docs/concepts/extend-kubernetes/operator/)
- [Kubernetes Documentation — Custom Resource Definitions](https://kubernetes.io/docs/tasks/extend-kubernetes/custom-resources/custom-resource-definitions/)
- [The Kubebuilder Book — Implementing a controller](https://book.kubebuilder.io/cronjob-tutorial/controller-implementation.html)
- [controller-runtime — controllerutil package](https://pkg.go.dev/sigs.k8s.io/controller-runtime/pkg/controller/controllerutil)
- [Tutorial — Kubernetes Operator with Kubebuilder part 2](https://janosmiko.com/blog/2023-03-03-tutorial-kubebuilder-2/)
