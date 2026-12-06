"""Synthetic SQLite fixtures; never open the user's IME or input history."""
from pathlib import Path
import importlib.util
import json
import sqlite3
import tempfile
import unittest
from contextlib import contextmanager, closing

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('shui_quick_add', ROOT / 'ime/quick_add.py')
ime = importlib.util.module_from_spec(spec); spec.loader.exec_module(ime)


@contextmanager
def database(path):
    connection=sqlite3.connect(path)
    try:
        with connection: yield connection
    finally: connection.close()


class QuickAddTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.root = Path(self.temp.name)
        self.data = self.root / 'data'; self.data.mkdir(); (self.data / '.metasequoiaime-data').touch()
        self.state = self.root / 'state'; self.state.mkdir()
        with database(self.data / 'msime.db') as db:
            for table in ['tbl_2_y','tbl_4_y','tbl_1_y','tbl_1_z','tbl_1_d']:
                db.execute(f'CREATE TABLE {table}(key TEXT,jp TEXT,value TEXT,weight INTEGER)')
            for table, key in [('tbl_1_y','yu'),('tbl_1_z','zhi'),('tbl_1_d','dian'),('tbl_1_y','ya')]:
                db.execute(f'INSERT INTO {table} VALUES(?,?,?,?)',(key,key[0],'字',1))
        with database(self.data / 'msime_user.db') as db:
            db.execute("CREATE TABLE user_dictionary_operations(dictionary TEXT,key TEXT,value TEXT,operation TEXT,weight INTEGER,display TEXT,user_inserted INTEGER,updated_at INTEGER DEFAULT(unixepoch()),PRIMARY KEY(dictionary,key,value))")
        with database(self.data / 'english.db') as db:
            db.execute('CREATE TABLE english_words(word TEXT,display TEXT,weight INTEGER,PRIMARY KEY(word,display))')
        ime.backup(self.data, self.state)

    def tearDown(self): self.temp.cleanup()

    def test_local_annotation_and_validation(self):
        folder = self.root / 'mandarin'; folder.mkdir()
        (folder / 'word.txt').write_text('阈:yù\n值:zhí\n电:diàn\n压:yā\n',encoding='utf-8')
        (folder / 'phrases_dict.txt').write_text('',encoding='utf-8'); (folder / 'user_dict.txt').write_text('',encoding='utf-8')
        self.assertEqual(ime.preview('阈 值电压',folder)['pinyin'],"yu'zhi'dian'ya")
        self.assertEqual(ime.syllable('lǜ'),'lv')
        for text in ['a', 'one two', 'x; DROP TABLE foo', 'SiO₂', '字']:
            with self.assertRaises(ime.EntryError): ime.normalize_word(text)
        with self.assertRaises(ime.EntryError): ime.plan('阈值电压', 'yu zhi')

    def test_add_duplicate_and_user_journal(self):
        result = ime.add(self.data,self.state,'阈值电压',"yu'zhi'dian'ya")
        self.assertEqual(result['status'],'added')
        with database(self.data / 'msime.db') as db:
            db.execute('UPDATE tbl_4_y SET weight=123 WHERE value=?',('阈值电压',))
        self.assertEqual(ime.add(self.data,self.state,'阈值电压',"yu'zhi'dian'ya")['status'],'exists')
        with database(self.data / 'msime.db') as db:
            self.assertEqual(db.execute('SELECT weight FROM tbl_4_y').fetchone()[0],123)
        with database(self.data / 'msime_user.db') as db:
            self.assertEqual(db.execute('SELECT dictionary,operation,user_inserted FROM user_dictionary_operations').fetchone(),('pinyin','upsert',1))
        self.assertFalse((self.state / 'pending-entry.json').exists())

    def test_english_and_intent_recovery(self):
        entry=ime.plan('MOSFET','');ime.atomic_json(self.state/'pending-entry.json',entry)
        self.assertEqual(ime.add(self.data,self.state,'CMOS','')['status'],'added')
        with database(self.data/'english.db') as db:
            self.assertEqual(db.execute('SELECT word,display FROM english_words ORDER BY word').fetchall(),[('cmos','CMOS'),('mosfet','MOSFET')])

    def test_schema_mismatch_and_failed_transaction(self):
        entry=ime.plan('阈值',"yu'zhi")
        with closing(ime.connect(self.data,entry)) as db:
            db.execute('DROP TABLE personal.user_dictionary_operations')
            with self.assertRaises(sqlite3.OperationalError): ime.apply(db,entry)
            self.assertFalse(ime.exists(db,entry),'failed journal insert rolls back the dictionary insert')
        with self.assertRaises(ime.EntryError): ime.add(self.data,self.state,'阈值',"yu'zhi")

    def test_unknown_syllable_and_missing_backup(self):
        with self.assertRaises(ime.EntryError): ime.add(self.data,self.state,'阈值',"yu'zzz")
        (self.state/'backup-complete.json').unlink()
        with self.assertRaises(ime.EntryError): ime.add(self.data,self.state,'阈值',"yu'zhi")


if __name__ == '__main__': unittest.main()
