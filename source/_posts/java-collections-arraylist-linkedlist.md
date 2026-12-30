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

ArrayList 和 LinkedList 都实现了 `List`，一个保存连续的引用数组，一个使用双向链表。“中间插入删除多就选链表”漏掉了定位成本：拿到的是下标时，仍需从端点走到目标节点。集合选择应当把访问方式、元素生命周期和修改边界一起看，复杂度表只能解释其中一部分。

<!-- more -->

## 数组与链表保存的到底是什么

ArrayList 内部维护 `Object[] elementData`。连续存放的是对象引用，元素对象本身仍可分散在堆中。`get(i)` 校验下标后读取引用槽，时间复杂度为常数；中间增删需要通过 `System.arraycopy` 搬移后半段引用，成本随位置变化，末尾追加通常不搬移已有元素。

容量与元素个数互相独立。Java 8 的无参构造共享空数组，第一次添加才分配默认容量十；指定初始容量零的构造路径与无参构造不同。容量不够时按原容量加其一半增长，再保证新容量能容纳本次请求。一次批量加入很多元素时，实际容量不必刚好是原来的一点五倍。

扩容会短暂同时持有新旧数组。预估结果条数后指定初始容量，可以减少复制和分配峰值；过度预分配又会留下长期不用的引用槽。删除元素会清空腾出的引用，但不会自动缩容，空列表也可能继续占着一个很大的数组。

LinkedList 为每个元素创建一个包含 `item`、`next`、`prev` 的节点。按位置操作会比较下标与列表长度的一半，从较近的一端出发，平均定位成本仍是线性的。头尾操作和已定位的迭代器修改才不需要重新遍历。

节点带来对象头、引用和对齐开销，也增加垃圾收集器扫描对象的数量。压缩指针下的节点常见为二十四字节，但对象布局受虚拟机参数影响，不宜当成跨环境常量。链表逐个追指针，引用数组则更容易利用缓存局部性；两者的空间差距不能只按元素数估算。

## 下标遍历为什么会重复定位

### 访问次数与实际工作量

对链表执行下标循环时，每次 `get` 都从头或尾重新定位，循环整体呈平方增长。增强循环使用迭代器沿 `next` 前进，遍历成本为线性。数组列表的两种遍历都为线性，选增强循环主要是为了表达顺序访问和避免绑定具体实现。

两万个元素的链表，按其双端定位算法计算，下标遍历需要九千九百九十九万次节点跳转，迭代器只沿链走一遍。这个数量来自算法推导，不是运行时间测量。短程序的单次耗时还受预热、装箱、垃圾收集和系统调度影响，不能据此给出通用的性能倍数。

`Collections.binarySearch` 也会区分是否实现 `RandomAccess`。链表不适合反复随机读取；把二分查找写成多次下标访问，并不能让定位过程变成对数成本。输入已排序且需要大量查询时，可先复制到数组列表，再摊销一次复制成本。

### 可复现的遍历与视图实验

把完整程序保存为 `ListProbe.java`，使用 JDK 8 编译运行。实验只检查结果与异常语义，没有计时，也没有模拟对象布局。

```java
import java.util.ArrayList;
import java.util.Arrays;
import java.util.ConcurrentModificationException;
import java.util.LinkedList;
import java.util.List;
import java.util.ListIterator;

public class ListProbe {
    public static void main(String[] args) {
        List<Integer> linked = new LinkedList<>();
        for (int i = 0; i < 20000; i++) linked.add(i);
        long indexed = 0;
        long iterative = 0;
        for (int i = 0; i < linked.size(); i++) indexed += linked.get(i);
        for (Integer value : linked) iterative += value;
        System.out.println("indexed=" + indexed + " iterator=" + iterative);

        List<Integer> all = new ArrayList<>(Arrays.asList(1, 2, 3, 4, 5));
        List<Integer> view = all.subList(1, 4);
        view.set(0, 20);
        List<Integer> copy = new ArrayList<>(view);
        all.add(6);
        System.out.println("all=" + all + " copy=" + copy);
        try {
            view.size();
            throw new AssertionError("view should be invalid");
        } catch (ConcurrentModificationException expected) {
            System.out.println("view=ConcurrentModificationException");
        }

        ListIterator<Integer> cursor = linked.listIterator();
        cursor.next();
        cursor.remove();
        cursor.add(-1);
        System.out.println("first=" + linked.get(0) + " size=" + linked.size());
        try {
            Arrays.asList(1, 2).add(3);
            throw new AssertionError("fixed-size list should reject add");
        } catch (UnsupportedOperationException expected) {
            System.out.println("fixed=UnsupportedOperationException");
        }
    }
}
```

```bash
javac -encoding UTF-8 ListProbe.java
java ListProbe
```

本地 JDK 8 容器实际输出为：

```text
indexed=199990000 iterator=199990000
all=[1, 20, 3, 4, 5, 6] copy=[20, 3, 4]
view=ConcurrentModificationException
first=-1 size=20000
fixed=UnsupportedOperationException
```

## 视图、迭代器与共享边界

`subList` 返回视图，`set` 会修改原列表。独立复制后再对原列表执行结构修改，副本不受影响，视图却失去有效的结构关系。不要把“原列表修改会同步到视图”理解成任意增删都安全；父列表绕过视图修改结构后，继续使用视图的行为没有可靠保证。

视图还持有原列表。只保留很小的子区间，并不能释放背后的大数组。缓存或异步任务需要保留切片时，应当在明确的边界复制，而非让视图跨越原列表的生命周期。复制仍是浅拷贝，副本中的可变元素与原列表共享，修改元素字段不会被隔离。

两个实现通过修改计数进行快速失败检查。迭代器之外直接增删列表，常会在后续访问抛异常；快速失败只是尽力发现错误，既不提供同步，也不保证每次并发修改都被检测。捕获异常并重试可能重复执行已经处理过的元素，不能充当并发协议。

迭代中删除应使用迭代器的 `remove`，需要就地插入时使用 `ListIterator`。每次删除前必须有一次成功的 `next` 或 `previous`，连续删除会违反迭代器状态约束。多线程共享可变列表，应统一加锁并覆盖完整遍历，或在锁内制作快照后释放锁再处理。

## 按操作路径选择集合

| 操作路径 | 常用选择 | 需要确认的边界 |
| --- | --- | --- |
| 查询结果、顺序遍历、下标访问 | ArrayList | 批量大小及扩容峰值 |
| 已定位的迭代器反复局部修改 | LinkedList 或重新设计数据结构 | 定位成本是否已经支付 |
| 栈与双端队列 | ArrayDeque | 不支持 null，扩容仍会复制 |
| 多线程读多写少 | CopyOnWriteArrayList | 每次写入复制，迭代看到快照 |
| 只读共享结果 | 独立副本再包装只读视图 | 元素是否仍可变 |

只读包装不会冻结原列表。`Collections.unmodifiableList` 只限制经由包装对象的修改；原引用仍能写入时，读取方看到的数据仍会变化。需要稳定快照时先复制，再包装，并控制可变元素的所有权。

链表可以作为双端队列，但每次入队都创建节点。一般的栈和队列优先考虑循环数组。频繁中间修改若伴随按业务键查找，可以用映射结构保存定位信息；排序和范围查询需要有序结构，不必强行在两种列表之间选择。

## 容量管理与错误处理

`Arrays.asList` 是数组支撑的固定长度列表，可以替换元素，不能改变长度。基本类型数组不会自动拆成装箱元素，传入整型数组得到的是只包含该数组的列表。需要可变结果时显式构造 ArrayList，避免把固定长度视图传给会执行增删的方法。

`List<Integer>` 的 `remove(1)` 删除下标一，删除值一应传 `Integer.valueOf(1)`。这类重载错误不会抛异常，却会改错元素，测试要检查完整结果。下标访问前的边界检查也不能防住另一个线程同时删除，检查与访问必须属于同一个同步边界。

`trimToSize` 能减少闲置容量，却会再次复制，随后的追加又可能扩容。把它放在每次删除之后会制造分配抖动。面对大批量任务，优先限制单批规模、及时释放整个列表；遇到内存不足时，继续重试同样的分配通常只会扩大故障，恢复应从输入上限和持有关系入手。

同样是数组列表，末尾追加的摊销成本与一次触发扩容的成本不同。接口延迟很敏感时，不能只用摊销常数判断请求上限；可以按明确的最大批量分配，超过上限时分页或拒绝。链表避免整段扩容，却把每次添加变成节点分配，内存压力只是换了一种形态。

按值删除还需要先查找目标。数组列表随机读取快，不代表 `remove(Object)` 能跳过搜索；按索引删除则省去查找，却仍可能搬移后缀。循环从头删除大量元素会重复搬移，选择结构前应先确认操作究竟按键、按值还是按下标发生。

列表允许空元素时，遍历中的自动拆箱还可能抛空指针异常。实验使用非空整数并用长整型累加，只验证这组确定输入。实际批处理应规定空值策略和数值范围，避免数据校验失败被误诊成集合结构问题。

## 参考文档

- [ArrayList (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/ArrayList.html)
- [LinkedList (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/LinkedList.html)
- [ArrayDeque (Java Platform SE 8)](https://docs.oracle.com/javase/8/docs/api/java/util/ArrayDeque.html)
- [List Implementations (The Java Tutorials)](https://docs.oracle.com/javase/tutorial/collections/implementations/list.html)
- [Some Java List Benchmarks — Stuart Marks](https://stuartmarks.wordpress.com/2015/12/18/some-java-list-benchmarks/)
