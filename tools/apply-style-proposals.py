#!/usr/bin/env python3
"""Apply exact prose edits only after preserving metadata, code, references and numbers."""
import argparse
import hashlib
import importlib.util
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
AUDIT = ROOT / 'tools/style-audit'


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def replace_exact(original, changes):
    result = original
    for index, change in enumerate(changes, 1):
        count = result.count(change['old'])
        assert count == 1, f'edit {index}: expected unique current text, found {count}: {change["old"][:90]!r}'
        result = result.replace(change['old'], change['new'], 1)
    return result


def ensure_protected(expected, result, prep):
    actual = prep.protected(result)
    changed = [key for key in expected if actual.get(key) != expected[key]]
    assert not changed, 'protected content changed: ' + ', '.join(changed)


def expected_with_inline_removals(expected, removals):
    """Permit only explicitly recorded removal of erroneous inline terminology."""
    result = dict(expected)
    result['inline_code'] = list(expected['inline_code'])
    for token in removals:
        assert token.startswith('`') and token.endswith('`'), 'invalid inline removal'
        assert token in result['inline_code'], f'inline token not present: {token}'
        result['inline_code'].remove(token)
    return result


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('proposals', nargs='+')
    ap.add_argument('--technical-corrections', type=pathlib.Path)
    ap.add_argument('--write', action='store_true')
    args = ap.parse_args()
    prep = load_module('prep', ROOT / 'tools/prepare-style-audit.py')
    lint = load_module('lint', ROOT / 'tools/lint-posts.py')
    baseline = {r['slug']: r for r in json.loads((AUDIT / 'baseline.json').read_text())['posts']}
    manifest = json.loads((AUDIT / 'manifest.json').read_text())
    proposed = {}
    reviewed = set()
    flags = []
    for filename in args.proposals:
        data = json.loads(pathlib.Path(filename).read_text(encoding='utf-8'))
        group = data['group']
        owned = set(manifest[group]['slugs'])
        assert set(data['reviewed']) == owned, f'{group}: incomplete review coverage'
        assert not reviewed.intersection(owned), f'{group}: overlapping review'
        reviewed.update(owned)
        for row in data.get('changes', []):
            assert row['slug'] in owned, f'{group}: edit outside owned files'
            assert row['old'] and row['old'] != row['new'], f'{row["slug"]}: empty or unchanged edit'
            proposed.setdefault(row['slug'], []).append(row)
        flags.extend(data.get('technical_flags', []))
    corrections, inline_removals = {}, {}
    if args.technical_corrections:
        technical = json.loads(args.technical_corrections.read_text(encoding='utf-8'))
        inline_removals = technical.get('inline_code_removals', {})
        for change in technical['changes']:
            slug = change['slug']
            assert slug in reviewed, 'technical correction outside reviewed files'
            assert change['old'] and change['old'] != change['new']
            assert change['reason'] and change['basis'], 'correction lacks verification basis'
            corrections.setdefault(slug, []).append(change)
        assert set(inline_removals).issubset(corrections), 'unused inline removal'
    outputs = []
    failures = []
    for slug in sorted(set(proposed) | set(corrections)):
        changes = proposed.get(slug, [])
        path = ROOT / 'source/_posts' / (slug + '.md')
        original = path.read_text(encoding='utf-8')
        row = baseline[slug]
        if sha(original) != row['file_sha256']:
            failures.append({'slug': slug, 'error': 'current working-tree source changed since snapshot'})
            continue
        result = original
        try:
            result = replace_exact(original, changes)
            ensure_protected(row['protected'], result, prep)
            result = replace_exact(result, corrections.get(slug, []))
            expected_protected = expected_with_inline_removals(
                row['protected'], inline_removals.get(slug, []))
            ensure_protected(expected_protected, result, prep)
            # Audit an in-memory replacement by temporarily overriding only this file reader.
            original_read = pathlib.Path.read_text
            def reader(self, *a, **kw):
                if self.resolve() == path.resolve():
                    return result
                return original_read(self, *a, **kw)
            pathlib.Path.read_text = reader
            try:
                errors, warnings, _, metrics = lint.audit_post(path, True)
            finally:
                pathlib.Path.read_text = original_read
            assert not errors and not warnings, '; '.join(errors + warnings)
            outputs.append((path, result, {'slug': slug,
                'style_edits': len(changes), 'technical_edits': len(corrections.get(slug, [])),
                'edits': len(changes) + len(corrections.get(slug, [])),
                'before_hanzi': row['hanzi'], 'after_hanzi': metrics['hanzi'],
                'max_para': metrics['max_para'],
                'protected_unchanged': expected_protected == row['protected'],
                'inline_code_removals': inline_removals.get(slug, [])}))
        except AssertionError as error:
            failures.append({'slug': slug, 'error': str(error)})
    report = {'reviewed_posts': len(reviewed),
              'proposed_posts': len(set(proposed) | set(corrections)),
              'accepted_posts': len(outputs), 'edits': sum(x[2]['edits'] for x in outputs),
              'style_edits': sum(x[2]['style_edits'] for x in outputs),
              'technical_edits': sum(x[2]['technical_edits'] for x in outputs),
              'failures': failures, 'technical_flags': flags, 'posts': [x[2] for x in outputs]}
    if args.technical_corrections:
        report['technical_manifest'] = str(args.technical_corrections.resolve().relative_to(ROOT))
        report['technical_manifest_sha256'] = sha(args.technical_corrections.read_text(encoding='utf-8'))
    report['status'] = 'rejected' if failures else 'validated'
    (AUDIT / 'dry-run.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    if failures:
        print(json.dumps({k: v for k, v in report.items() if k != 'posts'}, ensure_ascii=False, indent=2))
        raise SystemExit(1)
    if args.write:
        backup = AUDIT / 'originals'
        backup.mkdir(exist_ok=True)
        # Save the pre-style working tree, not Git HEAD, so prior improvements are recoverable.
        for path, _, row in outputs:
            original = path.read_text(encoding='utf-8')
            assert sha(original) == baseline[row['slug']]['file_sha256'], 'source changed before write'
            target = backup / path.name
            if target.exists():
                assert sha(target.read_text(encoding='utf-8')) == sha(original), 'different backup already exists'
            else:
                with target.open('x', encoding='utf-8') as out:
                    out.write(original)
        for path, result, row in outputs:
            path.write_text(result, encoding='utf-8')
            row['after_sha256'] = sha(result)
        report['status'] = 'applied'
        (AUDIT / 'applied.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({k: v for k, v in report.items() if k != 'posts'}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
