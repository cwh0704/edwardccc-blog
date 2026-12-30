#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Post quality, style, structure, and red-line linter for edwardccc blog.

Usage:
  python3 tools/lint-posts.py                         # audit all posts
  python3 tools/lint-posts.py source/_posts/foo.md    # audit specific post(s)
  python3 tools/lint-posts.py --strict-quality ...    # also enforce P2 metrics on target files
"""
import argparse
import collections
import hashlib
import json
import pathlib
import re
import sys
import urllib.parse

ROOT = pathlib.Path(__file__).resolve().parent.parent
POSTS_DIR = ROOT / 'source' / '_posts'
COVERS_DIR = ROOT / 'source' / 'img' / 'covers'

HARD_STYLE = [
    (r'不是[^。；\n]{0,30}而是', '不是…而是'),
    (r'并非[^。；\n]{0,30}而是', '并非…而是'),
    (r'与其[^。；\n]{0,20}不如', '与其…不如'),
    (r'真正的[^，。；\n]{0,15}(?:是|在于)', '真正的…是/在于'),
    (r'(?:价值|意义)在于', '价值/意义在于'),
    (r'(?:核心|关键)在于', '核心/关键在于'),
    (r'说到底|归根结底', '说到底/归根结底'),
    (r'综上所述|总而言之|总的来说|由此可见|不难发现|不难看出|值得注意的是|需要注意的是|值得一提的是|换句话说|也就是说|简而言之|简单来说', '模板连接词'),
    (r'一句话', '一句话'),
    (r'这说明|这意味着', '这说明/这意味着'),
    (r'(?m)^\s*(?:首先|其次|再次|最后|第[一二三](?![次方])|其一|其二)[，、,]?', '段首机械序数'),
    (r'一方面|另一方面', '一方面/另一方面'),
    (r'(?m)如下[：:]|示例如下|示例代码如下|^下面(?:先|从|给|是|看|来|这)', '下面/如下提示语'),
    (r'我们来看|下面我们|接下来我们|让我们', '教学口吻我们'),
    (r'你会发现|你可以看到|你可能会问', '你会发现类'),
    (r'——|！', '破折号/感叹号'),
    (r'利器|神器|全家桶|三件套|赋能|抓手|闭环|无缝|极致|碾压|干货|划重点|敲黑板|必备', '营销词'),
    (r'(?m)^\s*#{1,6}\s.*(?:小结|总结)\s*$', '小结/总结标题'),
]

WARN_STYLE = [
    (r'而不是', '而不是', 2),
    (r'其实', '其实', 1),
    (r'下面|如下|(?<!所)以下(?![游])', '下面/如下/以下', 1),
    (r'值得', '值得', 3),
    (r'生态', '生态', 2),
    (r'落地', '落地', 2),
    (r'坑', '坑', 4),
    (r'本质上', '本质上', 1),
    (r'这就是', '这就是', 1),
    (r'记住|要记住', '记住', 2),
    (r'一定要|(?<!业)务必', '一定要/务必', 2),
    (r'？', '问号', 2),
    (r'(?<!自)我(?!们|国)', '我', 1),
    (r'你', '你', 3),
]

BANNED_WORDS = re.compile(r'科拓|Keytop|Ruijie|锐捷|城市级物联感知|集团停车经营决策', re.I)
ATTRIBUTION_RE = re.compile(r'官方文档(?:指出|提到|说)|某博客(?:指出|提到|说)|本文参考了|参考资料[：:]|延伸阅读[：:]|原文链接[：:]|转载自')
HINDSIGHT_RE = re.compile(r'在当时的|当时还是|当时提供|当时默认|当时并不|当时规范|站在\s*20\d\d\s*年|20\d\d\s*年前后|到了\s*20\d\d\s*年')
STRAY_HTML_COMMENT_RE = re.compile(r'<!--(?!\s*more\s*-->).*?-->', re.S)
PLACEHOLDER_CODE_RE = re.compile(r'\b(TODO|FIXME|pass\s*#|省略|此处略)\b|^\s*\.\.\.\s*$', re.M)
REF_LINE_RE = re.compile(r'^\s*-\s+\[([^\]]+)\]\((https?://[^)\s]+)\)\s*$')
IMAGE_RE = re.compile(r'!\[([^\]]*)\]\(([^\s)]+)(?:\s+[\"\'][^)]*[\"\'])?\)')
IMAGE_SOURCES_PATH = ROOT / 'source' / 'img' / 'article-sources.json'


def is_ascii_diagram(lang: str, code: str) -> bool:
    if lang.strip().lower() not in ('', 'text', 'plaintext', 'ascii'):
        return False
    first = code.lstrip().split('\n', 1)[0]
    # Preserve real terminal tables, compiler locations and filesystem trees.
    if first.startswith(('error:', '$ ', '┌─')) or (re.fullmatch(r'\+[-+]+\+', first) and first.count('+') >= 3):
        return False
    return bool(re.search(r'\+[-]{3,}|\s[-─]{2,}>\s|[├└]─>|(?:^|\n)\s*[├└]─\s*(?:\d+[.]|原子|当前快照|static field)|^\[普通向量 RAG\]|^未分片', code))


def check_url_specificity(url: str):
    p = urllib.parse.urlparse(url)
    host = p.netloc.lower()
    path = p.path.rstrip('/')
    if not path or path in ('', '/index.html', '/index.htm', '/docs', '/doc', '/blog', '/guide', '/reference'):
        return 'homepage/index URL'
    if re.fullmatch(r'/(?:en|zh|zh-cn|docs|doc|v?\d+(?:\.\d+)*|latest|stable)(?:/(?:en|latest|stable|docs|reference))?', path, re.I):
        return 'doc landing/version root URL'
    if host == 'github.com':
        segs = [s for s in path.split('/') if s]
        if len(segs) <= 2 or (len(segs) == 3 and segs[2] in ('issues', 'pulls', 'releases', 'discussions', 'wiki')):
            return 'github repo/list page'
    if re.search(r'/(?:tags?|categories|category|search|author|authors|page/\d+)$', path, re.I):
        return 'listing/tag/search page'
    return None


def parse_post(path: pathlib.Path):
    txt = path.read_text(encoding='utf-8')
    parts = txt.split('---', 2)
    if len(parts) < 3:
        return None, None, None, ['missing front matter delimiters']
    fm_raw, body = parts[1], parts[2]
    fm = {}
    for key in ('title', 'date', 'description', 'cover'):
        m = re.search(rf'^{key}:\s*"?(.*?)"?\s*$', fm_raw, re.M)
        fm[key] = m.group(1).strip() if m else ''
    fm['has_updated'] = bool(re.search(r'^updated:', fm_raw, re.M))
    fm['has_categories'] = bool(re.search(r'^categories:\s*\n\s*-\s+\S', fm_raw, re.M))
    fm['has_tags'] = bool(re.search(r'^tags:\s*\n\s*-\s+\S', fm_raw, re.M))
    return fm, body, fm_raw, []


def strip_fenced(text: str) -> str:
    return re.sub(r'^```[^\n]*\n.*?^```\s*$', '', text, flags=re.S | re.M)


def audit_post(path: pathlib.Path, strict_quality: bool = False):
    errs, warns, info = [], [], []
    fm, body, _, parse_errs = parse_post(path)
    if parse_errs:
        return parse_errs, warns, info, {}

    # 1. Front matter & cover
    for req in ('title', 'date', 'description', 'cover'):
        if not fm[req]:
            errs.append(f'missing front matter field: {req}')
    if not fm['has_categories']:
        errs.append('missing categories')
    if not fm['has_tags']:
        errs.append('missing tags')
    if fm['has_updated']:
        errs.append('disallowed updated field in front matter')
    dlen = len(fm['description'])
    if not (30 <= dlen <= 140):
        warns.append(f'description length {dlen} outside 30-140')
    cover_file = ROOT / 'source' / fm['cover'].lstrip('/')
    if fm['cover'] and not cover_file.exists():
        errs.append(f'missing cover file: {fm["cover"]}')

    year = int(fm['date'][:4]) if re.match(r'^\d{4}', fm['date']) else 9999

    # 2. Split body & references
    m_ref = re.search(r'^##\s+参考文档\s*$', body, re.M)
    if not m_ref:
        errs.append('missing ## 参考文档 section')
        main, ref = body.strip(), ''
    else:
        main = body[:m_ref.start()].strip()
        ref = body[m_ref.end():].strip()
        if re.search(r'^##\s+', ref, re.M):
            errs.append('## 参考文档 must be the last H2 section')

    # 3. Structural red lines
    m_more = re.search(r'<!--\s*more\s*-->', main)
    m_first_h2 = re.search(r'^##\s+', main, re.M)
    if not m_more:
        errs.append('missing <!-- more -->')
    elif m_first_h2 and m_more.start() > m_first_h2.start():
        errs.append('<!-- more --> must appear before first ##')

    nocode = strip_fenced(main)
    images = list(IMAGE_RE.finditer(nocode))
    image_sources = json.loads(IMAGE_SOURCES_PATH.read_text(encoding='utf-8')) if IMAGE_SOURCES_PATH.exists() else {}
    for image in images:
        alt, url = image.groups()
        if not alt.strip():
            errs.append('image requires descriptive alt text')
        source = image_sources.get(url, {})
        if not (source.get('source_url') and source.get('license') and source.get('complete') is True):
            errs.append(f'image requires verified source, license and complete=true: {url}')
        if not re.match(r'https?://', url):
            asset = ROOT / 'source' / urllib.parse.unquote(url.split('?', 1)[0]).lstrip('/')
            if not asset.is_file():
                errs.append(f'missing article image: {url}')
        source_url = source.get('source_url', '')
        if source_url.startswith(('http://', 'https://')) and source_url not in ref:
            errs.append(f'image source page must appear in references: {source_url}')

    prose = re.sub(r'`[^`\n]*`', '', IMAGE_RE.sub('', nocode))
    if re.search(r'https?://', prose):
        errs.append('disallowed external URL in prose')
    if BANNED_WORDS.search(main):
        errs.append('banned resume term detected')
    if ATTRIBUTION_RE.search(prose):
        errs.append('disallowed source attribution phrasing in prose')
    if HINDSIGHT_RE.search(prose):
        errs.append('retrospective hindsight phrasing violates era consistency')
    if STRAY_HTML_COMMENT_RE.search(nocode):
        errs.append('disallowed HTML comment in body (only <!-- more --> allowed)')

    h2s = re.findall(r'^##\s+(.+)$', nocode, re.M)
    h3s = re.findall(r'^###\s+(.+)$', nocode, re.M)
    if len(h2s) < 3:
        errs.append(f'too few H2 sections ({len(h2s)} < 3)')

    code_blocks = re.findall(r'^```([^\n]*)\n(.*?)^```\s*$', main, re.S | re.M)
    if len(code_blocks) < 1:
        errs.append('no fenced code blocks')
    for idx, (lang, code) in enumerate(code_blocks, 1):
        if is_ascii_diagram(lang, code):
            errs.append(f'ASCII diagram in block #{idx}; replace with Mermaid or a complete SVG image')
        if lang.strip().lower() == 'plantuml':
            errs.append(f'raw PlantUML block #{idx} is not rendered; export a complete SVG locally first')
        if not lang.strip():
            warns.append(f'code block #{idx} missing language tag')
        is_semgrep = lang.strip().lower() in ('yaml', 'yml') and ('pattern-either:' in code or 'pattern:' in code)
        if PLACEHOLDER_CODE_RE.search(code):
            if not (is_semgrep and not re.search(r'\b(TODO|FIXME|pass\s*#|省略|此处略)\b', code)):
                errs.append(f'placeholder found in code block #{idx}')

    # 4. De-AI style checks
    for pat, label in HARD_STYLE:
        ms = re.findall(pat, prose)
        if ms:
            errs.append(f'style hard hit: {label} x{len(ms)}')
    for pat, label, quota in WARN_STYLE:
        c = len(re.findall(pat, prose))
        if c > quota:
            warns.append(f'style warn: {label} {c}>{quota}')

    bullet_lines = [l for l in nocode.splitlines() if re.match(r'^\s*[-*]\s+', l)]
    bold_bullets = [l for l in bullet_lines if re.match(r'^\s*[-*]\s+\*\*[^*]+\*\*\s*[：:]', l)]
    if len(bullet_lines) > 8:
        warns.append(f'too many bullets: {len(bullet_lines)}>8')
    if len(bold_bullets) > 2:
        warns.append(f'too many bold bullets: {len(bold_bullets)}>2')

    # 5. Reference section checks
    if m_ref:
        ref_lines = [l for l in ref.splitlines() if l.strip()]
        urls, domains = [], set()
        for l in ref_lines:
            rm = REF_LINE_RE.match(l)
            if not rm:
                errs.append(f'malformed reference line: {l[:60]}')
                continue
            label, u = rm.group(1), rm.group(2)
            urls.append(u)
            domains.add(urllib.parse.urlparse(u).netloc.lower())
            spec = check_url_specificity(u)
            if spec:
                errs.append(f'non-specific ref URL ({spec}): {u}')
            for y in re.findall(r'/(20[12]\d)/', u):
                if int(y) > year:
                    errs.append(f'ref URL year {y} > post year {year}: {u}')
        if not (4 <= len(urls) <= 6):
            errs.append(f'reference count {len(urls)} outside 4-6')
        if len(urls) != len(set(urls)):
            errs.append('duplicate reference URLs')
        if len(domains) < 2 and len(urls) >= 2:
            errs.append('references must span >=2 domains')

    # 6. P2 quality metrics
    prose_no_h = re.sub(r'^#{1,6}\s+.*$', '', re.sub(r'<!--\s*more\s*-->', '', IMAGE_RE.sub('', nocode)), flags=re.M)
    prose_no_tbl = '\n'.join(l for l in prose_no_h.splitlines() if not (l.strip().startswith('|') and l.strip().endswith('|')))
    hanzi = len(re.findall(r'[\u4e00-\u9fff]', prose_no_tbl))
    paras = [
        len(re.sub(r'\s+', '', b))
        for b in re.split(r'\n\s*\n', prose_no_tbl)
        if b.strip() and not b.strip().startswith(('- ', '* '))
    ]
    max_para = max(paras) if paras else 0
    has_table = sum(1 for l in nocode.splitlines() if l.strip().startswith('|') and l.strip().endswith('|')) >= 3
    has_ascii = any(is_ascii_diagram(lang, code) for lang, code in code_blocks)
    has_mermaid = any(lang.strip().lower() == 'mermaid' for lang, _ in code_blocks)
    has_image = bool(images)

    if len(main) < 1800:
        errs.append(f'body too short: {len(main)} chars < 1800')
    if strict_quality:
        if hanzi < 1600:
            warns.append(f'P2 quality: hanzi={hanzi} < 1600')
        if max_para > 300:
            warns.append(f'P2 quality: wall-of-text paragraph {max_para} chars > 300')
        if not (has_table or has_mermaid or has_image):
            info.append('P2 tip: consider adding a comparison table, Mermaid diagram or complete sourced image')
        if hanzi >= 2400 and len(h3s) == 0:
            info.append('P2 tip: long post without ### subheadings')

    metrics = {
        'slug': path.stem,
        'main_chars': len(main),
        'hanzi': hanzi,
        'h2': len(h2s),
        'h3': len(h3s),
        'code_blocks': len(code_blocks),
        'max_para': max_para,
        'has_table': has_table,
        'has_ascii': has_ascii,
        'has_mermaid': has_mermaid,
        'has_image': has_image,
        'main': main,
    }
    return errs, warns, info, metrics


def main():
    ap = argparse.ArgumentParser(description='Lint blog posts against style, structure, and P2 quality standards.')
    ap.add_argument('files', nargs='*', help='Specific markdown files (defaults to all source/_posts/*.md)')
    ap.add_argument('--strict-quality', action='store_true', help='Warn on P2 readability/length thresholds')
    args = ap.parse_args()

    targets = [pathlib.Path(f).resolve() for f in args.files] if args.files else sorted(POSTS_DIR.glob('*.md'))
    total_err = total_warn = 0
    block_map = collections.defaultdict(list)
    metrics_list = []

    for p in targets:
        errs, warns, info, m = audit_post(p, strict_quality=args.strict_quality)
        if m:
            metrics_list.append(m)
            for blk in m['main'].split('\n\n'):
                clean = re.sub(r'\s+', '', blk)
                if len(clean) >= 60:
                    block_map[hashlib.md5(clean.encode()).hexdigest()].append(p.stem)
        total_err += len(errs)
        total_warn += len(warns)
        if errs or warns or info:
            print(f'[{p.name}] hanzi={m.get("hanzi", 0)} h3={m.get("h3", 0)} max_para={m.get("max_para", 0)}')
            for e in errs:
                print(f'  ERR : {e}')
            for w in warns:
                print(f'  WARN: {w}')
            for i in info:
                print(f'  INFO: {i}')

    dups = [sorted(set(v)) for v in block_map.values() if len(set(v)) > 1]
    if dups:
        total_err += len(dups)
        for d in dups:
            print(f'  ERR : cross-file duplicate block (>=60 chars): {d}')

    if metrics_list:
        hz = sorted(m['hanzi'] for m in metrics_list)
        avg_hz = sum(hz) // len(hz)
        h3_posts = sum(1 for m in metrics_list if m['h3'] > 0)
        vis_posts = sum(1 for m in metrics_list if m['has_table'] or m['has_mermaid'] or m['has_image'])
        wall_posts = sum(1 for m in metrics_list if m['max_para'] > 300)
        print(
            f'\nChecked {len(metrics_list)} post(s): errors={total_err}, warnings={total_warn}, duplicates={len(dups)}\n'
            f'Hanzi: min={hz[0]} med={hz[len(hz)//2]} avg={avg_hz} max={hz[-1]} | '
            f'with_h3={h3_posts} | with_table_or_diagram={vis_posts} | with_300+_para={wall_posts}'
        )
    sys.exit(1 if total_err or (args.strict_quality and total_warn) else 0)


if __name__ == '__main__':
    main()
