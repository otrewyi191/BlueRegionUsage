import json
import os
import socket
import subprocess
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
OPS_DIR = os.path.join(ROOT, "functions", "ops")
if OPS_DIR not in sys.path:
    sys.path.insert(0, OPS_DIR)

os.environ.setdefault("VEFAAS_OPS_MOCK", "1")
import vefaas_ops as ops  # noqa: E402


class TestOpsResilience(unittest.TestCase):
    def test_admission_control_is_bounded(self):
        admission = ops._AdmissionControl(2, 0)
        self.assertTrue(admission.acquire())
        self.assertTrue(admission.acquire())
        self.assertFalse(admission.acquire())
        admission.release()
        self.assertTrue(admission.acquire())
        admission.release()
        admission.release()

        unlimited = ops._AdmissionControl(0, 0)
        self.assertTrue(unlimited.acquire())
        unlimited.release()

    def test_refresh_claim_and_failure_backoff(self):
        cache = ops.TTLCache(60)
        key = "k"
        cache.set(key, {"v": 1})
        self.assertTrue(cache.claim_refresh(key))
        self.assertFalse(cache.claim_refresh(key))
        cache.finish_refresh(key, False)
        self.assertFalse(cache.claim_refresh(key), "失败后必须退避，避免每个请求都打 VMP")
        cache._refresh_after[key] = 0
        self.assertTrue(cache.claim_refresh(key))
        cache.cancel_refresh(key)
        self.assertTrue(cache.claim_refresh(key), "取消认领不写失败退避")
        cache.finish_refresh(key, True)

    def test_background_refresh_updates_cache_and_is_single_flight(self):
        cache = ops.TTLCache(60)
        key = "same-key"
        cache.set(key, {"v": 1})
        started = threading.Event()
        release = threading.Event()
        calls = {"n": 0}

        def endpoint(consumer, params, auth):
            calls["n"] += 1
            started.set()
            release.wait(timeout=2)
            return {"v": 2}

        original_admission = ops.ADMISSION
        original_sem = ops.SWR_REFRESH_SEM
        original_enabled = ops.SWR_ENABLED
        try:
            ops.ADMISSION = ops._AdmissionControl(4, 0)
            ops.SWR_REFRESH_SEM = threading.BoundedSemaphore(4)
            ops.SWR_ENABLED = True
            self.assertTrue(ops._start_background_refresh(
                cache, key, "/v1/usage/summary", endpoint, "c", {}, None))
            self.assertTrue(started.wait(timeout=1))
            self.assertFalse(ops._start_background_refresh(
                cache, key, "/v1/usage/summary", endpoint, "c", {}, None))
            release.set()
            deadline = time.time() + 2
            while time.time() < deadline and cache.get_fresh(key) != {"v": 2}:
                time.sleep(0.01)
            self.assertEqual(cache.get_fresh(key), {"v": 2})
            self.assertEqual(calls["n"], 1)
        finally:
            ops.ADMISSION = original_admission
            ops.SWR_REFRESH_SEM = original_sem
            ops.SWR_ENABLED = original_enabled

    def test_background_refresh_does_not_overwrite_newer_value(self):
        cache = ops.TTLCache(60)
        key = "race-key"
        cache.set(key, {"v": 1})
        cache._store[key] = (time.time() - 10, {"v": 1})
        started = threading.Event()
        release = threading.Event()

        def endpoint(consumer, params, auth):
            started.set()
            release.wait(timeout=2)
            return {"v": 2}

        original_admission = ops.ADMISSION
        original_sem = ops.SWR_REFRESH_SEM
        original_enabled = ops.SWR_ENABLED
        try:
            ops.ADMISSION = ops._AdmissionControl(4, 0)
            ops.SWR_REFRESH_SEM = threading.BoundedSemaphore(4)
            ops.SWR_ENABLED = True
            self.assertTrue(ops._start_background_refresh(
                cache, key, "/v1/usage/summary", endpoint, "c", {}, None))
            self.assertTrue(started.wait(timeout=1))
            cache.set(key, {"v": 3})
            release.set()
            deadline = time.time() + 2
            while time.time() < deadline and key in cache._refreshing:
                time.sleep(0.01)
            self.assertEqual(cache.get_fresh(key), {"v": 3})
        finally:
            ops.ADMISSION = original_admission
            ops.SWR_REFRESH_SEM = original_sem
            ops.SWR_ENABLED = original_enabled

    def test_http_stale_while_revalidate(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]

        env = os.environ.copy()
        env["VEFAAS_OPS_MOCK"] = "1"
        env["VEFAAS_PORT"] = str(port)
        env["VEFAAS_OPS_CACHE_TTL"] = "1"
        env["VEFAAS_OPS_STALE_MAX_AGE"] = "60"
        env["VEFAAS_OPS_SWR"] = "1"
        env["VEFAAS_OPS_SWR_RETRY_SEC"] = "1"
        proc = subprocess.Popen(
            [sys.executable, os.path.join(OPS_DIR, "vefaas_ops.py")],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            def get():
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/v1/usage/summary?window=week",
                    headers={"X-Forward-Consumer": "api-key-test01"},
                )
                with urllib.request.urlopen(req, timeout=3) as resp:
                    return resp.headers.get("X-Cache", ""), json.loads(resp.read().decode("utf-8"))

            deadline = time.time() + 10
            while time.time() < deadline:
                if proc.poll() is not None:
                    self.fail("mock server exited early")
                try:
                    xcache, _ = get()
                    if xcache == "":
                        break
                except Exception:
                    time.sleep(0.15)
            else:
                self.fail("mock server did not become ready")

            time.sleep(1.15)
            xcache, body = get()
            self.assertEqual(xcache, "STALE")
            self.assertEqual(body.get("warning"), "data_stale")

            deadline = time.time() + 2
            refreshed = False
            while time.time() < deadline:
                xcache, body = get()
                if xcache == "HIT" and body.get("warning") is None:
                    refreshed = True
                    break
                time.sleep(0.05)
            self.assertTrue(refreshed, "stale 返回后应后台刷新并在下次请求命中 HIT")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

    def test_http_admission_rejects_and_cache_hit_bypasses_it(self):
        original_cache = ops.CACHE
        original_admission = ops.ADMISSION
        server = ThreadingHTTPServer(("127.0.0.1", 0), ops.Handler)
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            ops.CACHE = ops.TTLCache(60)
            ops.ADMISSION = ops._AdmissionControl(1, 0)
            self.assertTrue(ops.ADMISSION.acquire())  # 占满唯一准入槽
            url = f"http://127.0.0.1:{server.server_address[1]}/v1/usage/summary?window=month"
            req = urllib.request.Request(
                url, headers={"X-Forward-Consumer": "api-key-test01"}
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(req, timeout=2)
            self.assertEqual(ctx.exception.code, 503)
            body = json.loads(ctx.exception.read().decode("utf-8"))
            ctx.exception.close()
            self.assertEqual(body["error"]["code"], "server_busy")

            key = ops._canonical_cache_key(
                "/v1/usage/summary", {"window": ["month"]}, "api-key-test01"
            )
            ops.CACHE.set(key, {"data": {"req_tokens": 1}})
            with urllib.request.urlopen(req, timeout=2) as resp:
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.headers.get("X-Cache"), "HIT")
        finally:
            ops.ADMISSION.release()
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)
            ops.CACHE = original_cache
            ops.ADMISSION = original_admission


if __name__ == "__main__":
    unittest.main()
