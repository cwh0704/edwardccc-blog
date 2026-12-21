---
title: "Java 集合框架入门：ArrayList 与 LinkedList 该怎么选"
date: 2017-07-13 12:44:00
description: "从数组与双向链表的底层实现出发，对比 ArrayList 和 LinkedList 的随机访问、插入删除、扩容与内存开销，说明遍历方式、视图和迭代器等容易出错的用法，并给出实际选型建议。"
categories:
  - 后端开发
tags:
  - Java
  - 集合
cover: /img/covers/java-collections-arraylist-linkedlist.svg
---

ArrayList 和 LinkedList 都实现了 `List`，一个基于连续数组，一个基于双向链表。只背复杂度表很容易得出“频繁在中间插入删除就用 LinkedList”的结论，实际跑起来往往相反：几万个元素的列表中间反复插入，LinkedList 经常比 ArrayList 还慢。差距来自缓存局部性、节点对象开销和遍历方式，O(1) 和 O(n) 只是其中一部分。选型之前先把两者的底层结构看清楚。

<!-- more -->

## 底层结构决定了大部分行为

ArrayList 内部维护一个 `Object[] elementData`，元素在内存中连续存放，按下标读取只需做一次偏移计算，所以 `get(i)` 是 O(1)。在中间插入或删除时，需要调用 `System.arraycopy` 把后半段引用整体后移或前移，复杂度 O(n)，但搬移的是引用而不是对象本身，实际速度并不慢。容量和元素个数是两回事：Java 8 中无参构造创建的列表共享一个空数组，第一次 `add` 时才分配默认容量 10；容量不够时按 `oldCapacity + (oldCapacity >> 1)`，也就是大约 1.5 倍增长。已知数据量时传入初始容量，可以省掉多次扩容复制，也避免新旧两个数组短暂同时存在。

LinkedList 底层是双向链表，每个元素包装成 `Node`，包含 `item`、`next`、`prev` 三个引用。按位置 `add`/`get`/`remove` 时，它会比较下标和 `size / 2`，从近的一端开始走，但平均仍是 O(n)。能稳定做到 O(1) 的只有已经持有节点位置的场景，例如迭代器的 `remove`/`add`，以及在头尾操作。开启压缩指针的 64 位 JVM 上，一个 Node 通常需要 24 字节（对象头 12 字节加三个引用各 4 字节），同样一万个元素，LinkedList 的额外对象和引用开销远高于 ArrayList 里每元素 4 字节的引用槽；节点在堆上分散分配，遍历时缓存命中率也差。

```java
List<Integer> linked = new LinkedList<>();
for (int i = 0; i < 20000; i++) {
    linked.add(i);
}

long sum = 0;
long start = System.nanoTime();
for (int i = 0; i < linked.size(); i++) {
    sum += linked.get(i);      // 每次 get 都从链表头或尾重新走 i 步，整体 O(n²)
}
long indexed = System.nanoTime() - start;

start = System.nanoTime();
for (Integer value : linked) { // 增强 for 底层用迭代器，顺着 next 走一遍 O(n)
    sum += value;
}
long iterative = System.nanoTime() - start;
System.out.println("indexed=" + indexed + "ns, iterator=" + iterative + "ns, sum=" + sum);
```

## 复杂度表之外的细节

`LinkedList` 用 `for (int i = 0; i < list.size(); i++) list.get(i)` 遍历是最常见的性能陷阱，数据量一大差别非常明显。`Collections.binarySearch` 也会看 `RandomAccess` 标记：列表实现了该接口，或者元素数量少于 5000 时，用下标二分；否则改用 `ListIterator` 逐个移动，LinkedList 没有实现 `RandomAccess`，数据量大时二分查找并不划算。

`subList(from, to)` 返回的是原列表的视图，不是副本，修改视图会同步反映到原列表，反之亦然。原列表发生结构修改后，视图再访问会抛 `ConcurrentModificationException`。另外 `ArrayList.SubList` 持有原列表的引用，如果只保留子列表而丢掉原列表，背后的大数组也不会被回收；需要独立数据时用 `new ArrayList<>(subList)` 立即拷贝。`Arrays.asList(...)` 返回的是底层数组支撑的固定长度列表，`set` 可以，`add`/`remove` 会抛 `UnsupportedOperationException`；传入基本类型数组时还会得到只有单个元素的 `List<int[]>`，因为不会自动装箱成 `List<Integer>`。

```java
List<Integer> all = new ArrayList<>(Arrays.asList(1, 2, 3, 4, 5));
List<Integer> view = all.subList(1, 4);    // 视图，与原列表共享底层数组
view.set(0, 20);                           // all 变成 [1, 20, 3, 4, 5]
List<Integer> copy = new ArrayList<>(view); // 要脱离原列表时先拷贝
all.add(6);                                 // 原列表结构修改后，view 再访问会抛异常
```

两个类都维护 `modCount` 做 fail-fast 检查：迭代过程中直接调用列表的 `add`/`remove`，下一次 `next()` 会检测到不一致并抛 `ConcurrentModificationException`，应改用迭代器的 `remove()`、`list.removeIf(...)` 或者先收集再批量删除。多线程同时修改非线程安全列表同样会出现问题；只读共享可以包一层 `Collections.unmodifiableList`，读多写少可考虑 `CopyOnWriteArrayList`。

`LinkedList` 实现了 `Deque`，头尾进出都是 O(1)，但每次入队都要创建 Node。JDK 的 `ArrayDeque` 用循环数组实现，不支持 null 元素，内存占用和访问速度通常更优，适合做栈或队列；老代码里的 `Stack` 继承 `Vector`，所有方法都带同步，新代码一般不再选用。

## 选型与几个容易写错的用法

| 场景 | 推荐 | 说明 |
| --- | --- | --- |
| 下标访问、查询结果、读多写少 | ArrayList | 连续内存、随机访问快、缓存友好 |
| 数据量已知或可预估 | 指定初始容量的 ArrayList | 避免多次扩容复制和旧数组垃圾 |
| 头尾频繁进出、栈或队列 | ArrayDeque | 循环数组无节点对象开销，双向操作 O(1) |
| 迭代中就地插入删除 | 迭代器或 ListIterator | 只改局部指针或做局部搬移，避免从头定位 |
| 并发读多写少 | CopyOnWriteArrayList | 写时复制，读操作不加锁，写开销大 |

绝大多数业务场景里，列表的用途就是装一批查询结果再遍历或按下标取，ArrayList 是默认选择。如果代码里真的需要频繁在中间插入删除，往往说明数据结构选得不对：按 key 查找可以用 `HashMap`，既保持插入顺序又要快速查找可以用 `LinkedHashMap`，需要排序或范围查询看 `TreeSet`。还有几个容易写错的用法：`List<Integer>` 上 `remove(1)` 按索引删除，想删除值为 1 的元素要写 `remove(Integer.valueOf(1))`；`clone()` 是浅拷贝，元素对象不会复制；`trimToSize()` 可以释放多余容量，但频繁调用反而会带来复制开销。

## 参考文档

- [ArrayList (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/ArrayList.html)
- [LinkedList (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/LinkedList.html)
- [ArrayDeque (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/ArrayDeque.html)
- [List Implementations (The Java Tutorials)](https://docs.oracle.com/javase/tutorial/collections/implementations/list.html)
- [Some Java List Benchmarks — Stuart Marks](https://stuartmarks.wordpress.com/2015/12/18/some-java-list-benchmarks/)
