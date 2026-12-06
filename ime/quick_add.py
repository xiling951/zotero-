"""Local Shui 0.9.5 dictionary adapter. No network, AI calls or clipboard access.

Uses the installed dictionary format and its personal-operation journal. Text is
accepted only on stdin; input history and ranking tables are never queried.
Private database/config backups can contain personal data and credentials.
Source contracts are linked in docs/SHUI-QUICK-ADD.md.
"""
from pathlib import Path
import argparse
import ctypes
from contextlib import closing
import json
import os
import re
import shutil
import sqlite3
import sys
import time
import unicodedata


class EntryError(ValueError):
    pass


def han(char):
    return '\u3400' <= char <= '\u9fff' or '\U00020000' <= char <= '\U000323af'


def normalize_word(value):
    if not isinstance(value, str) or len(value) > 160:
        raise EntryError('请选择一个词组，不能是整段内容。')
    word = unicodedata.normalize('NFC', value.strip())
    joined = ''.join(word.split())
    if joined and all(han(char) for char in joined):
        if not 2 <= len(joined) <= 32:
            raise EntryError('汉字词组支持 2～32 字。')
        return joined, 'pinyin'
    if re.fullmatch(r"[A-Za-z][A-Za-z'-]{1,63}", word) and any(c.isalpha() for c in word):
        return word, 'english'
    raise EntryError('请选择纯汉字词组或单个英文词／缩写；英文短句、公式和混合符号不能直接造词。')


def syllable(value):
    value = value.lower().replace('u:', 'v').replace('ü', 'v')
    value = unicodedata.normalize('NFD', value).replace('u\u0308', 'v')
    value = ''.join(char for char in value if not unicodedata.combining(char))
    value = re.sub(r'[1-5]$', '', value)
    return re.sub(r'^([jqxy])v', r'\1u', value)


def annotation(word, dictionary):
    mappings = {}
    for name in ['word.txt','phrases_dict.txt','user_dict.txt']:
        path = dictionary / name
        if not path.is_file(): raise EntryError('水杉本地拼音字典缺失，未写入。')
        for line in path.read_text(encoding='utf-8-sig').splitlines():
            left, separator, right = line.partition(':')
            if not separator or not left or left not in word: continue
            # Character entries may list alternative pronunciations; phrase entries list syllables.
            pieces = re.split(r'[ ,]+', right.strip())
            if len(left) == 1: pieces = pieces[:1]
            pieces = [syllable(piece) for piece in pieces]
            if len(pieces) == len(left) and all(re.fullmatch('[a-z]{1,6}', p) for p in pieces): mappings[left] = pieces
    result = []; offset = 0
    while offset < len(word):
        match = next((word[offset:offset+length] for length in range(len(word)-offset, 0, -1) if word[offset:offset+length] in mappings), None)
        if not match: raise EntryError('有汉字缺少本地读音，请在确认窗口补充全拼。')
        result.extend(mappings[match]); offset += len(match)
    return "'".join(result)


def preview(value, dictionary):
    word, kind = normalize_word(value)
    code = ''
    if kind == 'pinyin':
        try: code = annotation(word, dictionary)
        except EntryError: pass  # The confirmation form allows the user to supply missing readings.
    return {'ok': True, 'word': word, 'kind': kind, 'pinyin': code}


def check_data(data):
    if not (data / '.metasequoiaime-data').is_file(): raise EntryError('没有找到有效的水杉数据目录。')
    for name in ['msime.db','msime_user.db','english.db']:
        if not (data / name).is_file(): raise EntryError('当前水杉词库格式不受支持，未写入。')


def backup(data, state):
    check_data(data)
    marker = state / 'backup-complete.json'
    if marker.exists(): return
    destination = state / 'backups' / time.strftime('%Y%m%d-%H%M%S')
    destination.mkdir(parents=True, exist_ok=True)
    for name in ['msime.db','msime_user.db','english.db']:
        with closing(sqlite3.connect((data / name).as_uri() + '?mode=ro', uri=True, timeout=5)) as source:
            with closing(sqlite3.connect(destination / name)) as target: source.backup(target)
    for name in ['config.toml','user_dict.dat','custom_translations.txt']:
        if (data / name).exists(): shutil.copy2(data / name, destination / name)
    state.mkdir(parents=True, exist_ok=True)
    marker.write_text(json.dumps({'directory': str(destination), 'dataDirectory': str(data.resolve())}), encoding='utf-8')


def notify_cache():
    if os.name != 'nt': return False
    api = ctypes.windll.user32
    api.FindWindowW.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p]
    api.FindWindowW.restype = ctypes.c_void_p
    api.PostMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
    window = api.FindWindowW('metasequoiaime_windows', 'metaseuqoiaimecandwnd') or api.FindWindowW('metasequoiaime_windows', None)
    # Exactly the cache invalidation used by Shui's own 0.9.5 dictionary settings.
    return bool(window and api.PostMessageW(window, 0x400 + 100, 0, 0))


def plan(value, code):
    word, kind = normalize_word(value)
    if kind == 'english': return {'dictionary': kind, 'key': word.lower(), 'value': word, 'display': word, 'table': 'english_words', 'jp': ''}
    if not isinstance(code, str) or len(code) > 255: raise EntryError('请填写以空格或单引号分隔的无声调全拼。')
    parts = [syllable(piece) for piece in re.split(r"[\s']+", code.strip()) if piece]
    if len(parts) != len(word) or any(not re.fullmatch('[a-z]{1,6}', piece) for piece in parts):
        raise EntryError('每个汉字需要一个全拼音节，用空格或单引号分隔。')
    first = parts[0][0]
    if first not in 'abcdefghjklmnopqrstwxyz': raise EntryError('拼音首字母无效。')
    return {'dictionary': kind, 'key': "'".join(parts), 'value': word, 'display': '',
            'table': f"tbl_{len(parts) if len(parts) <= 7 else 'others'}_{first}", 'jp': ''.join(piece[0] for piece in parts)}


def connect(data, entry):
    main = data / ('english.db' if entry['dictionary'] == 'english' else 'msime.db')
    connection = sqlite3.connect(main, timeout=5, isolation_level=None)
    connection.execute('ATTACH DATABASE ? AS personal', (str(data / 'msime_user.db'),))
    required = {'dictionary','key','value','operation','weight','display','user_inserted','updated_at'}
    columns = {row[1] for row in connection.execute('PRAGMA personal.table_info(user_dictionary_operations)')}
    expected = {'word','display','weight'} if entry['dictionary'] == 'english' else {'key','jp','value','weight'}
    actual = {row[1] for row in connection.execute(f'PRAGMA main.table_info("{entry["table"]}")')}
    if not required <= columns or not expected <= actual:
        connection.close(); raise EntryError('水杉词库结构已变化，已停止写入。')
    return connection


def exists(connection, entry):
    if entry['dictionary'] == 'english':
        return connection.execute('SELECT 1 FROM english_words WHERE word=? AND display=? LIMIT 1', (entry['key'], entry['value'])).fetchone() is not None
    return connection.execute(f'SELECT 1 FROM "{entry["table"]}" WHERE key=? AND value=? LIMIT 1', (entry['key'], entry['value'])).fetchone() is not None


def atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix('.tmp')
    with temp.open('w', encoding='utf-8') as stream:
        json.dump(value, stream, ensure_ascii=False); stream.flush(); os.fsync(stream.fileno())
    os.replace(temp, path)


def apply(connection, entry):
    weight = 10000
    connection.execute('BEGIN IMMEDIATE')
    try:
        if not exists(connection, entry):
            if entry['dictionary'] == 'english':
                connection.execute('INSERT INTO english_words(word,display,weight) VALUES(?,?,?)', (entry['key'], entry['value'], weight))
            else:
                connection.execute(f'INSERT INTO "{entry["table"]}"(key,jp,value,weight) VALUES(?,?,?,?)', (entry['key'], entry['jp'], entry['value'], weight))
        connection.execute("""INSERT INTO personal.user_dictionary_operations
            (dictionary,key,value,operation,weight,display,user_inserted) VALUES(?,?,?,'upsert',?,?,1)
            ON CONFLICT(dictionary,key,value) DO UPDATE SET operation='upsert',weight=excluded.weight,
            display=excluded.display,user_inserted=1,updated_at=unixepoch()""",
            (entry['dictionary'], entry['key'], entry['value'], weight, entry['display']))
        connection.execute('COMMIT')
    except BaseException:
        connection.execute('ROLLBACK'); raise


def add(data, state, value, code):
    check_data(data)
    marker = state / 'backup-complete.json'
    if not marker.exists(): raise EntryError('请先运行安装程序完成词库备份。')
    saved = json.loads(marker.read_text(encoding='utf-8'))
    if Path(saved['dataDirectory']).resolve() != data.resolve(): raise EntryError('水杉目录与备份不一致，未写入。')
    pending = state / 'pending-entry.json'
    # Complete a bounded prior intent after an interruption, rather than losing a user insert on replay.
    if pending.exists():
        entry = json.loads(pending.read_text(encoding='utf-8'))
        # Reconstruct instead of trusting a stored SQL table identifier.
        recovered = plan(entry['value'], entry['key'] if entry['dictionary'] == 'pinyin' else '')
        if recovered != entry: raise EntryError('上次写入记录无法核对，请保留备份后检查。')
        with closing(connect(data, recovered)) as connection: apply(connection, recovered)
        pending.unlink()
    entry = plan(value, code)
    with closing(connect(data, entry)) as connection:
        if entry['dictionary'] == 'pinyin':
            for piece in entry['key'].split("'"):
                if not connection.execute(f'SELECT 1 FROM "tbl_1_{piece[0]}" WHERE key=? LIMIT 1', (piece,)).fetchone():
                    raise EntryError('有全拼音节不在水杉字典中，请核对读音。')
        if exists(connection, entry): return {'ok': True, 'status': 'exists', 'cacheNotified': notify_cache()}
        atomic_json(pending, entry)
        apply(connection, entry)
        pending.unlink()
    return {'ok': True, 'status': 'added', 'cacheNotified': notify_cache()}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['preview','add','backup'])
    parser.add_argument('--data-dir', type=Path, required=True)
    parser.add_argument('--dictionary-dir', type=Path, required=True)
    parser.add_argument('--state-dir', type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.command == 'backup':
            backup(args.data_dir.resolve(), args.state_dir.resolve()); result = {'ok': True, 'status': 'backed-up'}
        else:
            payload = json.loads(sys.stdin.read(4096))
            result = preview(payload.get('word'), args.dictionary_dir) if args.command == 'preview' else add(args.data_dir.resolve(), args.state_dir.resolve(), payload.get('word'), payload.get('pinyin', ''))
    except EntryError as error: result = {'ok': False, 'message': str(error)}
    except Exception: result = {'ok': False, 'message': '词库操作未完成，请保留当前内容后重试；没有自动重复提交。'}
    print(json.dumps(result, ensure_ascii=True))
    return 0 if result['ok'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
