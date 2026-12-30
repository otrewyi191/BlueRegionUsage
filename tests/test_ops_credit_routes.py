import os
import sys
import unittest
from unittest import mock

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
OPS_DIR = os.path.join(ROOT, "functions", "ops")
if OPS_DIR not in sys.path:
    sys.path.insert(0, OPS_DIR)
os.environ.setdefault("VEFAAS_OPS_MOCK", "1")

import vefaas_ops as ops  # noqa: E402


CATALOG = {
    "m-a": [{"from": "2026-01-01", "input": 2, "cached": 0.04, "output": 8}],
    "m-b": [{"from": "2026-01-01", "input": 8, "cached": 2, "output": 28},
            {"from": "2026-12-01", "input": 10, "cached": 2.5, "output": 30}],
}
DISCOUNTS = {
    "火山": {"m-a": [{"from": "2026-01-01", "factor": 0.5}],
             "m-b": [{"from": "2026-01-01", "factor": 0.25}]},
    "智谱": {"m-a": [{"from": "2026-01-01", "factor": 0.8}]},
}


class TestCreditForRoutes(unittest.TestCase):
    def _daily(self, req, cached, rsp, date="2026-12-17"):
        return {"date": date, "req_tokens": req, "cached_tokens": cached, "rsp_tokens": rsp,
                "total_tokens": req + rsp}

    def test_each_vendor_uses_its_own_discount(self):
        # m-a served by both 火山 (0.5) and 智谱 (0.8): every token is metered with its own vendor's factor
        routes = [
            {"provider": "火山", "daily": [self._daily(100, 10, 5)]},
            {"provider": "智谱", "daily": [self._daily(40, 10, 5)]},
        ]
        out = ops.credit_for_routes(CATALOG, DISCOUNTS, "m-a", routes)
        expect_input = ((100 - 10) * 2 * 0.5 + (40 - 10) * 2 * 0.8) / 1e6
        expect_cached = (10 * 0.04 * 0.5 + 10 * 0.04 * 0.8) / 1e6
        expect_output = (5 * 8 * 0.5 + 5 * 8 * 0.8) / 1e6
        self.assertAlmostEqual(out["input"], expect_input, places=12)
        self.assertAlmostEqual(out["cached"], expect_cached, places=12)
        self.assertAlmostEqual(out["output"], expect_output, places=12)
        self.assertAlmostEqual(out["total"], expect_input + expect_cached + expect_output, places=12)
        self.assertEqual([d["date"] for d in out["daily"]], ["2026-12-17"])
        self.assertAlmostEqual(sum(d["credit"] for d in out["daily"]), out["total"], places=12)

    def test_vendor_without_discount_breaks_the_day_instead_of_under_counting(self):
        # 腾讯 has no discount entry: the day it served traffic must not be silently under-counted
        routes = [
            {"provider": "火山", "daily": [self._daily(100, 0, 0)]},
            {"provider": "腾讯", "daily": [self._daily(100, 0, 0)]},  # no discount entry
        ]
        self.assertIsNone(ops.credit_for_routes(CATALOG, DISCOUNTS, "m-a", routes))

    def test_unpriced_day_is_dropped_and_priced_day_is_kept(self):
        routes = [
            {"provider": "火山", "daily": [self._daily(100, 0, 0, "2026-12-16")]},
            {"provider": "腾讯", "daily": [self._daily(100, 0, 0, "2026-12-17")]},
        ]
        out = ops.credit_for_routes(CATALOG, DISCOUNTS, "m-a", routes)
        self.assertEqual([d["date"] for d in out["daily"]], ["2026-12-16"])
        self.assertAlmostEqual(out["total"], 100 * 2 * 0.5 / 1e6, places=12)

    def test_price_and_discount_change_segment_by_day(self):
        daily = [self._daily(100, 0, 0, "2026-11-30"), self._daily(100, 0, 0, "2026-12-01")]
        routes = [{"provider": "火山", "daily": daily}]
        out = ops.credit_for_routes(CATALOG, DISCOUNTS, "m-b", routes)
        expect = (100 * 8 * 0.25 + 100 * 10 * 0.25) / 1e6  # same discount, new list price on 12-01
        self.assertAlmostEqual(out["total"], expect, places=12)
        self.assertEqual(len(out["daily"]), 2)
        self.assertAlmostEqual(out["daily"][0]["credit"], 100 * 8 * 0.25 / 1e6, places=12)
        self.assertAlmostEqual(out["daily"][1]["credit"], 100 * 10 * 0.25 / 1e6, places=12)

    def test_unknown_model_or_no_routes_returns_none(self):
        routes = [{"provider": "火山", "daily": [self._daily(100, 0, 0)]}]
        self.assertIsNone(ops.credit_for_routes(CATALOG, DISCOUNTS, "m-z", routes))
        self.assertIsNone(ops.credit_for_routes(CATALOG, DISCOUNTS, "m-a", []))
        self.assertIsNone(ops.credit_for_routes(CATALOG, {}, "m-a", routes))

    def test_prefixed_model_label_resolves_to_catalog_key(self):
        routes = [{"provider": "火山", "daily": [self._daily(100, 0, 0)]}]
        out = ops.credit_for_routes(CATALOG, DISCOUNTS, "volcengine/m-a", routes)
        self.assertAlmostEqual(out["total"], 100 * 2 * 0.5 / 1e6, places=12)

    def test_daily_rows_are_sorted_even_when_routes_cover_different_days(self):
        # first route only has the later date; the second covers both => insertion order would be unsorted
        routes = [
            {"provider": "火山", "daily": [self._daily(100, 0, 0, "2026-12-17")]},
            {"provider": "智谱", "daily": [self._daily(10, 0, 0, "2026-12-16"),
                                             self._daily(10, 0, 0, "2026-12-17")]},
        ]
        out = ops.credit_for_routes(CATALOG, DISCOUNTS, "m-a", routes)
        dates = [d["date"] for d in out["daily"]]
        self.assertEqual(dates, sorted(dates))
        self.assertEqual(dates, ["2026-12-16", "2026-12-17"])

    def test_by_provider_split_matches_row_total(self):
        routes = [
            {"provider": "火山", "daily": [self._daily(100, 10, 5)]},
            {"provider": "智谱", "daily": [self._daily(40, 10, 5)]},
        ]
        out = ops.credit_for_routes(CATALOG, DISCOUNTS, "m-a", routes)
        bp = out["by_provider"]
        self.assertEqual(set(bp), {"火山", "智谱"})
        self.assertAlmostEqual(bp["火山"]["total"], ((100 - 10) * 2 + 10 * 0.04 + 5 * 8) * 0.5 / 1e6, places=12)
        self.assertAlmostEqual(bp["智谱"]["total"], ((40 - 10) * 2 + 10 * 0.04 + 5 * 8) * 0.8 / 1e6, places=12)
        # 子行之和必须恒等于行级, 否则面板展开会对不上
        self.assertAlmostEqual(sum(v["total"] for v in bp.values()), out["total"], places=12)
        for v in bp.values():
            self.assertAlmostEqual(v["input"] + v["cached"] + v["output"], v["total"], places=12)

    def test_by_provider_respects_unpriced_day(self):
        # 12-17 因腾讯缺折扣整天不进 daily, 火山在 12-17 的分项也必须一并剔除
        routes = [
            {"provider": "火山", "daily": [self._daily(100, 0, 0, "2026-12-16"),
                                             self._daily(100, 0, 0, "2026-12-17")]},
            {"provider": "腾讯", "daily": [self._daily(100, 0, 0, "2026-12-17")]},
        ]
        out = ops.credit_for_routes(CATALOG, DISCOUNTS, "m-a", routes)
        self.assertEqual([d["date"] for d in out["daily"]], ["2026-12-16"])
        self.assertAlmostEqual(out["by_provider"]["火山"]["total"], 100 * 2 * 0.5 / 1e6, places=12)
        self.assertAlmostEqual(sum(v["total"] for v in out["by_provider"].values()),
                               out["total"], places=12)
        self.assertNotIn("腾讯", out["by_provider"])

    def test_by_provider_empty_when_all_unpriced(self):
        routes = [{"provider": "腾讯", "daily": [self._daily(100, 0, 0)]}]
        self.assertIsNone(ops.credit_for_routes(CATALOG, DISCOUNTS, "m-a", routes))


class TestTokenGroups(unittest.TestCase):
    def test_groups_carry_tokens_per_model_and_provider_sorted_desc(self):
        groups = {
            ("m-a", "火山"): {"req_tokens": 100.4, "rsp_tokens": 50.4, "cached_tokens": 30},
            ("m-a", "智谱"): {"req_tokens": 900, "rsp_tokens": 100},
            ("m-b", "火山"): {"req_tokens": 0, "rsp_tokens": 0},
        }
        out = ops._token_groups(groups)
        self.assertEqual(out, [
            {"model": "m-a", "provider": "智谱", "tokens": 1000},
            {"model": "m-a", "provider": "火山", "tokens": 151},
        ])

    def test_empty_groups(self):
        self.assertEqual(ops._token_groups({}), [])


class TestByModelProvider(unittest.TestCase):
    """by-model 行级 provider: 仅当整行流量可归到唯一有 label 厂商 (且无缺 label 流量) 时下发"""

    def _row(self, model="m-a"):
        return {"model": model, "req_tokens": 100, "rsp_tokens": 0, "cached_tokens": 0,
                "total_tokens": 100, "request_count": 1, "share": 1}

    def _daily(self, total, date="2026-12-17"):
        return {"date": date, "req_tokens": total, "rsp_tokens": 0, "cached_tokens": 0, "total_tokens": total}

    def _run(self, pair, counts=None):
        rows = [self._row()]
        with mock.patch.object(ops, "vmp_breakdown", lambda *a, **k: rows), \
                mock.patch.object(ops, "vmp_model_daily", lambda *a, **k: ({}, pair, counts or {})):
            return ops.endpoint_by_model("consumer", {"window": ["today"]}, None)["data"][0]

    def test_single_labelled_vendor(self):
        self.assertEqual(self._run({("m-a", "智谱"): [self._daily(900)]})["provider"], "智谱")

    def test_none_when_unlabelled_traffic_present(self):
        # 缺 label 的那部分流量无法判断厂商: 整行不算可归到唯一厂商, 不下发
        row = self._run({("m-a", ""): [self._daily(900)], ("m-a", "智谱"): [self._daily(100)]})
        self.assertIsNone(row["provider"])

    def test_none_when_multiple_vendors(self):
        row = self._run({("m-a", "智谱"): [self._daily(600)], ("m-a", "火山"): [self._daily(400)]})
        self.assertIsNone(row["provider"])

    def test_none_when_all_routes_unlabelled(self):
        self.assertIsNone(self._run({("m-a", ""): [self._daily(900)]})["provider"])

    def test_none_without_vendor_split(self):
        self.assertIsNone(self._run({})["provider"])

    def test_zero_token_route_does_not_block(self):
        # 零流量路由不算流量, 不影响唯一厂商判定
        row = self._run({("m-a", "智谱"): [self._daily(900)], ("m-a", ""): [self._daily(0)]})
        self.assertEqual(row["provider"], "智谱")


class TestRouteVendorFields(unittest.TestCase):
    """routes[] 厂商级字段: request_count / credit (面板展开子行用)"""

    def _daily(self, req, cached, rsp, date="2026-12-17"):
        return {"date": date, "req_tokens": req, "rsp_tokens": rsp, "cached_tokens": cached,
                "total_tokens": req + rsp}

    def _run(self, pair, counts):
        rows = [{"model": "m-a", "req_tokens": 140, "rsp_tokens": 10, "cached_tokens": 20,
                 "total_tokens": 150, "request_count": 9, "share": 1}]
        with mock.patch.object(ops, "CATALOG", CATALOG), \
                mock.patch.object(ops, "DISCOUNTS", DISCOUNTS), \
                mock.patch.object(ops, "vmp_breakdown", lambda *a, **k: rows), \
                mock.patch.object(ops, "vmp_model_daily", lambda *a, **k: ({}, pair, counts)):
            return ops.endpoint_by_model("consumer", {"window": ["today"]}, None)["data"][0]

    def test_routes_carry_request_count_and_credit(self):
        pair = {("m-a", "火山"): [self._daily(100, 10, 5)],
                ("m-a", "智谱"): [self._daily(40, 10, 5)]}
        row = self._run(pair, {("m-a", "火山"): 7.0, ("m-a", "智谱"): 2.0})
        by_p = {x["provider"]: x for x in row["routes"]}
        self.assertEqual(by_p["火山"]["request_count"], 7)
        self.assertEqual(by_p["智谱"]["request_count"], 2)
        self.assertAlmostEqual(by_p["火山"]["credit"],
                               ((100 - 10) * 2 + 10 * 0.04 + 5 * 8) * 0.5 / 1e6, places=12)
        self.assertAlmostEqual(by_p["智谱"]["credit"],
                               ((40 - 10) * 2 + 10 * 0.04 + 5 * 8) * 0.8 / 1e6, places=12)
        # 子行之和恒等于行级 credit
        self.assertAlmostEqual(sum(x["credit"] for x in row["routes"]), row["credit"], places=12)
        # Credit 只下发合计: 行级与 routes 都不带输入/缓存/输出三类分项
        self.assertNotIn("credit_breakdown", row)
        for x in row["routes"]:
            self.assertNotIn("credit_breakdown", x)

    def test_request_count_defaults_to_zero_when_missing(self):
        pair = {("m-a", "火山"): [self._daily(100, 0, 0)]}
        row = self._run(pair, {})
        self.assertEqual(row["routes"][0]["request_count"], 0)

    def test_route_credit_is_none_when_vendor_unpriced(self):
        # 腾讯无折扣: 整天被丢弃, 该厂商子行 credit 为 None (面板显示 --)
        pair = {("m-a", "火山"): [self._daily(100, 0, 0, "2026-12-16")],
                ("m-a", "腾讯"): [self._daily(100, 0, 0, "2026-12-17")]}
        row = self._run(pair, {})
        by_p = {x["provider"]: x for x in row["routes"]}
        self.assertIsNone(by_p["腾讯"]["credit"])
        self.assertNotIn("credit_breakdown", by_p["腾讯"])
        self.assertIsNotNone(by_p["火山"]["credit"])


class TestNormalizeProvider(unittest.TestCase):
    """provider label 归一: 白名单精确 / 英文别名 / 中文前缀; 白名单外 (含 unknown) 视同缺 label"""

    def test_whitelist_passthrough(self):
        for name in ("火山", "智谱", "百炼", "稀宇", "腾讯", "腾讯测试", "百度", "月之暗面"):
            self.assertEqual(ops.normalize_provider(name), name)

    def test_english_aliases_map_to_canonical(self):
        self.assertEqual(ops.normalize_provider("Volcengine"), "火山")
        self.assertEqual(ops.normalize_provider("Tencent"), "腾讯")
        self.assertEqual(ops.normalize_provider("zhipu-response"), "智谱")
        self.assertEqual(ops.normalize_provider("dashscope"), "百炼")
        self.assertEqual(ops.normalize_provider("moonshot"), "月之暗面")

    def test_chinese_prefix_matches_like_sql(self):
        # 定时 SQL 用 LIKE '厂商%', 这里同口径
        self.assertEqual(ops.normalize_provider("火山方舟-模型广场"), "火山")
        self.assertEqual(ops.normalize_provider("腾讯-anthropic"), "腾讯")
        self.assertEqual(ops.normalize_provider("月之暗面-anthropic"), "月之暗面")

    def test_longer_name_wins_over_shorter_prefix(self):
        # 腾讯测试 必须先于 腾讯 匹配, 否则会被拆成两家
        self.assertEqual(ops.normalize_provider("腾讯测试-anthropic"), "腾讯测试")

    def test_unknown_and_blank_become_missing_label(self):
        for raw in ("unknown", "UNKNOWN", "", "   ", None, "某新厂商"):
            self.assertEqual(ops.normalize_provider(raw), "", f"{raw!r} 应视同缺 label")


class TestNormalizeModel(unittest.TestCase):
    """model label 归一: 仅在能唯一对上目录键时归一, 目录外/歧义原样返回"""

    CATALOG = {
        "kimi-k3.1-pro": [{"from": "2026-01-01", "input": 1, "cached": 0.1, "output": 2}],
        "glm-5.2": [{"from": "2026-01-01", "input": 1, "cached": 0.1, "output": 2}],
        "deepseek-v4.1-flash": [{"from": "2026-01-01", "input": 1, "cached": 0.1, "output": 2}],
    }

    def _n(self, raw):
        return ops.normalize_model(raw, self.CATALOG)

    def test_catalog_key_untouched(self):
        self.assertEqual(self._n("kimi-k3.1-pro"), "kimi-k3.1-pro")

    def test_vendor_prefixed_untouched(self):
        # '厂商/目录键' 已能对上目录, 不动 (credit 侧 _catalog_model_for 本就支持)
        self.assertEqual(self._n("volcengine/deepseek-v4.1-flash"), "volcengine/deepseek-v4.1-flash")

    def test_date_suffix_stripped_to_catalog_key(self):
        self.assertEqual(self._n("kimi-k3-1-pro-261024"), "kimi-k3.1-pro")
        self.assertEqual(self._n("glm-5-2-260617"), "glm-5.2")

    def test_separator_insensitive_match(self):
        self.assertEqual(self._n("deepseek-v4-1-flash"), "deepseek-v4.1-flash")

    def test_out_of_catalog_untouched(self):
        # 目录外模型原样返回, 交 _catalog_model_for 走 credit=null 降级
        self.assertEqual(self._n("hy3"), "hy3")
        self.assertEqual(self._n("unknown"), "unknown")

    def test_ambiguous_match_untouched(self):
        cat = {"a-b": [], "a.b": []}  # 归一后同键, 歧义不猜
        self.assertEqual(ops.normalize_model("a-b", cat), "a-b")

    def test_blank_passthrough(self):
        self.assertEqual(ops.normalize_model("", self.CATALOG), "")
        self.assertEqual(ops.normalize_model(None, self.CATALOG), None)


if __name__ == "__main__":
    unittest.main()
