import importlib.util
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


prep = module('prep', ROOT / 'prepare-style-audit.py')
apply = module('apply', ROOT / 'apply-style-proposals.py')
TEXT = '''---
title: "测试"
date: 2020-01-01 12:00:00
---

这套流程非常清楚，`worker` 每次读取 128 字节，超时为 5ms，命中率为 90%。

<!-- more -->

## 请求边界

读取失败时返回错误。

```python
print(128)
```

## 参考文档

- [来源](https://example.com/specific-page)
'''


class ProposalTests(unittest.TestCase):
    def test_accepts_prose_edit_preserving_technical_material(self):
        changed = apply.replace_exact(TEXT, [{'old': '这套流程非常清楚，', 'new': '流程分为读取与校验，'}])
        apply.ensure_protected(prep.protected(TEXT), changed, prep)

    def test_rejects_nonunique_or_missing_replacements(self):
        with self.assertRaises(AssertionError):
            apply.replace_exact(TEXT, [{'old': '128', 'new': '256'}])
        with self.assertRaises(AssertionError):
            apply.replace_exact(TEXT, [{'old': '不存在', 'new': '另一句'}])

    def test_rejects_changed_code_metadata_references_and_inline_code(self):
        for old, new in [('print(128)', 'print(256)'), ('title: "测试"', 'title: "改名"'),
                         ('specific-page', 'different-page'), ('`worker`', '`executor`')]:
            with self.subTest(old=old):
                changed = TEXT.replace(old, new)
                with self.assertRaises(AssertionError):
                    apply.ensure_protected(prep.protected(TEXT), changed, prep)

    def test_rejects_numeric_unit_or_percentage_changes(self):
        for old, new in [('128 字节', '256 字节'), ('5ms', '5s'), ('90%', '90')]:
            with self.subTest(old=old):
                with self.assertRaises(AssertionError):
                    apply.ensure_protected(prep.protected(TEXT), TEXT.replace(old, new), prep)

    def test_accepts_nonnumeric_spacing_changes(self):
        apply.ensure_protected(prep.protected(TEXT), TEXT.replace('128 字节', '128字节'), prep)

    def test_rejects_removed_excerpt_marker(self):
        with self.assertRaises(AssertionError):
            apply.ensure_protected(prep.protected(TEXT), TEXT.replace('<!-- more -->', ''), prep)

    def test_only_approved_inline_removal_is_accepted(self):
        original = prep.protected(TEXT)
        expected = apply.expected_with_inline_removals(original, ['`worker`'])
        apply.ensure_protected(expected, TEXT.replace('`worker`', '工作线程'), prep)
        self.assertEqual(original['inline_code'], ['`worker`'])
        for changed in [TEXT.replace('`worker`', '`executor`'),
                        TEXT.replace('`worker`', '工作线程').replace('128 字节', '256 字节'),
                        TEXT.replace('`worker`', '工作线程').replace('print(128)', 'print(256)')]:
            with self.assertRaises(AssertionError):
                apply.ensure_protected(expected, changed, prep)

    def test_invalid_inline_removal_is_rejected(self):
        for tokens in [['worker'], ['`missing`'], ['`worker`', '`worker`']]:
            with self.assertRaises(AssertionError):
                apply.expected_with_inline_removals(prep.protected(TEXT), tokens)


if __name__ == '__main__':
    unittest.main()
