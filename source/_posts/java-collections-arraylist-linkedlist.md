---
title: "Java 集合框架入门：ArrayList 与 LinkedList 该怎么选"
date: 2017-07-13 12:44:00
description: "从底层数组与双向链表结构出发，对比 ArrayList 和 LinkedList 的随机访问、插入删除、扩容与内存开销，结合遍历方式和业务场景给出选型建议与常见坑点。"
categories:
  - 后端开发
tags:
  - Java
  - 集合
cover: /img/covers/java-collections-arraylist-linkedlist.svg
---

刚接触集合时有个很直觉的结论：需要频繁插入删除就用 LinkedList，主要靠下标读取就用 ArrayList。我第一次在本地做列表合并的小练习时，往五千条数据的中间反复插入，LinkedList 的耗时反而比 ArrayList 还长。这让我意识到“复杂度表格”和真实运行之间还隔着缓存、内存分配和遍历方式。下面把两个类的底层实现拆开，再回到选型上。

<!-- more -->

## 底层结构决定了大部分行为

ArrayList 的底层就是一个 `Object[] elementData`，元素在内存中连续存放。按下标读取时直接通过数组偏移计算地址，所以 `get(i)` 是 O(1)。在中间插入或删除时，需要先用 `System.arraycopy` 把后半段引用整体后移或前移，代价是 O(n)，但搬移的是引用，速度很快。它的容量和实际元素个数是两回事：默认构造出来的空列表共享一个空数组，第一次 `add` 时才分配默认容量 10；容量不够时按大约 1.5 倍增长，源码里的表达式是 `oldCapacity + (oldCapacity >> 1)`。如果已知数据量，直接传入初始容量可以省掉多次数组复制。

LinkedList 底层是双向链表，每个元素包装成 `Node`，里面除了数据还有 `prev` 和 `next` 两个引用。按位置操作时，它不会从头遍历到底，而是比较下标和 `size/2`，从近的一端开始找，但平均仍是 O(n)。真正 O(1) 的是已经持有节点位置的场景，例如迭代器的 `add`/`remove`，或者直接在头尾操作。每个节点都额外带一个对象头加两个引用，数据量大时内存开销明显高于 ArrayList，节点在堆上分散分配，CPU 缓存命中率也差。

```java
// 本地示例：比较中间插入的耗时，多跑几轮取平均更有意义
List<Integer> array = new ArrayList<>(20000);
List<Integer> linked = new LinkedList<>();
for (int i = 0; i < 10000; i++) {
    array.add(i);
    linked.add(i);
}
long t1 = System.nanoTime();
array.add(5000, -1);   // System.arraycopy 搬移后半段引用
long t2 = System.nanoTime();
linked.add(5000, -1);  // 先 node(5000) 遍历定位，再修改前后指针
long t3 = System.nanoTime();
System.out.println("ArrayList: " + (t2 - t1) + "ns");
System.out.println("LinkedList: " + (t3 - t2) + "ns");
```

## 比复杂度表更重要的几个细节

第一是遍历方式。对 LinkedList 使用 `for (int i = 0; i < list.size(); i++) list.get(i)` 是最常见的性能杀手，每次 `get` 都要重新走链表，整体退化成 O(n²)。换成增强 for 或迭代器后，元素是顺着指针走一遍，差别会非常明显。同理，`Collections.binarySearch` 会检查 `RandomAccess` 标记接口，LinkedList 没有实现它，二分前可能会先换一种遍历策略。

第二是视图和固定长度列表。`list.subList(from, to)` 返回的不是副本，而是原列表的一个视图，修改视图会反映到原列表；原列表结构一变，视图再访问会抛出 `ConcurrentModificationException`。另外 `ArrayList.SubList` 持有原列表的引用，如果只保留子列表而丢掉原列表，大数组也不会被回收，必要时用 `new ArrayList<>(subList)` 拷一份。`Arrays.asList(...)` 返回的是底层数组支撑的固定长度列表，`set` 可以，`add`/`remove` 会抛 `UnsupportedOperationException`。

第三是迭代时的 fail-fast。两个类都维护 `modCount`，迭代过程中如果直接调用列表的 `add`/`remove` 而不是迭代器自身的方法，下一次 `next` 就会检测到不一致并快速失败。更应该避免多个线程同时改同一个非线程安全列表；只读共享可以包一层 `Collections.unmodifiableList`，写读并发则考虑 `CopyOnWriteArrayList`。

第四是把 LinkedList 当队列用并不划算。它确实实现了 `Deque`，头尾进出都是 O(1)，但每次入队都要 new 一个 Node；JDK 里的 `ArrayDeque` 用循环数组实现，通常更省内存也更快。老的 `Stack` 类继承 Vector，也是同步的，新代码里用 `ArrayDeque` 更合适。

## 选型建议与坑点

| 场景 | 推荐 | 原因 |
| --- | --- | --- |
| 按下标访问、查询结果、读多写少 | ArrayList | 连续内存，缓存友好，随机访问快 |
| 数据量已知或可预估 | 指定初始容量的 ArrayList | 避免扩容时的复制和旧数组垃圾 |
| 头尾频繁进出、栈或队列 | ArrayDeque | 无节点对象开销，O(1) 双向操作 |
| 迭代过程中需要就地插入删除 | LinkedList 或 ListIterator | 迭代器持有位置，局部改指针即可 |
| 并发读多写少 | CopyOnWriteArrayList | 写时复制，读不加锁 |

回到业务代码，绝大多数列表的用途都是“装一批查询结果然后遍历或按下标取”，ArrayList 是默认答案。真要频繁在中间插入删除，通常说明数据结构选错了：需要按 key 快速查找应考虑 `HashMap`，需要保持插入顺序又要快速访问可用 `LinkedHashMap`，需要有序集合则看 `TreeSet`。与其在链表里按位置找半天，不如换一个更合适的结构。

另外两个容易踩的点：ArrayList 扩容会创建新数组并复制，极端情况下内存里短暂同时存在新旧两份大数组，批量构建时最好预估容量；`clone()` 在 ArrayList 上是浅拷贝，里面的元素对象并不会复制，修改元素属性两边都会变。这些细节看源码比背结论可靠得多。
