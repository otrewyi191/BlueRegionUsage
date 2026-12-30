import http.server
import json
import os
import socket
import subprocess
import sys
import time
import unittest
import urllib.request

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
OPS_DIR = os.path.join(ROOT, "functions", "ops")
if OPS_DIR not in sys.path:
    sys.path.insert(0, OPS_DIR)

os.environ.setdefault("VEFAAS_OPS_MOCK", "1")
import vefaas_ops  # noqa: E402


class TestOpsCacheConsistency(unittest.TestCase):
    def test_expire_matching_preserves_stale_fallback(self):
        cache = vefaas_ops.TTLCache(60)
        cache.set("/v1/usage/summary?window=week#u1", {"v": 1})
        cache.set("/v1/usage/summary?window=week#u2", {"v": 2})

        self.assertIsNotNone(cache.get_fresh("/v1/usage/summary?window=week#u1"))
        cache.expire_matching(lambda k: k.endswith("#u1"))

        # Fresh read misses, but stale fallback remains intact for 5xx resilience
        self.assertIsNone(cache.get_fresh("/v1/usage/summary?window=week#u1"))
        self.assertEqual(cache.get_stale("/v1/usage/summary?window=week#u1"), {"v": 1})
        # Other consumers untouched
        self.assertEqual(cache.get_fresh("/v1/usage/summary?window=week#u2"), {"v": 2})

    def test_expire_matching_keeps_stale_when_ttl_exceeds_stale_window(self):
        # TTL >= STALE_TOLERANCE_SEC 时, 回拨时间戳会让 5xx STALE 兜底一并失效
        cache = vefaas_ops.TTLCache(600)
        cache.set("/v1/usage/summary?window=week#u1", {"v": 1})
        cache.expire_matching(lambda k: True)

        self.assertIsNone(cache.get_fresh("/v1/usage/summary?window=week#u1"))
        self.assertEqual(cache.get_stale("/v1/usage/summary?window=week#u1"), {"v": 1})

    def test_expire_wider_caches_covers_all_usage_paths(self):
        cache = vefaas_ops.TTLCache(60)
        keys = [
            "/v1/usage/summary?window=today#c1",
            "/v1/usage/summary?window=week#c1",
            "/v1/usage/summary?window=month#c1",
            "/v1/usage/by-model?window=today#c1",
            "/v1/usage/by-model?window=week#c1",
            "/v1/usage/by-model?window=month#c1",
            "/v1/usage/by-provider?window=week#c1",
            "/v1/usage/by-provider?window=month#c1",
            "/v1/usage/daily?days=14#c1",
            "/v1/usage/daily-credit?days=14#c1",
            "/v1/usage/summary?window=month#c2",
        ]
        for idx, k in enumerate(keys):
            cache.set(k, {"idx": idx})

        # today 回源: 同一消费者的三个 usage 端点宽窗口 + daily/daily-credit 全部失效
        vefaas_ops._expire_wider_caches(cache, "/v1/usage/summary", {"window": ["today"]}, "c1")
        self.assertIsNotNone(cache.get_fresh("/v1/usage/summary?window=today#c1"))
        self.assertIsNotNone(cache.get_fresh("/v1/usage/by-model?window=today#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/summary?window=week#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/summary?window=month#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/by-model?window=week#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/by-model?window=month#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/by-provider?window=week#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/by-provider?window=month#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/daily?days=14#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/daily-credit?days=14#c1"))
        # 其他消费者不受影响
        self.assertIsNotNone(cache.get_fresh("/v1/usage/summary?window=month#c2"))

        # week 回源: 只失效 month (跨端点), 不动 daily
        for k in ("/v1/usage/summary?window=week#c1", "/v1/usage/summary?window=month#c1",
                  "/v1/usage/by-model?window=month#c1", "/v1/usage/by-provider?window=month#c1",
                  "/v1/usage/daily?days=14#c1"):
            cache.set(k, {"idx": 1})
        vefaas_ops._expire_wider_caches(cache, "/v1/usage/summary", {"window": ["week"]}, "c1")
        self.assertIsNotNone(cache.get_fresh("/v1/usage/summary?window=week#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/summary?window=month#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/by-model?window=month#c1"))
        self.assertIsNone(cache.get_fresh("/v1/usage/by-provider?window=month#c1"))
        self.assertIsNotNone(cache.get_fresh("/v1/usage/daily?days=14#c1"))

    def test_canonical_cache_key_strips_fresh(self):
        k1 = vefaas_ops._canonical_cache_key("/v1/usage/summary", {"window": ["week"]}, "c1")
        k2 = vefaas_ops._canonical_cache_key("/v1/usage/summary", {"window": ["week"], "fresh": ["1"]}, "c1")
        self.assertEqual(k1, "/v1/usage/summary?window=week#c1")
        self.assertEqual(k1, k2)

    def test_allow_fresh_cooldown(self):
        cache = vefaas_ops.TTLCache(60)
        key = "/v1/usage/summary?window=month#c1"
        self.assertTrue(cache.allow_fresh(key, 2))
        self.assertFalse(cache.allow_fresh(key, 2))
        self.assertTrue(cache.allow_fresh(key, 0))

    def test_http_mock_cross_window_invalidation_and_fresh_bypass(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]

        env = os.environ.copy()
        env["VEFAAS_OPS_MOCK"] = "1"
        env["VEFAAS_PORT"] = str(port)
        env["VEFAAS_OPS_CACHE_TTL"] = "60"
        env["VEFAAS_OPS_FRESH_COOLDOWN"] = "5"

        proc = subprocess.Popen(
            [sys.executable, os.path.join(OPS_DIR, "vefaas_ops.py")],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            def get(path):
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}{path}",
                    headers={"X-Forward-Consumer": "api-key-test01"},
                )
                with urllib.request.urlopen(req, timeout=3) as resp:
                    return resp.status, resp.headers.get("X-Cache", ""), json.loads(resp.read().decode("utf-8"))

            ready = False
            deadline = time.time() + 10
            while time.time() < deadline:
                if proc.poll() is not None:
                    _, err = proc.communicate()
                    self.fail(f"Mock server exited early: {err.decode('utf-8', 'replace')}")
                try:
                    st, xcache, _ = get("/v1/usage/summary?window=week")
                    if st == 200:
                        ready = True
                        self.assertEqual(xcache, "")
                        break
                except Exception:
                    time.sleep(0.15)
            self.assertTrue(ready, "Mock server did not become ready")

            # Second week read hits cache
            _, xcache, _ = get("/v1/usage/summary?window=week")
            self.assertEqual(xcache, "HIT")

            # Fetching today summary (live miss) expires week/month summary caches
            _, xcache, _ = get("/v1/usage/summary?window=today")
            self.assertEqual(xcache, "")

            # Subsequent week read misses cache instead of returning stale HIT
            _, xcache, _ = get("/v1/usage/summary?window=week")
            self.assertEqual(xcache, "")

            # Rapid fresh=1 bypasses once (X-Cache: BYPASS), second within cooldown hits cache
            _, xcache, _ = get("/v1/usage/summary?window=week&fresh=1")
            self.assertEqual(xcache, "BYPASS")
            _, xcache, _ = get("/v1/usage/summary?window=week&fresh=1")
            self.assertEqual(xcache, "HIT")

            # 跨端点: 预热 by-model week 后, summary today 回源应使其失效
            get("/v1/usage/by-model?window=week")
            _, xcache, _ = get("/v1/usage/by-model?window=week")
            self.assertEqual(xcache, "HIT")
            _, xcache, _ = get("/v1/usage/summary?window=today&fresh=1")
            self.assertEqual(xcache, "BYPASS")
            _, xcache, _ = get("/v1/usage/by-model?window=week")
            self.assertEqual(xcache, "")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

    def test_endpoint_by_model_includes_as_of_and_span_minutes(self):
        payload = vefaas_ops.endpoint_by_model("api-key-test01", {"window": ["today"]}, None)
        self.assertIsInstance(payload.get("as_of"), int)
        self.assertGreater(payload["as_of"], 0)

        orig_now = vefaas_ops.now_ts
        try:
            vefaas_ops.now_ts = lambda: 1090
            self.assertEqual(vefaas_ops._span_since(1000), "1m")
            vefaas_ops.now_ts = lambda: 1005
            self.assertEqual(vefaas_ops._span_since(1000), "1m")
            vefaas_ops.now_ts = lambda: 1000 + 86400 + 3600 + 5
            self.assertEqual(vefaas_ops._span_since(1000), "1d1h")
            self.assertIsNotNone(vefaas_ops._mock_window_days("sum_over_time(req_tokens[1d1h])"))
        finally:
            vefaas_ops.now_ts = orig_now

    def test_today_ttl_clamping_and_effective_paths(self):
        self.assertEqual(vefaas_ops._resolve_today_cache_ttl(300, None), 300)
        self.assertEqual(vefaas_ops._resolve_today_cache_ttl(30, None), 30)
        self.assertEqual(vefaas_ops._resolve_today_cache_ttl(300, "600"), 300)
        self.assertEqual(vefaas_ops._resolve_today_cache_ttl(300, "20"), 20)
        self.assertEqual(vefaas_ops._resolve_today_cache_ttl(300, "-5"), 0)
        self.assertEqual(vefaas_ops._resolve_today_cache_ttl(0, "60"), 0)
        # 配错的环境变量不能让函数启动即崩: 非法值回退默认
        self.assertEqual(vefaas_ops._resolve_today_cache_ttl(300, "60s"), 300)

        for p, qs in (
            ("/v1/usage/summary", {"window": ["today"]}),
            ("/v1/usage/by-model", {"window": ["today"]}),
            ("/v1/usage/hourly", {}),
            ("/v1/usage/hourly-credit", {}),
            ("/v1/usage/daily", {"days": ["7"]}),
            ("/v1/usage/daily-credit", {"days": ["7"]}),
        ):
            self.assertEqual(vefaas_ops._effective_cache_ttl(p, qs), vefaas_ops.TODAY_CACHE_TTL)
        self.assertEqual(vefaas_ops._effective_cache_ttl("/v1/usage/summary", {"window": ["week"]}), vefaas_ops.CACHE_TTL)
        self.assertEqual(vefaas_ops._effective_cache_ttl("/v1/usage/by-model", {"window": ["month"]}), vefaas_ops.CACHE_TTL)

    def test_expire_matching_min_age_and_aged_reverse_invalidation(self):
        cases = [
            ("/v1/usage/summary", {"window": ["week"]}),
            ("/v1/usage/by-model", {"window": ["month"]}),
            ("/v1/usage/daily", {"days": ["7"]}),
            ("/v1/usage/daily-credit", {"days": ["7"]}),
        ]
        aged_sec = vefaas_ops.REVERSE_TODAY_MIN_AGE_SEC + 10
        for trig_path, trig_params in cases:
            cache = vefaas_ops.TTLCache(300)
            now = time.time()
            reverse_targets = [
                "/v1/usage/summary?window=today#c1",
                "/v1/usage/by-model?window=today#c1",
                "/v1/usage/hourly?#c1",
                "/v1/usage/hourly-credit?#c1",
            ]
            # daily / daily-credit 之间不再互相打穿 (同批并发回源会把刚落库的值打掉)
            daily_keys = [
                "/v1/usage/daily?days=7#c1",
                "/v1/usage/daily-credit?days=7#c1",
            ]
            # Brand-new today key (< min_age) and another consumer key must stay valid
            fresh_key = "/v1/usage/by-provider?window=today#c1"
            other_consumer = "/v1/usage/by-model?window=today#c2"
            cache.set(fresh_key, {"v": "fresh-today"})
            cache.set(other_consumer, {"v": "other-consumer"})
            cache._store[other_consumer] = (now - aged_sec, {"v": "other-consumer"})
            for k in reverse_targets + daily_keys:
                cache.set(k, {"v": k})
                cache._store[k] = (now - aged_sec, {"v": k})

            vefaas_ops._expire_wider_caches(cache, trig_path, trig_params, "c1")
            self.assertIsNotNone(cache.get_fresh(fresh_key), msg=trig_path)
            self.assertIsNotNone(cache.get_fresh(other_consumer), msg=trig_path)
            for k in reverse_targets:
                self.assertIsNone(cache.get_fresh(k), msg=f"{k} should expire on {trig_path}")
            for k in daily_keys:
                self.assertIsNotNone(cache.get_fresh(k), msg=f"{k} must stay valid on {trig_path}")

    def test_http_mock_today_ttl_cap_and_freshness_header(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]

        env = os.environ.copy()
        env["VEFAAS_OPS_MOCK"] = "1"
        env["VEFAAS_PORT"] = str(port)
        env["VEFAAS_OPS_CACHE_TTL"] = "300"
        env["VEFAAS_OPS_TODAY_CACHE_TTL"] = "1"
        env["VEFAAS_OPS_FRESH_COOLDOWN"] = "5"
        env["VEFAAS_OPS_SWR"] = "0"  # 本用例只验证 TTL 过期; SWR 行为由 test_ops_resilience 覆盖

        proc = subprocess.Popen(
            [sys.executable, os.path.join(OPS_DIR, "vefaas_ops.py")],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            def get(path):
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}{path}",
                    headers={"X-Forward-Consumer": "api-key-test01"},
                )
                with urllib.request.urlopen(req, timeout=3) as resp:
                    return resp.status, resp.headers.get("X-Cache", ""), json.loads(resp.read().decode("utf-8"))

            deadline = time.time() + 10
            ready = False
            while time.time() < deadline:
                if proc.poll() is not None:
                    self.fail("Mock server exited early")
                try:
                    st, _, sum_today = get("/v1/usage/summary?window=today")
                    if st == 200:
                        ready = True
                        self.assertEqual(sum_today["data_freshness_sec"], 1)
                        break
                except Exception:
                    time.sleep(0.15)
            self.assertTrue(ready)

            _, _, sum_month = get("/v1/usage/summary?window=month")
            self.assertEqual(sum_month["data_freshness_sec"], 300)

            get("/v1/usage/by-model?window=today")
            get("/v1/usage/daily-credit?days=7")
            get("/v1/usage/by-model?window=month")
            _, xc_t1, bm_t1 = get("/v1/usage/by-model?window=today")
            _, xc_dc1, _ = get("/v1/usage/daily-credit?days=7")
            _, xc_m1, _ = get("/v1/usage/by-model?window=month")
            self.assertEqual(xc_t1, "HIT")
            self.assertEqual(xc_dc1, "HIT")
            self.assertEqual(xc_m1, "HIT")
            self.assertIsInstance(bm_t1.get("as_of"), int)

            time.sleep(1.15)
            # 先读 month 验证长 TTL 仍命中, 再读 daily-credit / today 验证短 TTL 已过期
            _, xc_m2, _ = get("/v1/usage/by-model?window=month")
            _, xc_dc2, _ = get("/v1/usage/daily-credit?days=7")
            _, xc_t2, _ = get("/v1/usage/by-model?window=today")
            self.assertEqual(xc_m2, "HIT")
            self.assertEqual(xc_dc2, "")
            self.assertEqual(xc_t2, "")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

    def test_live_eval_ts_and_shared_endpoint_eval_ts(self):
        today0 = vefaas_ops.today_start_ts()
        orig_settle = vefaas_ops.LIVE_SETTLE_DELAY_SEC
        try:
            vefaas_ops.LIVE_SETTLE_DELAY_SEC = 15
            grid = vefaas_ops.VMP_ROUND_SEC

            def aligned(ts):
                return ts - (ts % grid) if grid > 1 else ts

            # First minute of day never crosses back into yesterday (对齐网格后仍在当日)
            self.assertGreaterEqual(vefaas_ops._live_eval_ts(today0 + 30), today0)
            self.assertEqual(vefaas_ops._live_eval_ts(today0 + 30), aligned(today0 + 30))
            self.assertEqual(vefaas_ops._live_eval_ts(today0 + 75), aligned(today0 + 75))
            # Past (60 + 15)s subtracts settlement delay, then aligns to grid
            self.assertEqual(vefaas_ops._live_eval_ts(today0 + 200), aligned(today0 + 185))
        finally:
            vefaas_ops.LIVE_SETTLE_DELAY_SEC = orig_settle

        seen_eval_ts = []
        orig_live = vefaas_ops._live_eval_ts
        orig_bd = vefaas_ops.vmp_breakdown
        orig_md = vefaas_ops.vmp_model_daily
        orig_tot = vefaas_ops.vmp_totals
        orig_prev = vefaas_ops.vmp_totals_prev
        try:
            fixed_ts = today0 + 3600
            vefaas_ops._ROUND_EVAL.clear()
            vefaas_ops._live_eval_ts = lambda now=None, fresh=False: fixed_ts
            vefaas_ops.vmp_breakdown = lambda c, w, l, auth=None, eval_ts=None: (seen_eval_ts.append(("bd", eval_ts)), [])[1]
            vefaas_ops.vmp_model_daily = lambda c, w, auth=None, eval_ts=None: (seen_eval_ts.append(("md", eval_ts)), ({}, {}, {}))[1]
            vefaas_ops.vmp_totals = lambda c, w, auth=None, eval_ts=None: (seen_eval_ts.append(("tot", eval_ts)), {})[1]
            vefaas_ops.vmp_totals_prev = lambda c, w, auth=None, eval_ts=None: (seen_eval_ts.append(("prev", eval_ts)), {})[1]

            bm = vefaas_ops.endpoint_by_model("api-key-test01", {"window": ["today"]}, None)
            sm = vefaas_ops.endpoint_summary("api-key-test01", {"window": ["today"]}, None)
            self.assertEqual(bm["as_of"], fixed_ts)
            self.assertEqual(sm["as_of"], fixed_ts)
            self.assertEqual(sorted(seen_eval_ts), sorted([("bd", fixed_ts), ("md", fixed_ts), ("tot", fixed_ts), ("prev", fixed_ts)]))
        finally:
            vefaas_ops._live_eval_ts = orig_live
            vefaas_ops.vmp_breakdown = orig_bd
            vefaas_ops.vmp_model_daily = orig_md
            vefaas_ops.vmp_totals = orig_tot
            vefaas_ops.vmp_totals_prev = orig_prev


if __name__ == "__main__":
    unittest.main()
