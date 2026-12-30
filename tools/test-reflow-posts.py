import importlib.util
import pathlib
import re
import unittest

spec = importlib.util.spec_from_file_location('reflow', pathlib.Path(__file__).with_name('reflow-posts.py'))
reflow = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reflow)


class ReflowTests(unittest.TestCase):
    def test_split_at_sentences_preserving_text(self):
        original = ('中' * 90 + '。') * 5
        result = reflow.split_paragraph(original)
        self.assertEqual(re.sub(r'\s+', '', result), original)
        self.assertTrue(all(len(p) <= 220 for p in result.split('\n\n')))

    def test_do_not_split_inline_code(self):
        original = '中' * 100 + '，`' + '参' * 80 + '。代，码；' + '`，' + '文' * 100 + '。'
        result = reflow.split_paragraph(original)
        self.assertIn('`' + '参' * 80 + '。代，码；`', result)

    def test_clauses_when_one_sentence_is_too_long(self):
        original = '甲' * 120 + '，' + '乙' * 120 + '，' + '丙' * 120 + '。'
        result = reflow.split_paragraph(original).split('\n\n')
        self.assertGreater(len(result), 1)
        self.assertTrue(all(len(p) <= 300 for p in result))

    def test_preserve_fences_front_matter_references_tables_and_lists(self):
        prose = ('中' * 90 + '。') * 5
        preserved = '\n```python\nvalue = "' + '代' * 400 + '"\n```\n\n| 表 |\n| --- |\n| ' + '表' * 400 + ' |\n\n- ' + '列' * 400 + '\n'
        fm = '---\ntitle: "固定"\ndate: 2017-07-13 12:00:00\n---\n'
        refs = '\n## 参考文档\n\n- [来源](https://example.com/specific-page)\n'
        text = fm + '\n' + prose + '\n' + preserved + refs
        result, count = reflow.reflow_markdown(text)
        self.assertEqual(count, 1)
        self.assertTrue(result.startswith(fm))
        self.assertIn(preserved, result)
        self.assertTrue(result.endswith(refs))
        self.assertEqual(reflow.reflow_markdown(result)[1], 0)

    def test_keeps_a_250_character_sentence_complete(self):
        sentence = '甲' * 120 + '，' + '乙' * 120 + '。'
        result = reflow.split_paragraph(sentence + '丙' * 90 + '。')
        self.assertTrue(result.startswith(sentence + '\n\n'))
        self.assertNotIn('，\n\n', result)

    def test_adds_space_between_long_numbered_list_items(self):
        text = '---\ntitle: fixed\n---\n\n1. ' + '甲' * 140 + '\n2. ' + '乙' * 140 + '\n3. ' + '丙' * 140 + '\n'
        result, count = reflow.reflow_markdown(text)
        self.assertEqual(count, 1)
        self.assertIn('\n\n2. ', result)
        self.assertEqual(re.sub(r'\s+', '', result), re.sub(r'\s+', '', text))

    def test_does_not_create_a_mechanical_ordinal_opener(self):
        text = ('中' * 100 + '。') + '最后检查位点。' + ('文' * 100 + '。') * 3
        result = reflow.split_paragraph(text)
        self.assertNotRegex(result, r'\n\n最后')

    def test_keeps_no_delimiter_text_instead_of_cutting_words(self):
        text = '任' * 400
        self.assertEqual(reflow.split_paragraph(text), text)


if __name__ == '__main__':
    unittest.main()
