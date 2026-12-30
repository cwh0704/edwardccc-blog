#!/usr/bin/env python3
"""Reflow prose at punctuation without changing words, metadata, fences or references."""
import argparse
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parent.parent


def punctuation_boundaries(text):
    boundaries = []
    ticks = 0
    i = 0
    while i < len(text):
        if text[i] == '`':
            end = i + 1
            while end < len(text) and text[end] == '`':
                end += 1
            run = end - i
            if not ticks:
                ticks = run
            elif run == ticks:
                ticks = 0
            i = end
            continue
        if not ticks and text[i] in '。！？；，':
            end = i + 1
            while end < len(text) and text[end] in '”’」』）':
                end += 1
            # A sentence may contain an ordinal in context; do not manufacture a
            # prohibited mechanical paragraph opener by splitting immediately before it.
            if not re.match(r'^(?:首先|其次|再次|最后|第一|第二|第三|其一|其二)', text[end:].lstrip()):
                boundaries.append((end, 0 if text[i] in '。！？' else 1 if text[i] == '；' else 2))
        i += 1
    return boundaries


def split_paragraph(text, target=220):
    text = re.sub(r'\n\s*\n', '\n', text)
    if len(re.sub(r'\s+', '', text)) <= target:
        return text
    # Existing physical wraps are whitespace only; preserve every non-whitespace byte.
    text = text.strip()
    candidates = punctuation_boundaries(text)
    parts = []
    offset = 0
    while len(re.sub(r'\s+', '', text[offset:])) > target:
        valid = [(end, rank) for end, rank in candidates
                 if end > offset and len(re.sub(r'\s+', '', text[offset:end])) <= target]
        chosen = None
        complete = [end for end, rank in valid if rank == 0
                    and len(re.sub(r'\s+', '', text[offset:end])) >= 80]
        if complete:
            chosen = max(complete)
        else:
            # 100–220 is a preferred range, not a reason to break a 250-character sentence.
            complete = [end for end, rank in candidates if rank == 0 and end > offset
                        and len(re.sub(r'\s+', '', text[offset:end])) <= 300]
            if complete:
                chosen = max(complete)
        if chosen is None:
            for rank in (1, 2):
                preferred = [end for end, r in valid if r == rank
                             and len(re.sub(r'\s+', '', text[offset:end])) >= 80]
                if preferred:
                    chosen = max(preferred)
                    break
        if chosen is None and valid:
            chosen = max(end for end, _ in valid)
        if chosen is None:
            # Never cut an identifier or sentence at an arbitrary character count.
            longer = [end for end, _ in candidates if end > offset]
            if not longer:
                break
            chosen = min(longer)
        parts.append(text[offset:chosen].strip())
        offset = chosen
    if text[offset:].strip():
        parts.append(text[offset:].strip())
    return '\n\n'.join(parts)


def reflow_markdown(text, target=220):
    fm = re.match(r'\A---\n.*?\n---(?:\n|\Z)', text, re.S)
    if not fm:
        raise ValueError('Missing front matter')
    prefix, body = text[:fm.end()], text[fm.end():]
    lines = body.splitlines(keepends=True)
    result = []
    block = []
    fence = None
    reference = False
    changed = 0

    def flush():
        nonlocal changed
        if not block:
            return
        original = ''.join(block)
        stripped = original.strip()
        special = any(re.match(r'^\s*(?:#{1,6}\s|[-*+]\s|\d+[.]\s|[>|]|!\[|<|\$\$)', line)
                      for line in block)
        replacement = original
        if special and not reference and len(re.sub(r'\s+', '', original)) > target:
            # A dense numbered list is several items, not one giant paragraph.
            # Blank lines improve its reading rhythm without changing list semantics.
            if any(re.match(r'^\d+[.]\s+', line) for line in block):
                replacement = re.sub(r'(?m)(?<=\n)(?=\d+[.]\s+)', '\n', original)
                if replacement != original:
                    changed += 1
        if stripped and not special and not reference:
            updated = split_paragraph(original.rstrip('\n'), target)
            if updated != original.rstrip('\n'):
                replacement = updated + ('\n' if original.endswith('\n') else '')
                changed += 1
        result.append(replacement)
        block.clear()

    for line_number, line in enumerate(lines):
        opening = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
        if fence:
            result.append(line)
            if re.match(r'^ {0,3}' + re.escape(fence[0]) + '{' + str(len(fence)) + r',}\s*$', line):
                fence = None
            continue
        if opening:
            flush()
            fence = opening[1]
            result.append(line)
            continue
        if re.match(r'^##\s+参考文档\s*$', line):
            flush()
            reference = True
        if reference:
            result.append(line)
        elif not line.strip():
            following = lines[line_number + 1] if line_number + 1 < len(lines) else ''
            if (block and block[-1].rstrip().endswith('，') and following.strip()
                    and not re.match(r'^\s*(?:#{1,6}\s|[-*+]\s|\d+[.]\s+|[>|]|!\[|<|\$\$|`{3,}|~{3,})', following)):
                block.append(line)
                continue
            flush()
            result.append(line)
        else:
            block.append(line)
    flush()
    output = prefix + ''.join(result)
    if re.sub(r'\s+', '', output) != re.sub(r'\s+', '', text):
        raise AssertionError('Reflow changed non-whitespace content')
    return output, changed


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('files', nargs='*')
    ap.add_argument('--write', action='store_true')
    ap.add_argument('--target', type=int, default=220)
    args = ap.parse_args()
    files = [pathlib.Path(p) for p in args.files] if args.files else sorted((ROOT / 'source/_posts').glob('*.md'))
    rows = []
    for path in files:
        original = path.read_text(encoding='utf-8')
        output, count = reflow_markdown(original, args.target)
        if count:
            rows.append({'slug': path.stem, 'paragraphs_reflowed': count})
            print(path.name, count)
            if args.write:
                path.write_text(output, encoding='utf-8')
    print(f'Reflowed {sum(r["paragraphs_reflowed"] for r in rows)} paragraphs in {len(rows)} posts; words unchanged')
    if args.write:
        (ROOT / 'tools/quality-evidence/reflow.json').write_text(json.dumps(rows, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
