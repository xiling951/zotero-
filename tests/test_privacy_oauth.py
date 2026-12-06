"""Publication checks for OAuth payloads and nested protected credential stores."""
from pathlib import Path
import importlib.util
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('privacy_scan', ROOT / 'tools/privacy_scan.py')
scanner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scanner)


class OAuthPublicationTests(unittest.TestCase):
    def test_jwt_and_authorization_links(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            header = 'eyJ' + 'A' * 20
            payload = 'eyJ' + 'B' * 30
            signature = 'C' * 40
            (root / 'leak.txt').write_text(header + '.' + payload + '.' + signature)
            (root / 'link.md').write_text('https://auth.openai.com/api/accounts/authorize?id_token_hint=' + header + '.' + payload + '.' + signature)
            result = scanner.scan(root, [])
            kinds = {f['kind'] for f in result['findings']}
            self.assertIn('jwt_credential_pattern', kinds)
            self.assertIn('oauth_authorization_url', kinds)
            self.assertNotIn(header, str(result), 'report must not echo detected values')

    def test_encrypted_stores_inside_plugins_are_blocked(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with zipfile.ZipFile(root / 'bad.xpi', 'w') as archive:
                archive.writestr('profile/logins.json', '{"encryptedPassword":"opaque"}')
                archive.writestr('profile/key4.db', b'opaque encrypted store')
            result = scanner.scan(root, [])
            self.assertFalse(result['passed'])
            self.assertEqual(len([f for f in result['findings'] if f['kind'] == 'protected_runtime_store']), 2)

    def test_source_field_names_and_synthetic_examples_are_not_secrets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'implementation.js').write_text("const fields = ['access_token','refresh_token']; const value = 'synthetic-not-a-real-token';")
            self.assertTrue(scanner.scan(root, [])['passed'])


if __name__ == '__main__':
    unittest.main()
