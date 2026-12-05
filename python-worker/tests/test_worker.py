import os
import unittest
from fastapi.testclient import TestClient

import App as worker_app


class TestPythonWorkerSecurity(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(worker_app.app)

    def test_health_endpoint(self):
        res = self.client.get("/health")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json(), {"status": "healthy"})

    def test_extract_fails_closed_without_secret_configured(self):
        original = worker_app.INTERNAL_WORKER_SECRET
        try:
            worker_app.INTERNAL_WORKER_SECRET = ""
            res = self.client.post(
                "/extract",
                files={"file": ("test.pdf", b"%PDF-1.4", "application/pdf")},
            )
            self.assertEqual(res.status_code, 500)
        finally:
            worker_app.INTERNAL_WORKER_SECRET = original

    def test_extract_rejects_invalid_secret(self):
        original = worker_app.INTERNAL_WORKER_SECRET
        try:
            worker_app.INTERNAL_WORKER_SECRET = "super-secret-value"
            res = self.client.post(
                "/extract",
                headers={"x-internal-secret": "wrong-secret"},
                files={"file": ("test.pdf", b"%PDF-1.4", "application/pdf")},
            )
            self.assertEqual(res.status_code, 401)
        finally:
            worker_app.INTERNAL_WORKER_SECRET = original

    def test_extract_rejects_unsupported_extension(self):
        original = worker_app.INTERNAL_WORKER_SECRET
        try:
            worker_app.INTERNAL_WORKER_SECRET = "super-secret-value"
            res = self.client.post(
                "/extract",
                headers={"x-internal-secret": "super-secret-value"},
                files={"file": ("script.sh", b"echo hi", "text/plain")},
            )
            self.assertEqual(res.status_code, 400)
        finally:
            worker_app.INTERNAL_WORKER_SECRET = original


if __name__ == "__main__":
    unittest.main()
