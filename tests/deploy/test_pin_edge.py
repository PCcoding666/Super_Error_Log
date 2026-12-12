"""Offline response-boundary and deadline tests for #319."""
import importlib.util
import json
from pathlib import Path
import ssl
import time
import unittest
from unittest.mock import Mock, patch

def _load():
    path = Path(__file__).resolve().parents[2] / 'deploy/ci/origin_version.py'
    spec = importlib.util.spec_from_file_location('tested_origin', path)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m

class PinnedConnectionChecks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = _load()

    def setUp(self):
        m = self.m
        self.body = json.dumps({'commit': 'a' * 40, 'run': '1-1'}).encode()
        self.cert = ssl.PEM_cert_to_DER_cert(m._CERT_PATH.read_text())
        self.connection = patch.object(m, '_HTTPSConnection', autospec=True)
        create = self.connection.start()
        self.addCleanup(self.connection.stop)
        self.conn = create.return_value
        # Explicit mock of the TLS peer and HTTP framing. No socket ever connects.
        self.sock = self.conn.sock = Mock()
        self.sock.getpeercert.side_effect = self.identity
        self.response = self.conn.getresponse.return_value
        self.response.status = 200
        self.response.length = 0
        self.response.read1.side_effect = [self.body, b'']

    def identity(self, binary_form=False):
        return self.cert if binary_form else {'subjectAltName': (('IP Address', self.m.FIXED_IP),)}

    def test_identity_must_match_before_any_bytes_are_sent(self):
        self.cert = b'other leaf'
        with self.assertRaises(self.m.PinnedVersionError):
            self.m.read_pinned_version()
        self.conn.request.assert_not_called()
        self.conn.close.assert_called()

    def test_duplicate_run_is_not_a_version(self):
        self.response.read1.side_effect = [b'{"run":"2-1",'+self.body[1:], b'']
        with self.assertRaises(self.m.PinnedVersionError):
            self.m.read_pinned_version()

    def test_early_eof_even_after_valid_json_is_not_a_complete_response(self):
        self.response.length = 12  # Content-Length still promises twelve bytes.
        with self.assertRaises(self.m.PinnedVersionError):
            self.m.read_pinned_version()

    def test_header_wait_cannot_exhaust_its_budget_and_still_succeed(self):
        def stalled():
            time.sleep(.45)
            return self.response
        self.conn.getresponse.side_effect = stalled
        start = time.monotonic()
        with patch.object(self.m, 'TOTAL_BUDGET', .08):
            with self.assertRaises(self.m.PinnedVersionError):
                self.m.read_pinned_version()
        self.assertLess(time.monotonic() - start, .35)
        self.conn.close.assert_called()

