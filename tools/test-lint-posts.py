import importlib.util
import pathlib
import re
import unittest

spec = importlib.util.spec_from_file_location('lint_posts', pathlib.Path(__file__).with_name('lint-posts.py'))
lint = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lint)


class LintTests(unittest.TestCase):
    def test_ascii_schematics_are_forbidden(self):
        self.assertTrue(lint.is_ascii_diagram('text', '+-------+\n| Agent |\n+-------+\n  |\n  v\nServer'))
        self.assertTrue(lint.is_ascii_diagram('text', '[普通向量 RAG]\n文档 -> 分块 -> 索引'))
        self.assertTrue(lint.is_ascii_diagram('text', 'PVC Created\n  ├─1. 调度器选定节点'))

    def test_terminal_tables_trees_and_error_locations_are_preserved(self):
        self.assertFalse(lint.is_ascii_diagram('text', '+-----+-----+\n| a | b |\n+-----+-----+'))
        self.assertFalse(lint.is_ascii_diagram('text', '┌─table─┬─size─┐\n│ A │ 2 │\n└────┴────┘'))
        self.assertFalse(lint.is_ascii_diagram('text', 'appendonlydir/\n├── manifest\n└── base.rdb'))
        self.assertFalse(lint.is_ascii_diagram('text', 'error: future cannot be sent\n  --> main.rs:9:5'))
        self.assertFalse(lint.is_ascii_diagram('xml', '<!-- comment -->\n<bean id="x"/>'))

    def test_mermaid_is_not_mistaken_for_ascii(self):
        self.assertFalse(lint.is_ascii_diagram('mermaid', 'flowchart TD\nA --> B'))

    def test_pronoun_quotas_match_writing_standards(self):
        quotas = {label: quota for _, label, quota in lint.WARN_STYLE}
        self.assertEqual(quotas['我'], 1)
        self.assertEqual(quotas['你'], 3)

    def test_technical_ordinals_are_not_template_openers(self):
        pattern = next(pattern for pattern, label in lint.HARD_STYLE if label == '段首机械序数')
        self.assertIsNone(re.search(pattern, '第三方推送需要权限控制。'))
        self.assertIsNone(re.search(pattern, '第二次删除需要持久化调度。'))
        self.assertIsNotNone(re.search(pattern, '其次，添加一个组件。'))


if __name__ == '__main__':
    unittest.main()
