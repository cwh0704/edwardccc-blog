#!/usr/bin/env python3
"""Compare published article text and assets with this checkout's generated site."""
import argparse
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
import re
from concurrent.futures import ThreadPoolExecutor
from urllib.error import URLError
from urllib.parse import urlsplit, urljoin
from urllib.request import HTTPRedirectHandler, Request, build_opener

ROOT = Path(__file__).resolve().parent.parent
VOID_TAGS = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
             'meta', 'param', 'source', 'track', 'wbr'}


class ArticleParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.article_depth = None
        self.content_depth = None
        self.complete = False
        self.parts = []
        self.title = []
        self.images = []
        self.links = []
        self.diagrams = 0

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        classes = (values.get('class') or '').split()
        depth = len(self.stack) + 1
        if tag == 'article' and 'article' in classes and self.article_depth is None:
            self.article_depth = depth
        if (tag == 'div' and 'content' in classes and self.article_depth is not None
                and self.content_depth is None and not self.complete):
            self.content_depth = depth
        if self.content_depth is not None:
            if tag == 'img':
                self.images.append([values.get('src', ''), values.get('alt', '')])
            if tag == 'a':
                self.links.append(values.get('href', ''))
            if tag == 'figure' and 'article-diagram' in classes:
                self.diagrams += 1
        if tag not in VOID_TAGS:
            self.stack.append(tag)

    def handle_endtag(self, tag):
        if tag not in self.stack:
            return
        index = len(self.stack) - 1 - self.stack[::-1].index(tag)
        if self.content_depth is not None and index + 1 <= self.content_depth:
            self.complete = index + 1 == self.content_depth and tag == 'div'
            self.content_depth = None
        if self.article_depth is not None and index + 1 <= self.article_depth:
            self.article_depth = None
        del self.stack[index:]

    def handle_data(self, data):
        if 'title' in self.stack:
            self.title.append(data)
        if self.content_depth is not None and not {'script', 'style'}.intersection(self.stack):
            self.parts.append(data)

    def result(self):
        text = re.sub(r'\s+', '', ''.join(self.parts))
        title = ' '.join(''.join(self.title).split())
        if not self.complete or not title or len(text) < 20:
            raise ValueError('Missing, incomplete or empty article content')
        return {'title': title, 'text': text, 'images': self.images,
                'links': self.links, 'diagrams': self.diagrams}


def extract(html):
    parser = ArticleParser()
    parser.feed(html)
    parser.close()
    return parser.result()


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                    separators=(',', ':')).encode()).hexdigest()


def origin(value):
    url = urlsplit(value)
    return url.scheme, url.netloc.lower()


class SameOriginRedirect(HTTPRedirectHandler):
    def __init__(self, base):
        super().__init__()
        self.allowed = origin(base)

    def redirect_request(self, request, fp, code, message, headers, newurl):
        destination = urljoin(request.full_url, newurl)
        url = urlsplit(destination)
        if origin(destination) != self.allowed or url.username or url.password:
            raise URLError('Redirect outside the selected site was blocked')
        return super().redirect_request(request, fp, code, message, headers, destination)


def posts():
    result = []
    for source in sorted((ROOT / 'source/_posts').glob('*.md')):
        match = re.search(r'^date:\s*(\d{4})-(\d{2})-(\d{2})', source.read_text(), re.M)
        if not match:
            raise ValueError('Missing article date: ' + source.name)
        route = '/' + '/'.join(match.groups()) + '/' + source.stem + '/'
        file = ROOT / 'public' / route.lstrip('/') / 'index.html'
        signature = extract(file.read_text(encoding='utf-8'))
        result.append({'slug': source.stem, 'route': route,
                       'expected_sha256': digest(signature), 'diagrams': signature['diagrams']})
    if len(result) != 204:
        raise ValueError('Expected all 204 current articles')
    return result


def fetch_and_compare(post, base, timeout):
    row = dict(post)
    try:
        request = Request(base + post['route'], headers={
            'User-Agent': 'StaticSiteVerifier/1.0', 'Accept-Encoding': 'identity',
            'Cache-Control': 'no-cache'})
        with build_opener(SameOriginRedirect(base)).open(request, timeout=timeout) as response:
            row['http_status'] = response.status
            payload = response.read(10_000_001)
        if row['http_status'] != 200 or len(payload) > 10_000_000:
            raise ValueError('Unexpected HTTP status or oversized response')
        actual = extract(payload.decode('utf-8'))
        row['actual_sha256'] = digest(actual)
        row['matched'] = row['actual_sha256'] == post['expected_sha256']
        if not row['matched']:
            row['error'] = 'Normalized article text, title, links or assets differ from local build'
    except Exception as error:
        row['matched'] = False
        row['error'] = str(error)
    return row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base-url', help='HTTPS site origin, without a path or credentials')
    parser.add_argument('--local-only', action='store_true', help='Validate local extraction without network requests')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--timeout', type=int, default=30)
    args = parser.parse_args()
    if args.local_only == bool(args.base_url):
        parser.error('Choose either --local-only or --base-url')
    base = ''
    if args.base_url:
        url = urlsplit(args.base_url)
        if (url.scheme != 'https' or not url.netloc or url.username or url.password
                or url.path not in ('', '/') or url.query or url.fragment):
            parser.error('Use a plain HTTPS origin without credentials, path or query')
        base = url.scheme + '://' + url.netloc
    expected = posts()
    if args.local_only:
        rows = [{**post, 'matched': True} for post in expected]
    else:
        # Four concurrent read-only requests keep the verification bounded.
        with ThreadPoolExecutor(max_workers=4) as pool:
            rows = list(pool.map(lambda post: fetch_and_compare(post, base, args.timeout), expected))
    failures = [row for row in rows if not row['matched']]
    report = {'mode': 'local' if args.local_only else 'online', 'base': base,
              'checked_articles': len(rows), 'matched_articles': len(rows) - len(failures),
              'diagrams': sum(row['diagrams'] for row in expected), 'failures': failures,
              'scope': 'Normalized article text, title, links, images and diagram count; no article commands executed',
              'results': rows}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({key: value for key, value in report.items() if key != 'results'},
                     ensure_ascii=False, indent=2))
    raise SystemExit(bool(failures))


if __name__ == '__main__':
    main()
