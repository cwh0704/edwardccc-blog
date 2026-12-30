import importlib.util
from pathlib import Path
import unittest
from urllib.error import URLError
from urllib.request import Request

spec = importlib.util.spec_from_file_location('online', Path(__file__).with_name('check-online-content.py'))
online = importlib.util.module_from_spec(spec)
spec.loader.exec_module(online)

HTML = '''<html><head><title>文章标题</title></head><body>
<header>导航文字</header><article class="card-content article">
<h1>页头不属于正文</h1><div class="content">
<p>正文包含可核对的机制、边界和测试结果。A &amp; B。</p>
<a href="/reference/">引用</a><img src="/image.svg" alt="完整图片">
<figure class="article-diagram"><pre>flowchart LR</pre></figure>
</div><div class="content">不应捕获第二块</div></article>
<footer>变化的页脚</footer></body></html>'''


class OnlineContentTests(unittest.TestCase):
    def test_extracts_only_first_article_content(self):
        result = online.extract(HTML)
        self.assertNotIn('导航', result['text'])
        self.assertNotIn('页头', result['text'])
        self.assertNotIn('第二块', result['text'])
        self.assertNotIn('页脚', result['text'])
        self.assertEqual(result['title'], '文章标题')
        self.assertEqual(result['diagrams'], 1)
        self.assertEqual(result['images'], [['/image.svg', '完整图片']])

    def test_normalizes_whitespace_and_entities(self):
        changed = HTML.replace('A &amp; B。', 'A&#38;B。').replace('<p>', '<p> \n')
        self.assertEqual(online.digest(online.extract(HTML)), online.digest(online.extract(changed)))

    def test_changes_to_text_links_images_and_diagrams_are_visible(self):
        original = online.digest(online.extract(HTML))
        for old, new in [('机制', '另一个机制'), ('/reference/', '/other/'),
                         ('/image.svg', '/other.svg'), ('article-diagram', 'ordinary-figure'),
                         ('文章标题', '另一标题')]:
            with self.subTest(old=old):
                self.assertNotEqual(original, online.digest(online.extract(HTML.replace(old, new))))

    def test_missing_or_empty_article_is_rejected(self):
        for value in ['<title>错误页</title><p>不是文章</p>',
                      '<title>空文章</title><article class="article"><div class="content"></div></article>']:
            with self.assertRaises(ValueError):
                online.extract(value)

    def test_incomplete_content_is_rejected(self):
        with self.assertRaises(ValueError):
            online.extract('<title>截断页</title><article class="article"><div class="content"><p>这里的正文虽然足够长，但是响应在结束标签之前被截断。')

    def test_cross_origin_or_credentialed_redirect_is_blocked(self):
        handler = online.SameOriginRedirect('https://example.com')
        request = Request('https://example.com/article/')
        for target in ['https://other.example/article/', 'http://example.com/article/',
                       'https://user:password@example.com/article/']:
            with self.assertRaises(URLError):
                handler.redirect_request(request, None, 302, 'Found', {}, target)
        redirected = handler.redirect_request(request, None, 302, 'Found', {}, '/next/')
        self.assertEqual(redirected.full_url, 'https://example.com/next/')


if __name__ == '__main__':
    unittest.main()
