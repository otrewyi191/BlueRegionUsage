import json
import io
import os
import sys
import threading
import time
import unittest
import urllib.error
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from unittest import mock

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
OPS_DIR = os.path.join(ROOT, "functions", "ops")
if OPS_DIR not in sys.path:
    sys.path.insert(0, OPS_DIR)

os.environ.setdefault("VEFAAS_OPS_MOCK", "1")
import vefaas_ops as ops  # noqa: E402


FIXED_TS = int(datetime(2026, 12, 22, 10, 30, tzinfo=timezone(timedelta(hours=8))).timestamp())


class _FakeResponse:
    def __init__(self, payload):
        self._body = json.dumps(payload).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def read(self):
        return self._body


class TestVmpQueryBudget(unittest.TestCase):
    def setUp(self):
        ops._ROUND_EVAL.clear()
        ops._PURGE_AT.clear()

    def test_endpoint_query_counts_are_bounded(self):
        calls = []
        original = ops._vmp_get

        def counted(path, params, auth=None):
            calls.append(params.get("query", ""))
            return ops._mock_vmp_get(path, params)

        cases = [
            ("summary", 2, lambda: ops.endpoint_summary("api-key-test01", {"window": ["month"]}, None)),
            # 历史日按对齐分块走 range query: 1 窗口合计 + 4 分块 + 1 当日 instant
            ("by_model", 6, lambda: ops.endpoint_by_model("api-key-test01", {"window": ["month"]}, None)),
            ("by_provider", 1, lambda: ops.endpoint_by_provider("api-key-test01", {"window": ["month"]}, None)),
            ("performance", 1, lambda: ops.endpoint_performance(
                "api-key-test01", {"hours": ["512"], "group_by": ["model"]}, None)),
            ("daily", 5, lambda: ops.endpoint_daily("api-key-test01", {"days": ["22"]}, None)),
            ("daily_credit", 5, lambda: ops.endpoint_daily_credit("api-key-test01", {"days": ["22"]}, None)),
            ("hourly", 2, lambda: ops.endpoint_hourly("api-key-test01", {"hours": ["24"]}, None)),
            ("hourly_credit", 2, lambda: ops.endpoint_hourly_credit(
                "api-key-test01", {"hours": ["24"]}, None)),
        ]
        try:
            ops._vmp_get = counted
            with mock.patch.object(ops, "_live_eval_ts", lambda now=None, fresh=False: FIXED_TS):
                for name, expected, invoke in cases:
                    calls.clear()
                    invoke()
                    self.assertEqual(len(calls), expected, msg=name)
                    if calls:
                        self.assertIn(ops.PROMQL_METRIC_LABEL, calls[0], msg=name)
        finally:
            ops._vmp_get = original

    def test_concurrent_month_first_load_reuses_shared_daily_queries(self):
        calls = []
        original_url = ops.VMP_QUERY_URL
        original_cache = ops.VMP_QUERY_CACHE
        original_throttle = ops.VMP_THROTTLE
        original_attempts = ops.VMP_MAX_ATTEMPTS

        def fake_urlopen(req, timeout=0):
            calls.append(req.full_url)
            parsed = urllib.parse.urlparse(req.full_url)
            params = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
            result = ops._mock_vmp_get(parsed.path, params)
            return _FakeResponse({"status": "success", "data": {"result": result}})

        try:
            ops.VMP_QUERY_URL = "https://vmp.example"
            ops.VMP_QUERY_CACHE = ops._VmpQueryCache(60, 300)
            ops.VMP_THROTTLE = ops._VmpThrottle(0, 8)
            ops.VMP_MAX_ATTEMPTS = 1
            with mock.patch.object(ops, "_live_eval_ts", lambda now=None, fresh=False: FIXED_TS), \
                    mock.patch.object(ops, "_vmp_get", ops._real_vmp_get), \
                    mock.patch.object(ops.urllib.request, "urlopen", side_effect=fake_urlopen):
                jobs = [
                    lambda: ops.endpoint_summary("api-key-test01", {"window": ["month"]}, None),
                    lambda: ops.endpoint_by_model("api-key-test01", {"window": ["month"]}, None),
                    lambda: ops.endpoint_by_provider("api-key-test01", {"window": ["month"]}, None),
                    lambda: ops.endpoint_daily("api-key-test01", {"days": ["22"]}, None),
                    lambda: ops.endpoint_daily_credit("api-key-test01", {"days": ["22"]}, None),
                    lambda: ops.endpoint_performance(
                        "api-key-test01", {"hours": ["512"], "group_by": ["model"]}, None),
                ]
                with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
                    list(pool.map(lambda fn: fn(), jobs))
            # summary 2 + by-model(1 窗口合计 + 4 分块 + 1 当日) + performance 1 = 9
            # by-provider / daily / daily-credit 全部命中原始查询缓存, 不再回源。
            self.assertEqual(len(calls), 9)
        finally:
            ops.VMP_QUERY_URL = original_url
            ops.VMP_QUERY_CACHE = original_cache
            ops.VMP_THROTTLE = original_throttle
            ops.VMP_MAX_ATTEMPTS = original_attempts

    def test_concurrent_today_first_load_stays_bounded(self):
        calls = []
        original_url = ops.VMP_QUERY_URL
        original_cache = ops.VMP_QUERY_CACHE
        original_throttle = ops.VMP_THROTTLE
        original_attempts = ops.VMP_MAX_ATTEMPTS

        def fake_urlopen(req, timeout=0):
            calls.append(req.full_url)
            parsed = urllib.parse.urlparse(req.full_url)
            params = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
            result = ops._mock_vmp_get(parsed.path, params)
            return _FakeResponse({"status": "success", "data": {"result": result}})

        try:
            ops.VMP_QUERY_URL = "https://vmp.example"
            ops.VMP_QUERY_CACHE = ops._VmpQueryCache(60, 300)
            ops.VMP_THROTTLE = ops._VmpThrottle(0, 16)
            ops.VMP_MAX_ATTEMPTS = 1
            with mock.patch.object(ops, "_live_eval_ts", lambda now=None, fresh=False: FIXED_TS), \
                    mock.patch.object(ops, "_vmp_get", ops._real_vmp_get), \
                    mock.patch.object(ops.urllib.request, "urlopen", side_effect=fake_urlopen):
                jobs = [
                    lambda: ops.endpoint_summary("api-key-test01", {"window": ["today"]}, None),
                    lambda: ops.endpoint_by_model("api-key-test01", {"window": ["today"]}, None),
                    lambda: ops.endpoint_by_provider("api-key-test01", {"window": ["today"]}, None),
                    lambda: ops.endpoint_performance(
                        "api-key-test01", {"hours": ["24"], "group_by": ["model"]}, None),
                    lambda: ops.endpoint_daily("api-key-test01", {"days": ["14"]}, None),
                    lambda: ops.endpoint_daily_credit("api-key-test01", {"days": ["14"]}, None),
                    lambda: ops.endpoint_hourly("api-key-test01", {}, None),
                    lambda: ops.endpoint_hourly_credit("api-key-test01", {}, None),
                    lambda: ops.endpoint_by_model("api-key-test01", {"window": ["month"]}, None),
                ]
                with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
                    list(pool.map(lambda fn: fn(), jobs))
            # 旧面板一次今日首屏并发 9 个接口, 合并去重 (历史日走分块 range) 后只有 13 次原始 VMP 查询。
            self.assertEqual(len(calls), 13)
        finally:
            ops.VMP_QUERY_URL = original_url
            ops.VMP_QUERY_CACHE = original_cache
            ops.VMP_THROTTLE = original_throttle
            ops.VMP_MAX_ATTEMPTS = original_attempts

    def test_raw_query_cache_and_429_retry(self):
        original_url = ops.VMP_QUERY_URL
        original_cache = ops.VMP_QUERY_CACHE
        original_throttle = ops.VMP_THROTTLE
        original_attempts = ops.VMP_MAX_ATTEMPTS
        sleeps = []
        attempts = {"n": 0}
        clock = {"now": 1000.0}

        def fake_urlopen(req, timeout=0):
            attempts["n"] += 1
            if attempts["n"] == 1:
                raise urllib.error.HTTPError(
                    req.full_url, 429, "Too Many Requests", {"Retry-After": "1"}, io.BytesIO(b""))
            return _FakeResponse({
                "status": "success",
                "data": {"result": [{"metric": {"bru_metric": "req_tokens"}, "value": [1, "2"]}]},
            })

        try:
            ops.VMP_QUERY_URL = "https://vmp.example"
            ops.VMP_QUERY_CACHE = ops._VmpQueryCache(60, 300)
            ops.VMP_THROTTLE = ops._VmpThrottle(0, 1)
            ops.VMP_MAX_ATTEMPTS = 2

            def fake_sleep(sec):
                sleeps.append(sec)
                clock["now"] += sec

            with mock.patch.object(ops.urllib.request, "urlopen", side_effect=fake_urlopen), \
                    mock.patch.object(ops.time, "sleep", side_effect=fake_sleep), \
                    mock.patch.object(ops.time, "monotonic", side_effect=lambda: clock["now"]):
                params = {"query": "sum_over_time(req_tokens[1m])", "time": str(FIXED_TS)}
                first = ops._real_vmp_get("/api/v1/query", params)
                second = ops._real_vmp_get("/api/v1/query", params)
            self.assertEqual(attempts["n"], 2, "429 仍重试一次 (可用性优先)")
            self.assertEqual(first, second, "成功结果进原始缓存, 第二次不再回源")
            self.assertTrue(any(sec >= 0.9 for sec in sleeps))
        finally:
            ops.VMP_QUERY_URL = original_url
            ops.VMP_QUERY_CACHE = original_cache
            ops.VMP_THROTTLE = original_throttle
            ops.VMP_MAX_ATTEMPTS = original_attempts

    def test_vmp_call_deadline_bounds_timeout_retries(self):
        original_url = ops.VMP_QUERY_URL
        original_cache = ops.VMP_QUERY_CACHE
        original_throttle = ops.VMP_THROTTLE
        original_attempts = ops.VMP_MAX_ATTEMPTS
        original_deadline = ops.VMP_CALL_DEADLINE_SEC
        clock = {"now": 1000.0}
        attempts = {"n": 0}

        def fake_urlopen(req, timeout=0):
            attempts["n"] += 1
            clock["now"] += timeout
            raise TimeoutError("slow vmp")

        def fake_sleep(sec):
            clock["now"] += sec

        try:
            ops.VMP_QUERY_URL = "https://vmp.example"
            ops.VMP_QUERY_CACHE = ops._VmpQueryCache(60, 300)
            ops.VMP_THROTTLE = ops._VmpThrottle(0, 4)
            ops.VMP_MAX_ATTEMPTS = 3
            ops.VMP_CALL_DEADLINE_SEC = 2.5
            with mock.patch.object(ops.urllib.request, "urlopen", side_effect=fake_urlopen), \
                    mock.patch.object(ops.time, "sleep", side_effect=fake_sleep), \
                    mock.patch.object(ops.time, "monotonic", side_effect=lambda: clock["now"]):
                started = clock["now"]
                with self.assertRaises(ops.ApiError):
                    ops._real_vmp_get("/api/v1/query", {"query": "slow"})
                elapsed = clock["now"] - started
            self.assertEqual(attempts["n"], 1)
            self.assertLessEqual(elapsed, 2.6)
        finally:
            ops.VMP_QUERY_URL = original_url
            ops.VMP_QUERY_CACHE = original_cache
            ops.VMP_THROTTLE = original_throttle
            ops.VMP_MAX_ATTEMPTS = original_attempts
            ops.VMP_CALL_DEADLINE_SEC = original_deadline

    def test_throttle_cooldown_wait_does_not_hold_concurrency_slot(self):
        throttle = ops._VmpThrottle(0, 1)
        throttle.cool_down(0.15)
        started = threading.Event()
        acquired = threading.Event()

        def worker():
            started.set()
            throttle.acquire(deadline=time.monotonic() + 1)
            acquired.set()

        thread = threading.Thread(target=worker)
        thread.start()
        self.assertTrue(started.wait(timeout=1))
        time.sleep(0.02)
        # worker 还在等冷却时间, 但并发槽必须保持空闲
        self.assertTrue(throttle._sem.acquire(blocking=False))
        throttle._sem.release()
        thread.join(timeout=1)
        self.assertTrue(acquired.is_set())
        throttle.release()

    def test_hourly_history_and_current_queries_run_in_parallel(self):
        for fn in (ops.vmp_hourly, ops.vmp_hourly_credit):
            barrier = threading.Barrier(2)

            def fake_range(*args, **kwargs):
                barrier.wait(timeout=1)
                return []

            def fake_instant(*args, **kwargs):
                barrier.wait(timeout=1)
                return []

            with mock.patch.object(ops, "vmp_query_range", side_effect=fake_range), \
                    mock.patch.object(ops, "vmp_instant", side_effect=fake_instant):
                fn("api-key-test01", 2, eval_ts=FIXED_TS)

    def test_inflight_duplicate_queries_are_coalesced(self):
        original_url = ops.VMP_QUERY_URL
        original_cache = ops.VMP_QUERY_CACHE
        original_throttle = ops.VMP_THROTTLE
        original_attempts = ops.VMP_MAX_ATTEMPTS
        started = threading.Event()
        release = threading.Event()
        calls = {"n": 0}

        def fake_urlopen(req, timeout=0):
            calls["n"] += 1
            started.set()
            release.wait(timeout=3)
            return _FakeResponse({
                "status": "success",
                "data": {"result": [{"metric": {}, "value": [1, "3"]}]},
            })

        results = []

        def worker():
            results.append(ops._real_vmp_get(
                "/api/v1/query", {"query": "same-query", "time": str(FIXED_TS)}))

        try:
            ops.VMP_QUERY_URL = "https://vmp.example"
            ops.VMP_QUERY_CACHE = ops._VmpQueryCache(60, 300)
            ops.VMP_THROTTLE = ops._VmpThrottle(0, 4)
            ops.VMP_MAX_ATTEMPTS = 1
            with mock.patch.object(ops.urllib.request, "urlopen", side_effect=fake_urlopen):
                first = threading.Thread(target=worker)
                second = threading.Thread(target=worker)
                first.start()
                self.assertTrue(started.wait(timeout=2))
                second.start()
                release.set()
                first.join(timeout=3)
                second.join(timeout=3)
            self.assertEqual(calls["n"], 1)
            self.assertEqual(len(results), 2)
            self.assertEqual(results[0], results[1])
        finally:
            ops.VMP_QUERY_URL = original_url
            ops.VMP_QUERY_CACHE = original_cache
            ops.VMP_THROTTLE = original_throttle
            ops.VMP_MAX_ATTEMPTS = original_attempts


class TestBundleHardening(unittest.TestCase):
    """补强: 批量解析静默归零保护 / 原始缓存穿透 / single-flight 不重复回源 / hourly-credit 口径"""

    def test_missing_metric_label_raises_instead_of_silent_zero(self):
        rows = [{"metric": {"model": "m-a"}, "value": [1, "2"]}]
        for parser in (ops._vector_metric_values, ops._vector_metric_pairs, ops._range_metric_series):
            with self.assertRaises(ops.ApiError, msg=parser.__name__):
                parser(rows)
        with self.assertRaises(ops.ApiError):
            ops._vector_metric_by_label(rows, "model")
        # 无流量 (空结果) 不算异常
        self.assertEqual(ops._vector_metric_values([]), {})

    def test_purge_makes_raw_cache_reload(self):
        cache = ops._VmpQueryCache(60, 300)
        calls = {"n": 0}

        def loader():
            calls["n"] += 1
            return ["v"]

        params = {"query": "q", "time": str(FIXED_TS)}
        cache.get_or_load("/api/v1/query", params, loader)
        cache.get_or_load("/api/v1/query", params, loader)
        self.assertEqual(calls["n"], 1)
        cache.purge()
        cache.get_or_load("/api/v1/query", params, loader)
        self.assertEqual(calls["n"], 2, "purge 后必须回源")

    def test_waiter_times_out_without_duplicate_load(self):
        cache = ops._VmpQueryCache(60, 300)
        started = threading.Event()
        release = threading.Event()
        calls = {"n": 0}
        results = []
        errors = []

        def loader():
            calls["n"] += 1
            started.set()
            release.wait(timeout=5)
            return ["v"]

        def worker():
            try:
                results.append(cache.get_or_load("/api/v1/query", {"query": "q-wait"}, loader))
            except Exception as exc:
                errors.append(exc)

        with mock.patch.object(ops, "VMP_QUERY_WAIT_SEC", 0.2):
            leader = threading.Thread(target=worker)
            leader.start()
            self.assertTrue(started.wait(timeout=2))
            waiter = threading.Thread(target=worker)
            waiter.start()
            waiter.join(timeout=3)
            release.set()
            leader.join(timeout=3)
            waiter.join(timeout=3)
        self.assertEqual(calls["n"], 1, "等待超时不得再发一条重复查询")
        self.assertEqual(len(results), 1)
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], ops.ApiError)

    def test_hourly_credit_skips_unlabelled_pairs(self):
        ts = FIXED_TS
        hour0 = ts - (ts % 3600)
        start = hour0 - 3600

        def fake_range(q, rng_start, rng_end, step, auth=None):
            rows = []
            for key in ("req_tokens", "rsp_tokens", "cached_tokens"):
                rows.append({"metric": {"bru_metric": key, "model": "m-a", "provider": "智谱"},
                             "values": [[rng_start, "100"]]})
                rows.append({"metric": {"bru_metric": key, "model": "m-a", "provider": ""},
                             "values": [[rng_start, "50"]]})
            return rows

        with mock.patch.object(ops, "vmp_query_range", fake_range), \
                mock.patch.object(ops, "vmp_instant", lambda *a, **k: []):
            out = ops.vmp_hourly_credit("api-key-test01", 2, None, ts)
        self.assertEqual(out[0]["ts"], start)
        self.assertTrue(all(g["provider"] for g in out[0]["groups"]), "缺 label 流量不应进 groups")

    def test_hourly_credit_all_unlabelled_is_zero_not_none(self):
        ts = FIXED_TS

        def fake_range(q, rng_start, rng_end, step, auth=None):
            return [{"metric": {"bru_metric": key, "model": "", "provider": ""},
                     "values": [[rng_start, "50"]]}
                    for key in ("req_tokens", "rsp_tokens", "cached_tokens")]

        with mock.patch.object(ops, "vmp_query_range", fake_range), \
                mock.patch.object(ops, "vmp_instant", lambda *a, **k: []):
            out = ops.vmp_hourly_credit("api-key-test01", 2, None, ts)
        self.assertEqual(out[0]["groups"], [])
        self.assertEqual(out[0]["credit"], 0.0, "全缺 label 应与空桶一致为 0.0, 不能断线")


class TestSharedEvalTs(unittest.TestCase):
    """同一轮面板加载共用评估时刻: 各端点生成完全相同的 (query, time), 原始查询缓存才能跨端点复用"""

    def setUp(self):
        ops._ROUND_EVAL.clear()
        ops._PURGE_AT.clear()

    def test_endpoints_in_one_round_emit_identical_queries(self):
        base = ops.today_start_ts(FIXED_TS) + 5 * 3600
        holder = {"now": base + 3}
        sink_instant = []
        sink_range = []

        def fake_instant(q, ts, auth=None):
            sink_instant.append((q, int(ts)))
            return []

        def fake_range(q, start, end, step, auth=None):
            sink_range.append((q, int(start), int(end), int(step)))
            return []

        with mock.patch.object(ops, "now_ts", side_effect=lambda: holder["now"]), \
                mock.patch.object(ops, "vmp_instant", side_effect=fake_instant), \
                mock.patch.object(ops, "vmp_query_range", side_effect=fake_range):
            ops.endpoint_daily("api-key-test01", {"days": ["2"]}, None)
            holder["now"] = base + 17
            ops.endpoint_daily_credit("api-key-test01", {"days": ["2"]}, None)
            holder["now"] = base + 9
            ops.endpoint_by_model("api-key-test01", {"window": ["today"]}, None)
            holder["now"] = base + 11
            ops.endpoint_by_provider("api-key-test01", {"window": ["today"]}, None)

        self.assertEqual(len(sink_instant), 5,
                         "daily 1 + daily_credit 1 + by_model 2 + by_provider 1 (历史日走 range)")
        self.assertEqual(len(set(sink_instant)), 1,
                         "当日桶与 today 窗口合计本就是同一条查询 (同窗口同评估点)")
        self.assertEqual(len(sink_range), 2, "daily 与 daily-credit 各 1 条分块 range")
        self.assertEqual(len(set(sink_range)), 1, "同一分块的 range 参数完全一致, 可复用原始缓存")

    def test_fresh_shares_its_own_round(self):
        base = ops.today_start_ts(FIXED_TS) + 5 * 3600
        holder = {"now": base + 3}
        with mock.patch.object(ops, "now_ts", side_effect=lambda: holder["now"]):
            normal1 = ops._round_eval_ts("api-key-test01", {})
            holder["now"] = base + 17
            normal2 = ops._round_eval_ts("api-key-test01", {})
            fresh1 = ops._round_eval_ts("api-key-test01", {"fresh": ["1"]})
            holder["now"] = base + 19
            fresh2 = ops._round_eval_ts("api-key-test01", {"fresh": ["1"]})
            normal3 = ops._round_eval_ts("api-key-test01", {})
        self.assertEqual(normal1, normal2, "普通轮次内复用同一评估点")
        self.assertEqual(fresh1, fresh2, "fresh 轮次内复用 —— 手动刷新这一轮也能跨端点去重")
        self.assertNotEqual(fresh1, normal1, "fresh 单独成轮, 取当前精确时刻")
        self.assertEqual(normal1, normal3, "普通请求不复用 fresh 轮次")

    def test_purge_is_throttled_per_consumer(self):
        cache = ops._VmpQueryCache(60, 300)
        original = ops.VMP_QUERY_CACHE
        purges = {"n": 0}
        try:
            ops.VMP_QUERY_CACHE = cache
            real_purge = cache.purge

            def counted_purge():
                purges["n"] += 1
                real_purge()

            cache.purge = counted_purge
            self.assertTrue(ops._purge_raw_once("api-key-a"))
            self.assertFalse(ops._purge_raw_once("api-key-a"), "同一轮内不重复清空原始缓存")
            self.assertTrue(ops._purge_raw_once("api-key-b"), "不同 consumer 各自清一次")
            self.assertEqual(purges["n"], 2)
        finally:
            ops.VMP_QUERY_CACHE = original
            ops._PURGE_AT.clear()

    def test_round_is_per_consumer_and_expires(self):
        base = ops.today_start_ts(FIXED_TS) + 5 * 3600
        holder = {"now": base + 3}
        with mock.patch.object(ops, "now_ts", side_effect=lambda: holder["now"]):
            a1 = ops._round_eval_ts("api-key-a", {})
            holder["now"] = base + 17
            b1 = ops._round_eval_ts("api-key-b", {})
            a_still = ops._round_eval_ts("api-key-a", {})
            holder["now"] = base + 3 + ops.VMP_ROUND_SEC + 5
            a2 = ops._round_eval_ts("api-key-a", {})
        self.assertEqual(a1, a_still)
        self.assertNotEqual(a1, b1, "不同 consumer 各自定格")
        self.assertNotEqual(a1, a2, "超出轮次窗口后重新定格")

    def test_grid_alignment_and_midnight_guard(self):
        base = ops.today_start_ts(FIXED_TS)
        mid = base + 5 * 3600 + 7
        ts = ops._live_eval_ts(now=mid)
        self.assertEqual(ts % ops.VMP_ROUND_SEC, 0, "评估点对齐到网格")
        self.assertGreaterEqual(ts, base)
        self.assertGreaterEqual(ops._live_eval_ts(now=base + 30), base, "零点首分钟不得跨回前一日")
        with mock.patch.object(ops, "VMP_ROUND_SEC", 0):
            self.assertEqual(ops._live_eval_ts(now=mid), mid - ops.LIVE_SETTLE_DELAY_SEC)


class _FakeDailyVmp:
    """按 (日, 指标, model, provider) 造数; instant 与 range 两条路必须给出同一份数据"""

    def __init__(self, today0, days):
        self.today0 = today0
        self.values = {}
        for i in range(days):
            ds = today0 - i * 86400
            for key in ("req_tokens", "rsp_tokens", "cached_tokens", "request_count"):
                self.values[(ds, key, "glm-5.4", "智谱")] = 100.0 + i
                self.values[(ds, key, "m-unlabelled", "")] = 10.0 + i
        self.instant_calls = []
        self.range_calls = []

    def _rows_for_day(self, ds, ts):
        return [
            {"metric": {ops.PROMQL_METRIC_LABEL: key, "model": model, "provider": provider},
             "value": [ts, str(val)]}
            for (d, key, model, provider), val in self.values.items() if d == ds
        ]

    def instant(self, q, ts=None, auth=None):
        self.instant_calls.append((q, ts))
        ds = ts - 86400 if "[1d]" in q else self.today0
        return self._rows_for_day(ds, ts)

    def query_range(self, q, start, end, step, auth=None):
        self.range_calls.append((q, start, end, step))
        series = {}
        t = start
        while t <= end:
            ds = t - 86400
            for (d, key, model, provider), val in self.values.items():
                if d != ds:
                    continue
                item = series.setdefault((key, model, provider), {
                    "metric": {ops.PROMQL_METRIC_LABEL: key, "model": model, "provider": provider},
                    "values": [],
                })
                item["values"].append([t, str(val)])
            t += step
        return list(series.values())


class TestDailyRange(unittest.TestCase):
    """逐日明细改用对齐分块 range query: 结果必须与逐日 instant 完全一致, 查询数显著下降"""

    def setUp(self):
        ops._ROUND_EVAL.clear()
        ops._PURGE_AT.clear()

    def _collect(self, mode, today0):
        fake = _FakeDailyVmp(today0, 40)
        with mock.patch.object(ops, "VMP_DAILY_RANGE", mode), \
                mock.patch.object(ops, "vmp_instant", fake.instant), \
                mock.patch.object(ops, "vmp_query_range", fake.query_range):
            daily = ops.vmp_daily("api-key-test01", 14, None, FIXED_TS)
            credit = ops.vmp_daily_credit("api-key-test01", 14, None, FIXED_TS)
            by_model, by_pair, pair_counts = ops.vmp_model_daily("api-key-test01", "month", None, FIXED_TS)
        return fake, daily, credit, by_model, by_pair, pair_counts

    def test_range_and_instant_paths_are_identical(self):
        today0 = ops.today_start_ts(FIXED_TS)
        fake_r, daily_r, credit_r, model_r, pair_r, cnt_r = self._collect(1, today0)
        fake_i, daily_i, credit_i, model_i, pair_i, cnt_i = self._collect(0, today0)
        self.assertEqual(daily_r, daily_i, "daily 两条路结果必须一致")
        self.assertEqual(credit_r, credit_i, "daily-credit 两条路结果必须一致")
        self.assertEqual(model_r, model_i, "by-model 逐日明细两条路结果必须一致")
        self.assertEqual(pair_r, pair_i, "by-model 厂商拆分两条路结果必须一致")
        self.assertEqual(cnt_r, cnt_i, "by-model 厂商级请求数两条路结果必须一致")
        self.assertLess(len(fake_r.range_calls) + len(fake_r.instant_calls),
                        len(fake_i.instant_calls),
                        "range 路的查询数必须显著少于逐日 instant")

    def test_chunks_are_aligned_and_shared_across_callers(self):
        today0 = ops.today_start_ts(FIXED_TS)
        fake = _FakeDailyVmp(today0, 40)
        with mock.patch.object(ops, "VMP_DAILY_RANGE", 1), \
                mock.patch.object(ops, "vmp_instant", fake.instant), \
                mock.patch.object(ops, "vmp_query_range", fake.query_range):
            ops.vmp_daily("api-key-test01", 14, None, FIXED_TS)
            daily_chunks = {(start, end, step) for _q, start, end, step in fake.range_calls}
            fake.range_calls.clear()
            ops.vmp_model_daily("api-key-test01", "month", None, FIXED_TS)
            month_chunks = {(start, end, step) for _q, start, end, step in fake.range_calls}
        span = ops.VMP_RANGE_CHUNK_DAYS * 86400
        self.assertTrue(daily_chunks, "已完结日应走 range query")
        for start, end, step in daily_chunks | month_chunks:
            self.assertEqual(step, 86400)
            self.assertEqual(start % 86400, ops._DAY_ORIGIN % 86400, "step 起点必须是本地日零点")
            self.assertEqual((start - 86400 - ops._DAY_ORIGIN) % span, 0, "分块起点必须对齐网格")
        self.assertTrue(daily_chunks <= month_chunks, "daily 的分块应被 by-model(month) 完全覆盖")


if __name__ == "__main__":
    unittest.main()
