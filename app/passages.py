"""The Markdown records and source coordinates of a passage. No repository I/O."""
from bisect import bisect_left
from collections import defaultdict, deque
from datetime import datetime
from difflib import SequenceMatcher
from itertools import groupby
import json
import re

ID = re.compile(r'[0-9]{3,}')
SLUG = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*')
STEM = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}-[a-z0-9]+(?:-[a-z0-9]+)*')
ANCHOR_KEYS = ('quote', 'prefix', 'suffix')
CONTEXT = 64


def valid_id(value):
    return isinstance(value, str) and len(value) <= 12 and bool(ID.fullmatch(value)) and int(value) > 0 and value == '%03d' % int(value)


def valid_stem(value):
    return isinstance(value, str) and len(value) <= 160 and bool(STEM.fullmatch(value))


def _fields(markdown):
    m = re.match(r'\A---\n(.*?)\n---\n', markdown, re.S)
    if not m:
        raise ValueError('A passage record needs a Markdown header.')
    fields, anchor = {}, {}
    in_anchor = False
    for line in m[1].split('\n'):
        if line == 'anchor:':
            in_anchor = True
            continue
        hit = re.fullmatch(r'(  )?([a-z]+): (.*)', line)
        if not hit:
            continue
        if not hit[1]:
            in_anchor = False
        table = anchor if hit[1] and in_anchor else fields
        try:
            table[hit[2]] = json.loads(hit[3])
        except ValueError:
            table[hit[2]] = hit[3]
    return fields, anchor, markdown[m.end():]


def _string(fields, key):
    value = fields.get(key, '')
    if not isinstance(value, str):
        raise ValueError('A passage record has an invalid ' + key + ' field.')
    return value


def _line(key, value):
    return key + ': ' + json.dumps(value, ensure_ascii=False)


def parse_passage(markdown):
    fields, anchor, body = _fields(markdown)
    identifier, slug, kept = (_string(fields, k) for k in ('passage', 'slug', 'kept'))
    title = re.search(r'^# ' + re.escape(identifier) + r'\. (.+)$', body, re.M)
    if not valid_id(identifier) or not SLUG.fullmatch(slug) or not valid_stem(kept) or not title:
        raise ValueError('A passage README needs a number, slug, title and kept version.')
    choices = []
    for row in body.partition('\n## Choices\n')[2].splitlines():
        hit = re.fullmatch(r'- (\S+) (\S+): (?:kept (\S+)|(\S+) (over|same as) (\S+))', row)
        if hit:
            at, who, marked, a, kind, b = hit.groups()
            choices.append(dict(at=at, who=who, kind='kept' if marked else kind.split()[0], a=marked or a, b=b or ''))
    return dict(id=identifier, slug=slug, title=title[1], kept=kept, created=_string(fields, 'created'),
                anchor={key: _string(anchor, key) for key in ANCHOR_KEYS}, choices=choices)


def render_passage(record):
    identifier = record['id']
    lines = ['---', _line('passage', identifier)]
    lines.extend(_line(key, record[key]) for key in ('slug', 'kept', 'created'))
    lines.append('anchor:')
    lines.extend('  ' + _line(key, record['anchor'][key]) for key in ANCHOR_KEYS)
    lines.extend(['---', '', '# %s. %s' % (identifier, record['title']), '',
                  'The article reads the kept version. Each file here holds one version, named by day and author.',
                  '', '## Choices'])
    if record['choices']:
        lines.append('')
    for choice in record['choices']:
        kind = choice['kind']
        words = 'kept ' + choice['a'] if kind == 'kept' else '%s %s %s' % (
            choice['a'], 'same as' if kind == 'same' else 'over', choice['b'])
        lines.append('- %s %s: %s' % (choice['at'], choice['who'], words))
    return '\n'.join(lines) + '\n'


def parse_version(markdown):
    fields, _, text = _fields(markdown)
    return {**{key: _string(fields, key) for key in ('by', 'created', 'from', 'credit')},
            **{key: fields.get(key) is True for key in ('hidden', 'archived')},
            'text': text.removesuffix('\n')}


def render_version(record):
    lines = ['---'] + [_line(key, record[key]) for key in ('by', 'created', 'from', 'credit') if record.get(key)]
    lines.extend(_line(key, True) for key in ('hidden', 'archived') if record.get(key))
    return '\n'.join(lines) + '\n---\n' + record['text'] + '\n'


def lettered(versions):
    """Creation time, then stem for independently written records with the same timestamp."""
    def letter(number):
        out = ''
        while number:
            number, index = divmod(number - 1, 26)
            out = chr(65 + index) + out
        return out

    def written(item):
        try:
            stamp = datetime.fromisoformat(item['created'].replace('Z', '+00:00'))
            return (stamp.timestamp() if stamp.utcoffset() is not None else -1, item['stem'])
        except ValueError:
            return (-1, item['stem'])

    return [dict(item, letter=letter(index)) for index, item in enumerate(sorted(versions, key=written), 1)]


def kind(by):
    return 'agent' if ', for ' in by else 'human'


def credit_class(by):
    return 'g' if kind(by) == 'agent' else 'h'


def _credit_chars(length, credit, default):
    tokens = credit.split()
    if not tokens or any(not re.fullmatch(r'[hg][1-9][0-9]{0,8}', item) for item in tokens):
        return default * length
    runs = [(item[0], int(item[1:])) for item in tokens]
    if sum(count for _, count in runs) != length:
        return default * length
    return ''.join(who * count for who, count in runs)


def recredit(old, credit, default, new, writer):
    """Count Unicode characters. Only whole unchanged words, punctuation and spaces keep credit."""
    previous = _credit_chars(len(old), credit, default)
    if old == new:
        chars = previous
    else:
        pattern = re.compile(r'\w+|\s+|[^\w\s]')
        before, after = list(pattern.finditer(old)), list(pattern.finditer(new))
        chars = [writer] * len(new)
        old_words, new_words = [m[0] for m in before], [m[0] for m in after]
        limit = min(len(before), len(after))
        begin = end = 0
        while begin < limit and old_words[begin] == new_words[begin]:
            begin += 1
        while end < limit - begin and old_words[-1 - end] == new_words[-1 - end]:
            end += 1
        old_end, new_end = len(before) - end, len(after) - end
        blocks = [(0, 0, begin), (old_end, new_end, end)]
        blocks.extend((begin + i, begin + j, count) for i, j, count in
                      SequenceMatcher(None, old_words[begin:old_end], new_words[begin:new_end]).get_matching_blocks())
        used_old, used_new = bytearray(len(before)), bytearray(len(after))
        for i, j, count in blocks:
            if count:
                chars[after[j].start():after[j + count - 1].end()] = previous[before[i].start():before[i + count - 1].end()]
                used_old[i:i + count] = used_new[j:j + count] = b'\x01' * count
        # Match moved words once each after giving words that stayed in order first claim.
        moved = defaultdict(deque)
        for i, token in enumerate(before):
            if not used_old[i] and re.match(r'\w', token[0]):
                moved[token[0]].append(token.span())
        for j, token in enumerate(after):
            if not used_new[j] and moved.get(token[0]):
                start, end = moved[token[0]].popleft()
                chars[token.start():token.end()] = previous[start:end]
    return ' '.join(who + str(sum(1 for _ in run)) for who, run in groupby(chars))


def occurrences(source, text):
    if not text:
        return
    start = source.find(text)
    while start >= 0:
        yield start
        start = source.find(text, start + 1)


def make_anchor(source, start, end):
    return dict(quote=source[start:end], prefix=source[max(0, start - CONTEXT):start], suffix=source[end:end + CONTEXT])


def _left_score(source, start, prefix):
    length = 0
    for actual, expected in zip(reversed(source[max(0, start - len(prefix)):start]), reversed(prefix)):
        if actual != expected:
            break
        length += 1
    return length


def _right_score(source, end, suffix):
    length = 0
    for actual, expected in zip(source[end:end + len(suffix)], suffix):
        if actual != expected:
            break
        length += 1
    return length


def _best(candidates):
    score, chosen = -1, None
    for value, span in candidates:
        if value > score:
            score, chosen = value, span
        elif value == score:
            chosen = None
    return chosen


def resolve(source, anchor):
    """Resolve in Unicode source coordinates. Return None rather than guess at a tie."""
    quote, prefix, suffix = (anchor[key] for key in ANCHOR_KEYS)
    if not quote:
        if not prefix and not suffix:
            return (0, 0) if not source else None

        def gaps():
            for start in (p + len(prefix) for p in occurrences(source, prefix)) if prefix else (0,):
                for width in range(3):
                    end = start + width
                    if end > len(source) or (width and not source[start:end].isspace()):
                        break
                    if (source.startswith(suffix, end) if suffix else end == len(source)):
                        yield 2 - width, (start, start)

        return _best(gaps())

    hits = occurrences(source, quote)
    first = next(hits, None)
    if first is not None:
        def exact():
            yield first
            yield from hits
        return _best((_left_score(source, i, prefix) + _right_score(source, i + len(quote), suffix),
                      (i, i + len(quote))) for i in exact())
    # The kept words were edited: the gap between 24 characters of each surrounding. A surrounding
    # shorter than that is the article's start or end, and must still be there.
    if len(prefix) < 24 and not source.startswith(prefix):
        return None
    if len(suffix) < 24 and not source.endswith(suffix):
        return None
    bound = max(4 * len(quote), len(quote) + 400)
    starts = [len(prefix)] if len(prefix) < 24 else [hit + 24 for hit in occurrences(source, prefix[-24:])]
    ends = [len(source) - len(suffix)] if len(suffix) < 24 else list(occurrences(source, suffix[:24]))
    scores = [_right_score(source, end, suffix) for end in ends]
    # Only the closest occurrence at each possible right score can win for a given
    # left boundary. Equal contextual evidence at two gaps still means lost.
    by_score = {score: [] for score in set(scores)}
    for end, score in zip(ends, scores):
        by_score[score].append(end)

    def edited():
        for start in starts:
            left = _left_score(source, start, prefix)
            for right, positions in by_score.items():
                i = bisect_left(positions, start)
                for end in positions[i:i + 2]:
                    if end - start <= bound:
                        yield left + right, (start, end)

    return _best(edited())


def utf16_offset(source, index):
    return len(source[:index].encode('utf-16-le')) // 2


def source_index(source, offset):
    if type(offset) is not int or offset < 0:
        raise ValueError('Choose a position or passage in the article first.')
    raw = source.encode('utf-16-le')
    if offset * 2 > len(raw):
        raise ValueError('Choose a position or passage in the article first.')
    try:
        return len(raw[:offset * 2].decode('utf-16-le'))
    except UnicodeDecodeError as error:
        raise ValueError('The selected position splits a character. Choose it again.') from error
