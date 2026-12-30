#!/usr/bin/env python3
"""Syntax-check examples without running network, database, or infrastructure commands."""
import argparse
import ast
import json
import pathlib
import re
import subprocess

ROOT = pathlib.Path(__file__).resolve().parent.parent
FENCES = re.compile(r'^```([^\n]*)\n(.*?)^```[ \t]*$', re.M | re.S)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('files', nargs='*')
    args = ap.parse_args()
    files = [pathlib.Path(f) for f in args.files] if args.files else sorted((ROOT / 'source/_posts').glob('*.md'))
    counts = {'python_ast': 0, 'shell_syntax': 0, 'shell_transcripts_skipped': 0}
    failures = []
    for path in files:
        for idx, match in enumerate(FENCES.finditer(path.read_text(encoding='utf-8')), 1):
            lang, code = match.groups()
            lang = lang.strip().lower()
            if lang in ('python', 'py'):
                try:
                    ast.parse(code, filename=f'{path.name}:block-{idx}')
                    counts['python_ast'] += 1
                except SyntaxError as error:
                    failures.append({'file': path.name, 'block': idx, 'error': str(error)})
            elif lang in ('bash', 'sh', 'shell'):
                if re.search(r'^\s*(?:\$\s+|\[zk:\s|mysql>|redis>).*', code, re.M):
                    counts['shell_transcripts_skipped'] += 1
                    continue
                result = subprocess.run(['bash', '-n'], input=code, text=True, capture_output=True)
                if result.returncode:
                    failures.append({'file': path.name, 'block': idx, 'error': result.stderr.strip()})
                else:
                    counts['shell_syntax'] += 1
    report = {'scope': 'syntax only; no service or performance claims', 'counts': counts, 'failures': failures}
    (ROOT / 'tools/quality-evidence/example-syntax.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False, indent=2))
    raise SystemExit(bool(failures))


if __name__ == '__main__':
    main()
