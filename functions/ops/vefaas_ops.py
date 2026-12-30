"""
VeFaaS Web 应用函数: BlueRegion Usage 个人用量查询 API (/v1/usage/*)

链路与鉴权 (2026-09-05 经 /v1/echo 实测确认):
  用户请求 → APIG(key-auth 校验, 注入 X-Forward-Consumer 身份头) → 本函数 → VMP
  - 无 Key / 错 Key: 网关直接 401, 请求不到达函数;
  - X-Forward-Consumer 由网关注入, 客户端伪造的同名头会被覆盖为真实身份, 可信任;
  - Authorization 透传到函数, 但网关上 Key 是 UUID 形式, 不等于 consumer 名, 不能用作身份;
    (仅本地开发可用 "Authorization: Bearer api-key-xxxxxx" 直连函数模拟身份)
  - 函数到 VMP 走平台服务间授权 (平台自动注入 X-Faas-* 临时凭证), 无需配置固定 AK/SK。
  函数只读取 X-Forward-Consumer 作为 PromQL 的 consumer 过滤值, 用户天然只能查到自己的数据。

VMP 指标口径 (指标由网关访问日志经日志服务 TLS 定时 SQL 每分钟聚合写入):
  - 6 个 Gauge: req_tokens / rsp_tokens / req_cached_tokens / request_count / ttft_avg_ms / tpot_avg_ms,
    每点是该分钟窗口的聚合增量, 带 consumer / provider / model 三个 label;
  - 总量查询必须用 sum_over_time(), 不能用 increase()/rate();
  - 天级聚合必须用 instant query (/api/v1/query) + sum_over_time(metric[1d]) + time 参数,
    不要用 query_range + step=1d (VMP 大 step 降采样会丢数据);
  - provider label 由定时 SQL 归一成中文名 (火山/智谱/百炼/稀宇/腾讯/百度), 但时序点写入后不回溯修正,
    历史点可能残留英文/杂写法 (Volcengine / Tencent / zhipu-response) 与带日期后缀的模型名
    (kimi-k3-1-pro-261024), 函数侧统一按 normalize_provider / normalize_model 兜底归一;
  - ttft_avg_ms 是每分钟均值, 窗口聚合为按分钟等权平均 (avg_over_time),
    按请求加权需 VMP recording rule (二期); tpot_avg_ms 当前全 0 (WASM 未记录)。

响应形状与面板 (panel/) 契约对齐:
  summary     {object:"usage_summary", date, timezone, consumer,
               data:{req_tokens,rsp_tokens,total_tokens,cached_tokens,cache_hit_rate,request_count},
               compare:{window:"yesterday"|"prev_week"|"prev_month", req_tokens,rsp_tokens,cached_tokens,request_count},
               as_of, data_freshness_sec}
  daily       {object:"list", timezone, retention_days,
               data:[{date,req_tokens,rsp_tokens,cached_tokens,cache_hit_rate,request_count,complete}]}
  daily-credit {object:"list", timezone, retention_days, as_of,
               data:[{date, credit, groups}]}
               (近 N 个本地日逐日 Credit, 日期范围与 daily 完全一致; 按 model+provider
                当日生效目录价×厂商折扣计量; 空日为 0.0 (与 token 0 对齐),
                有流量但无可计价分组为 null; 面板每日趋势图 Credit 折线用,
                旧后端无此端点时面板回退本月 by-model;
                groups = 该日按 厂商×模型 的 Tokens 拆分 [{model,provider,tokens}], 供面板把用量
                精确归属到「厂商/模型」路由、按网关 /v1/models 发布的 Credit 系数自算另一种口径; daily-credit 与 hourly-credit 同)
  hourly      {object:"list", hours, timezone,
               data:[{ts,req_tokens,rsp_tokens,cached_tokens,request_count,complete}]}
               (整点桶, 默认今日 00:00(UTC+8)->当前小时逐桶补零; hours=N 为近 N 小时滚动)
  hourly-credit {object:"list", hours, timezone, as_of,
               data:[{ts, credit, groups}]}
               (与 hourly 同 ts 序列的逐时 Credit; 按 model+provider 该小时所在本地日
                生效目录价×厂商折扣计量; 空桶 0.0, 有流量但无可计价分组为 null;
                as_of = 本次查询评估时刻, 供面板判断响应新旧; groups 含义同 daily-credit)
  by-model    {object:"list", window, as_of, data:[{model,req_tokens,rsp_tokens,cached_tokens,total_tokens,request_count,share,credit,
               daily:[{date,req_tokens,rsp_tokens,cached_tokens,total_tokens,credit}],
               routes:[{provider,req_tokens,rsp_tokens,cached_tokens,total_tokens,request_count,credit,
                        daily:[{date,req_tokens,rsp_tokens,cached_tokens,total_tokens}]}]}]}
                (credit = 服务端按日分段算好的窗口 Credit 用量 (目录价×厂商折扣×分类token),
                按厂商逐 token 归属; 无目录价/无折扣为 null;
                routes = 该模型用量按 VMP provider label (厂商) 的逐日拆分, Tokens 合计与行级一致
                (缺 provider label 的流量以 provider="" 单列, 不丢数);
                routes[].request_count / credit = 厂商级请求数与 Credit 合计,
                供面板模型明细展开子行用; credit 与行级共用同一套 unpriced 过滤, 各厂商之和恒等于行级 credit;
                Credit 只下发合计, 不下发输入/缓存/输出三类分项;
                面板据此把用量精确归属到「厂商/模型」路由 (如 火山×glm-5.4 -> volcengine/glm-5.4),
                取网关 /v1/models 发布的 Credit 系数 (网关系数口径, 与 credit 的成本价口径并存);
               daily 逐日明细保留旧面板兼容: 旧面板据此×目录系数自算;
               daily[].credit = 该日 Credit 合计, 面板趋势图叠加每日 Credit 折线用;
               该日无生效价目/折扣时为 null, 模型整体无价目时字段缺省 (旧后端形状, 供面板系数回退))
  by-provider {object:"list", window, data:[{provider,req_tokens,rsp_tokens,cached_tokens,total_tokens,request_count,share}]}
  performance {object:"list", hours, data:[{model,ttft_avg_ms,samples_min}]}
  token 口径: req_tokens 为输入总量 (OpenAI 规范, 含缓存命中), 面板拆分为
              输入(缓存未命中) = req_tokens - cached_tokens, 输入(缓存命中) = cached_tokens,
              输出 = rsp_tokens, 三者分别计量;
  mock 模式下各响应额外带 "mock": true, 便于确认连的是哪个环境。

环境变量:
  VEFAAS_PORT           监听端口 (默认 8000)
  OPS_CONSUMER_HEADER   网关注入消费者 ID 的头名 (默认 X-Forward-Consumer, 回退 Authorization)
  VMP_QUERY_URL         VMP 查询地址, 形如 https://<query-host>/workspaces/<id> (非 mock 必填;
                        内部地址严禁提交入库, 只配在函数侧环境变量)
  VMP_BASIC_AUTH_USER   VMP Basic Auth 用户名 (可选, 仅本地开发回退用;
                        生产无需配置: 函数绑定 IAM 角色 (需 VMPQueryAccess 权限)
                        后平台自动注入 X-Faas-Access-Key-Id / -Secret-Access-Key /
                        -Session-Token 临时凭证, 函数以 V4 签名 (service=vmp) 访问 VMP)
  VMP_BASIC_AUTH_PASS   VMP Basic Auth 密码 (可选, 同上)
  VEFAAS_OPS_CACHE_TTL  查询结果缓存秒数 (默认 300, 0 关闭)
  VEFAAS_OPS_TODAY_CACHE_TTL  含当日数据接口缓存秒数上限 (钳制在 [0, CACHE_TTL], 默认 min(CACHE_TTL, 300))
  VEFAAS_OPS_FRESH_COOLDOWN  fresh=1 旁路缓存的冷却秒数 (默认 15, 防客户端刷爆 VMP)
  VEFAAS_OPS_REVERSE_TODAY_MIN_AGE  宽窗口/逐日回源反向失效同实例含当日缓存的最小写入秒数 (默认 30)
  VEFAAS_OPS_LIVE_SETTLE_SEC  实时查询评估时刻回退秒数 (默认 15, 避开指标非原子写入错位导致的虚假尖峰; 0 关闭)
  VEFAAS_OPS_STALE_MAX_AGE  端点缓存过期后仍可返回的 stale 最长年龄秒数 (默认 1800)
  VEFAAS_OPS_SWR        过期但仍在 stale 窗口内的缓存是否立即返回并后台刷新 (默认 1; 0 关闭)
  VEFAAS_OPS_SWR_CONCURRENCY  后台刷新最大并发数 (默认 4; 0 关闭后台刷新)
  VEFAAS_OPS_SWR_RETRY_SEC  同一缓存键后台刷新失败后的重试冷却秒数 (默认 10)
  VEFAAS_OPS_MAX_INFLIGHT  服务端同时在途的重查询上限 (默认 24; 0 不限制)
  VEFAAS_OPS_ADMIT_WAIT_SEC  无空闲准入槽时同步请求最多等待秒数 (默认 0.2, 超时返回 503)
  VMP_ROUND_SEC         实时评估时刻对齐网格秒数 (默认 20; 同一轮面板加载的各端点共用评估点,
                        跨端点复用原始查询缓存; 实时数据最多再滞后该秒数; 0 关闭对齐)
  VMP_DAILY_RANGE       逐日明细是否用 range query (默认 1; 0 回退「天 × 1 条 instant」应急)
  VMP_RANGE_CHUNK_DAYS  每个 range query 覆盖的天数 (默认 7; 分块按本地日零点固定对齐, 跨端点可复用)
  VMP_MAX_QPS           进程内 VMP 查询发起速率上限 (默认 5; 0 关闭速率间隔)
  VMP_MAX_CONCURRENCY   进程内 VMP 并发查询上限 (默认 4)
  VMP_MAX_ATTEMPTS      VMP 瞬时错误最大尝试次数 (默认 3, 含首次)
  VMP_MAX_RETRY_AFTER_SEC  429 Retry-After / 指数退避的等待上限秒数 (默认 5)
  VMP_FAILURE_COOLDOWN_SEC  VMP 最终失败后的进程级短冷却秒数 (默认 2)
  VMP_QUERY_CACHE_TTL   原始 VMP 查询结果短缓存秒数 (默认 15; 0 关闭, 用于合并同轮多端点重复查询)
  VMP_HISTORY_QUERY_CACHE_TTL  历史日桶原始查询缓存秒数 (默认 300)
  VMP_BUNDLE_TIMEOUT_SEC  批量 (多指标 or 合并) 查询超时秒数 (默认同 VMP_TIMEOUT_SEC)
  VMP_CALL_DEADLINE_SEC 单次 VMP 查询的总预算秒数 (默认 7.5, 含排队/重试; 必须在面板超时内返回)
  VMP_QUERY_WAIT_SEC    single-flight 等待领头请求上限秒数 (默认 6; 超时快速失败, 交给端点缓存兜底)
  OPS_CORS_ORIGIN       CORS 允许来源 (默认 *)
  VEFAAS_OPS_MOCK       设为 1 启用内置模拟数据, 便于无 VMP 环境本地开发
                        (mock 模式额外提供 GET /v1/models 模拟 models 函数, 含 credit_history)
  PRICING_FILE          [已废弃, 见 DISCOUNT_FILE]
  DISCOUNT_FILE         厂商×模型折扣表路径 (默认与本草稿同目录的 discount.json; 该文件含
                        商务折扣, 严禁提交入库, 由部署包注入, 模板见 discount.example.json)。
                        缺失时所有模型 credit 为 null (面板显示 --, 不报错)
                        结构: {"<provider>": {"<目录模型>": [{"from": "YYYY-MM-DD",
                        "factor": 系数}, ...]}} 按生效日升序, 区间语义 [from, 下一条 from);
                        provider 为 VMP provider label 中文名 (火山/智谱/...), 目录模型为
                        去厂商前缀的模型名 (与 CATALOG_PRICES 键一致)

接口:
  GET /v1/usage/summary?window=today|week|month      (period 参数同义, 默认 today; 均为 UTC+8 日历对齐)
  GET /v1/usage/daily?days=1..31                     (默认 7)
  GET /v1/usage/daily-credit?days=1..31              (默认 7; 日期范围与 daily 一致)
  GET /v1/usage/hourly[?hours=1..72]                 (默认今日 00:00 -> 当前小时整点桶)
  GET /v1/usage/hourly-credit[?hours=1..72]          (与 hourly 同 ts 序列的逐时 Credit)
  GET /v1/usage/by-model?window=today|week|month     (默认 today; data 每行含 daily 逐日明细)
  GET /v1/usage/by-provider?window=today|week|month  (默认 today)
  GET /v1/usage/performance?hours=1..744&group_by=model|provider (默认 24/model)
"""

import hashlib
import hmac
import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from base64 import b64encode
from calendar import monthrange
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TZ = timezone(timedelta(hours=8))  # 所有"日"均按 UTC+8 切分
TZ_NAME = "Asia/Shanghai"

CONSUMER_PATTERN = re.compile(r"^api-key-[A-Za-z0-9]{6,32}$")  # 实测含大写 (如 zWX 段)
# 网关注入身份头候选。注意: 只放"由网关注入且客户端伪造会被覆盖"的头,
# 普通自定义头(如 X-Consumer-Id)在火山 APIG 上会被原样透传, 不可信, 勿加入。
# 火山 APIG 实测 (2026-09-05): X-Forward-Consumer 由 key-auth 插件注入, 伪造值会被覆盖。
CONSUMER_HEADER_CANDIDATES = [
    "X-Forward-Consumer",
]

VMP_TIMEOUT_SEC = 6
RETENTION_DAYS = 31  # daily 端点最多返回天数 (月视图最多 31 天; VMP 实际保留不足时早期天为 0)
WINDOW_CHOICES = ("today", "week", "month")
MAX_PERFORMANCE_HOURS = 744  # 月视图 TTFT 窗口最长 31*24
DAILY_QUERY_WORKERS = 8  # daily 端点按 (天 × 指标) 并发查 VMP

VMP_QUERY_URL = os.environ.get("VMP_QUERY_URL", "").rstrip("/")
BASIC_USER = os.environ.get("VMP_BASIC_AUTH_USER", "")
BASIC_PASS = os.environ.get("VMP_BASIC_AUTH_PASS", "")
def _env_int(name, default, minimum=0):
    """读取整数环境变量: 缺失/空串回退默认, 非法值只告警不崩 (配错不能让函数启动即挂),
    并钳制到 >= minimum"""
    raw = os.environ.get(name)
    text = "" if raw is None else str(raw).strip()
    if not text:
        return default
    try:
        value = int(text)
    except ValueError:
        print(f"[warn] 环境变量 {name}={raw!r} 不是整数, 回退默认值 {default}", flush=True)
        return default
    return max(value, minimum)


def _env_float(name, default, minimum=0.0):
    """读取浮点环境变量: 缺失/非法值回退默认并钳制下限"""
    raw = os.environ.get(name)
    text = "" if raw is None else str(raw).strip()
    if not text:
        return default
    try:
        value = float(text)
    except ValueError:
        print(f"[warn] 环境变量 {name}={raw!r} 不是数字, 回退默认值 {default}", flush=True)
        return default
    if not math.isfinite(value):
        print(f"[warn] 环境变量 {name}={raw!r} 不是有限数字, 回退默认值 {default}", flush=True)
        return default
    return max(value, minimum)


def _resolve_today_cache_ttl(cache_ttl, raw_value):
    """今日/逐日/逐时缓存 TTL 上限: 严格钳制在 [0, CACHE_TTL]; 未配置时与 CACHE_TTL 同量级 (300)"""
    if cache_ttl <= 0:
        return 0
    text = "" if raw_value is None else str(raw_value).strip()
    if not text:
        return min(cache_ttl, 300)
    try:
        parsed = int(text)
    except ValueError:
        print(f"[warn] VEFAAS_OPS_TODAY_CACHE_TTL={raw_value!r} 不是整数, 回退默认值 300", flush=True)
        return min(cache_ttl, 300)
    return min(cache_ttl, max(parsed, 0))


CACHE_TTL = _env_int("VEFAAS_OPS_CACHE_TTL", 300)
TODAY_CACHE_TTL = _resolve_today_cache_ttl(CACHE_TTL, os.environ.get("VEFAAS_OPS_TODAY_CACHE_TTL"))
FRESH_COOLDOWN_SEC = _env_int("VEFAAS_OPS_FRESH_COOLDOWN", 15)
# 反向失效同实例含当日桶缓存的最小写入时长 (秒): 避免同轮晚到宽窗口请求误伤刚落库的窄窗口;
# 极小概率在窗口内发生错位时, 由前端同日单调保护与 fresh=1 兜底
REVERSE_TODAY_MIN_AGE_SEC = _env_int("VEFAAS_OPS_REVERSE_TODAY_MIN_AGE", 30)
# 实时查询评估时刻回退秒数 (默认 15s): 避开 TLS 每分钟聚合写入 VMP 时 req_tokens 与 req_cached_tokens
# 非原子落地的短暂错位窗口, 避免未命中输入虚高导致 Credit 瞬时假尖峰; 设为 0 关闭
LIVE_SETTLE_DELAY_SEC = _env_int("VEFAAS_OPS_LIVE_SETTLE_SEC", 15)
STALE_TOLERANCE_SEC = max(_env_int("VEFAAS_OPS_STALE_MAX_AGE", 1800), CACHE_TTL + 300)
SWR_ENABLED = _env_int("VEFAAS_OPS_SWR", 1) > 0
SWR_MAX_CONCURRENCY = _env_int("VEFAAS_OPS_SWR_CONCURRENCY", 4, minimum=0)
SWR_RETRY_SEC = _env_int("VEFAAS_OPS_SWR_RETRY_SEC", 10)
MAX_INFLIGHT = _env_int("VEFAAS_OPS_MAX_INFLIGHT", 24, minimum=0)
ADMIT_WAIT_SEC = _env_float("VEFAAS_OPS_ADMIT_WAIT_SEC", 0.2, minimum=0.0)
# VMP 查询是典型的扇出型负载: 一次面板加载会同时取多指标、多日桶。
# 用进程内全局限速 + 并发上限把突发打散, 避免触发工作区 QPS 限流后整批 429。
VMP_MAX_QPS = _env_float("VMP_MAX_QPS", 5.0)
VMP_MAX_CONCURRENCY = _env_int("VMP_MAX_CONCURRENCY", 4, minimum=1)
VMP_MAX_ATTEMPTS = _env_int("VMP_MAX_ATTEMPTS", 3, minimum=1)
VMP_MAX_RETRY_AFTER_SEC = _env_float("VMP_MAX_RETRY_AFTER_SEC", 5.0, minimum=0.1)
VMP_FAILURE_COOLDOWN_SEC = _env_float("VMP_FAILURE_COOLDOWN_SEC", 2.0, minimum=0.0)
# 同一轮首屏里 daily / daily-credit / by-model 会查同一批日桶; 短期复用原始查询结果,
# 历史日桶（数据已封口）缓存更久, 实时窗口只做短缓存, 兼顾手动刷新时效。
VMP_QUERY_CACHE_TTL = _env_int("VMP_QUERY_CACHE_TTL", 15)
VMP_HISTORY_QUERY_CACHE_TTL = _env_int("VMP_HISTORY_QUERY_CACHE_TTL", 300)
# 批量查询 (多指标 or 合并) 单请求扫描量 = 指标数 × 单指标; 默认与单指标同超时,
# 真实 VMP 上若合并查询偏慢可调大 (不建议超过面板单请求 10s 超时)
VMP_BUNDLE_TIMEOUT_SEC = _env_float("VMP_BUNDLE_TIMEOUT_SEC", VMP_TIMEOUT_SEC, minimum=1.0)
# 单次 VMP 查询总预算: 限制排队 + 多次重试的累计耗时, 确保端点能在面板 10s 超时前
# 抛错并走 stale 缓存, 而不是拖到 APIG 30s function_invoke_timeout。
VMP_CALL_DEADLINE_SEC = _env_float("VMP_CALL_DEADLINE_SEC", 7.5, minimum=1.0)
# single-flight 等待领头请求的上限秒数 (默认 6s, 小于单次总预算);
# 超时后快速失败, 由端点 stale 缓存兜底 —— 不再自己回源, 避免慢 VMP 下查询翻倍堆积。
VMP_QUERY_WAIT_SEC = _env_float("VMP_QUERY_WAIT_SEC", 6.0, minimum=0.1)
# 同一轮面板加载的多个端点共用实时评估时刻: 把评估点对齐到该网格 (默认 20s),
# 各端点对同一实时桶才会生成完全相同的查询 (time + 动态窗口), 原始查询缓存与
# single-flight 才能跨端点复用; 代价是实时数据最多再滞后 VMP_ROUND_SEC。0 关闭对齐。
VMP_ROUND_SEC = _env_int("VMP_ROUND_SEC", 20)
# 逐日明细改用 range query: 已完结日按对齐分块合并成 1 条查询 (默认 7 天/块), 取代「天 × 1 条 instant」;
# 当日仍是 1 条 instant ([至今]@eval_ts)。VMP_DAILY_RANGE=0 回退逐日 instant (应急开关)。
# 块越大单请求扫描量越大 (超时风险越高), 块边界按本地日零点固定对齐以便跨端点复用原始缓存。
VMP_DAILY_RANGE = _env_int("VMP_DAILY_RANGE", 1)
VMP_RANGE_CHUNK_DAYS = _env_int("VMP_RANGE_CHUNK_DAYS", 7, minimum=1)
CORS_ORIGIN = os.environ.get("OPS_CORS_ORIGIN", "*")
MOCK_MODE = os.environ.get("VEFAAS_OPS_MOCK", "") == "1"

# 响应字段名 -> VMP Gauge 指标名 (白名单; 口径见模块 docstring)
METRICS = [
    ("req_tokens", "req_tokens"),
    ("rsp_tokens", "rsp_tokens"),
    ("cached_tokens", "req_cached_tokens"),
    ("request_count", "request_count"),
]
TTFT_METRIC = "ttft_avg_ms"


class ApiError(Exception):
    def __init__(self, status, message, code, err_type="invalid_request_error"):
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code
        self.err_type = err_type


# ---------------------------------------------------------------- 工具函数


def now_ts():
    return int(time.time())


def esc(value):
    """PromQL label 值转义 (consumer 已过正则白名单, 此为双保险)"""
    return value.replace("\\", "\\\\").replace('"', '\\"')


def today_start_ts(ts=None):
    """UTC+8 当日零点 (epoch 秒)"""
    d = datetime.fromtimestamp(ts or now_ts(), tz=TZ)
    return int(datetime(d.year, d.month, d.day, tzinfo=TZ).timestamp())


def fmt_date(ts):
    return datetime.fromtimestamp(ts, TZ).strftime("%Y-%m-%d")


def _live_eval_ts(now=None, fresh=False):
    """实时查询评估时刻: 当日已过 (60 + LIVE_SETTLE_DELAY_SEC) 秒时回退 LIVE_SETTLE_DELAY_SEC,
    确保单次请求内各指标在同一时刻评估且避开正在写入的未齐平分钟; 零点首分钟不跨回前一日。
    非 fresh 时再对齐到 VMP_ROUND_SEC 网格: 同一轮面板加载的各端点 (summary / by-model /
    by-provider / daily / daily-credit / hourly / hourly-credit) 因此对同一实时桶生成完全
    相同的查询 (time + 动态窗口), 原始查询缓存与 single-flight 才能跨端点复用;
    代价是实时数据最多再滞后 VMP_ROUND_SEC。fresh=1 (手动刷新) 不对齐, 取当前精确时刻。"""
    cur = int(now_ts() if now is None else now)
    today0 = today_start_ts(cur)
    if LIVE_SETTLE_DELAY_SEC > 0 and cur - today0 > 60 + LIVE_SETTLE_DELAY_SEC:
        cur -= LIVE_SETTLE_DELAY_SEC
    if not fresh and VMP_ROUND_SEC > 1:
        aligned = cur - (cur % VMP_ROUND_SEC)
        if aligned >= today0:  # 对齐后不得跨回前一日
            cur = aligned
    return cur


_ROUND_EVAL = {}  # (consumer, 是否 fresh) -> (eval_ts, 记录时刻)
_ROUND_EVAL_LOCK = threading.Lock()
_PURGE_AT = {}  # consumer -> 上次清空原始查询缓存的时刻
_PURGE_LOCK = threading.Lock()


def _is_fresh(params):
    """请求是否带 fresh=1 (手动刷新): 此时评估时刻不对齐网格, 取当前精确时刻"""
    raw = params.get("fresh", "") if params else ""
    if isinstance(raw, (list, tuple)):
        raw = raw[0] if raw else ""
    return str(raw).lower() in ("1", "true")


def _round_eval_ts(consumer, params):
    """同一轮面板加载共用评估时刻。

    同一 consumer 在 VMP_ROUND_SEC 内的后续请求复用首次请求的评估点 (动态窗口随之固定),
    各端点 (summary / by-model / by-provider / daily / daily-credit / hourly / hourly-credit)
    因此对同一实时桶生成完全相同的查询, 原始查询缓存与 single-flight 才能跨端点复用。
    fresh=1 (手动刷新) 单独成轮: 首个 fresh 请求定格新评估点, 同一轮内的其他 fresh 请求复用它
    —— 否则手动刷新这一轮各端点评估点各异, 跨端点去重全失效; 普通请求不会复用 fresh 轮次。
    评估点本身再对齐到 VMP_ROUND_SEC 网格 (fresh 不对齐), 便于跨实例复用。
    代价: 实时数据最多再滞后 VMP_ROUND_SEC (跨日不复用, 避免把昨日当成今日)。"""
    fresh = _is_fresh(params)
    cur = _live_eval_ts(fresh=fresh)
    if not consumer or VMP_ROUND_SEC <= 0:
        return cur
    now = now_ts()
    key = (consumer, fresh)
    with _ROUND_EVAL_LOCK:
        item = _ROUND_EVAL.get(key)
        if item and 0 <= now - item[1] <= VMP_ROUND_SEC \
                and today_start_ts(item[0]) == today_start_ts(cur):
            return item[0]
        _ROUND_EVAL[key] = (cur, now)
        if len(_ROUND_EVAL) > 512:
            for k in [k for k, v in _ROUND_EVAL.items() if now - v[1] > VMP_ROUND_SEC]:
                _ROUND_EVAL.pop(k, None)
    return cur


def _purge_raw_once(consumer):
    """手动刷新要真的回源 (原始查询短缓存同样要穿透), 但同一轮并发的多个 fresh 请求
    不能互相清空 —— 否则刚写进去的原始查询被下一个 fresh 请求清掉, 跨端点去重全失效。
    同 consumer 至多每 VMP_ROUND_SEC 清一次。"""
    if VMP_QUERY_CACHE is None:
        return False
    now = now_ts()
    with _PURGE_LOCK:
        last = _PURGE_AT.get(consumer)
        if last is not None and 0 <= now - last < max(VMP_ROUND_SEC, 1):
            return False
        _PURGE_AT[consumer] = now
        if len(_PURGE_AT) > 512:
            for k in [k for k, v in _PURGE_AT.items() if now - v > 3600]:
                _PURGE_AT.pop(k, None)
    VMP_QUERY_CACHE.purge()
    return True


def _span_since(start_ts, end_ts=None):
    """start_ts -> end_ts (默认当前时刻) 的动态 PromQL duration, 格式如 2d17h30m; 下限 1m。
    只用分钟粒度: 秒级 duration 未在真实 VMP 上验证, 一旦不被接受会让全部查询 5xx"""
    cur = now_ts() if end_ts is None else int(end_ts)
    minutes = max((cur - start_ts) // 60, 1)
    d, rem = divmod(minutes, 1440)
    h, m = divmod(rem, 60)
    out = ""
    if d:
        out += f"{d}d"
    if h:
        out += f"{h}h"
    if m or not out:
        out += f"{m}m"
    return out


def today_span(end_ts=None):
    """当日动态窗口: 当日 0 点 -> end_ts (默认当前时刻), 格式如 9h30m; 0 点刚过时下限 1m"""
    return _span_since(today_start_ts(end_ts), end_ts)


def week_start_ts(ts=None):
    """UTC+8 本周一零点 (epoch 秒)"""
    d0 = today_start_ts(ts)
    return d0 - datetime.fromtimestamp(d0, tz=TZ).weekday() * 86400


def month_start_ts(ts=None):
    """UTC+8 本月 1 日零点 (epoch 秒)"""
    d = datetime.fromtimestamp(ts or now_ts(), tz=TZ)
    return int(datetime(d.year, d.month, 1, tzinfo=TZ).timestamp())


def window_span(window, end_ts=None):
    """窗口 -> PromQL duration。today/week/month 均为 UTC+8 日历对齐动态窗口"""
    if window == "today":
        return today_span(end_ts)
    if window == "week":
        return _span_since(week_start_ts(end_ts), end_ts)
    if window == "month":
        return _span_since(month_start_ts(end_ts), end_ts)
    raise ApiError(400, "window 必须是: today, week, month", "invalid_window")


def window_day_starts(window, ts=None):
    """窗口覆盖的本地日零点序列 (升序, 含当日): today=当日; week=周一至今; month=1日至今"""
    today0 = today_start_ts(ts)
    if window == "today":
        start0 = today0
    elif window == "week":
        start0 = week_start_ts(ts)
    elif window == "month":
        start0 = month_start_ts(ts)
    else:
        raise ApiError(400, "window 必须是: today, week, month", "invalid_window")
    days = []
    d = start0
    while d <= today0:
        days.append(d)
        d += 86400
    return days


def get_window(params, default="today"):
    """window / period 参数同义"""
    raw = params.get("window", params.get("period", [default]))
    value = (raw[0] or default).strip()
    return value or default


def parse_int(params, name, default, low, high):
    raw = params.get(name, [str(default)])[0]
    try:
        value = int(raw)
    except (ValueError, TypeError):
        raise ApiError(400, f"{name} 必须是整数", f"invalid_{name}")
    if not low <= value <= high:
        raise ApiError(400, f"{name} 必须在 {low}..{high} 之间", f"invalid_{name}")
    return value


def mask_consumer(consumer):
    """日志脱敏: api-key-abcd1234 -> api-k...d1234"""
    if len(consumer) <= 10:
        return "***"
    return f"{consumer[:5]}...{consumer[-5:]}"


# ---------------------------------------------------------------- 身份解析


def normalize_consumer(raw):
    """剥离 Bearer 前缀/空白/尾逗号并校验格式, 不合法返回 None"""
    if not raw:
        return None
    candidate = raw.strip().split(",")[0].strip()
    if candidate.lower().startswith("bearer "):
        candidate = candidate[7:].strip()
    return candidate if CONSUMER_PATTERN.match(candidate) else None


def resolve_consumer(handler):
    """身份解析, fail-closed: 取不到合法身份返回 None (调用方回 401)"""
    forced = os.environ.get("OPS_CONSUMER_HEADER", "").strip()
    if forced:
        cid = normalize_consumer(handler.headers.get(forced))
        if cid:
            return cid
        # 显式指定了头但取不到, 不再回退, 防止配置错误时静默降级
        return None

    for header in CONSUMER_HEADER_CANDIDATES:
        cid = normalize_consumer(handler.headers.get(header))
        if cid:
            return cid

    # 本地开发回退: 直连函数时用 Bearer api-key-xxx 模拟身份。
    # 网关上该头是 UUID 形式的 Key, 过不了 CONSUMER_PATTERN, 不会误认。
    auth = handler.headers.get("Authorization", "")
    if auth:
        return normalize_consumer(auth)
    return None


# ---------------------------------------------------------------- VMP 客户端


def sts_credentials_from_headers(handler):
    """平台按 IAM 角色注入的 STS 临时凭证 (Web 应用注入请求头, 见火山引擎文档:
    函数服务通过调用 IAM 角色访问其它云服务)。返回 {'ak','sk','token'} 或 None。
    凭证只用于 V4 签名访问 VMP, 禁止写入日志/响应。"""
    ak = handler.headers.get("X-Faas-Access-Key-Id", "").strip()
    sk = handler.headers.get("X-Faas-Secret-Access-Key", "").strip()
    token = handler.headers.get("X-Faas-Session-Token", "").strip()
    if not (ak and sk):
        return None
    return {"ak": ak, "sk": sk, "token": token}


def _v4_quote(value):
    return urllib.parse.quote(str(value), safe="")


def _vmp_region():
    m = re.search(r"prometheus-([a-z0-9-]+)\.", VMP_QUERY_URL)
    return m.group(1) if m else "cn-beijing"


class _VmpThrottle:
    """进程内 VMP 请求节流器: 限制并发并在 429 时对全部工作线程施加冷却"""

    def __init__(self, max_qps, max_concurrency):
        self._interval = (1.0 / max_qps) if max_qps > 0 else 0.0
        self._sem = threading.BoundedSemaphore(max(max_concurrency, 1))
        self._lock = threading.Lock()
        self._next_start = 0.0
        self._cooldown_until = 0.0

    def acquire(self, deadline=None):
        """获取一次发送许可。

        速率间隔与 429 冷却等待不占并发槽: 否则几个慢/被限流的请求会把信号量全部
        占住, 新请求即使只想快速失败也排在后面, 最终堆到 APIG 30s 超时。
        deadline 为 monotonic 绝对时刻; 超时抛 TimeoutError 供调用方快速兜底。
        """
        while True:
            remaining = None if deadline is None else deadline - time.monotonic()
            if remaining is not None and remaining <= 0:
                raise TimeoutError("vmp throttle deadline")
            with self._lock:
                now = time.monotonic()
                ready_at = max(now, self._next_start, self._cooldown_until)
                wait = ready_at - now
            if wait > 0:
                if remaining is not None and wait >= remaining:
                    raise TimeoutError("vmp throttle deadline")
                time.sleep(min(wait, remaining) if remaining is not None else wait)
                continue

            if deadline is None:
                self._sem.acquire()
            else:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not self._sem.acquire(timeout=remaining):
                    raise TimeoutError("vmp throttle deadline")

            with self._lock:
                now = time.monotonic()
                # 等信号量期间若有新冷却或别的线程刚预约了速率槽, 释放槽位重新等
                if now < self._cooldown_until or (self._interval and now < self._next_start):
                    self._sem.release()
                    continue
                if self._interval:
                    self._next_start = now + self._interval
                return

    def release(self):
        self._sem.release()

    def cool_down(self, seconds):
        if seconds <= 0:
            return
        with self._lock:
            self._cooldown_until = max(self._cooldown_until, time.monotonic() + seconds)


class _VmpQueryCache:
    """原始 VMP 查询结果的短缓存; 不替代端点缓存, 只负责合并多端点重复查询"""

    def __init__(self, ttl, history_ttl, max_entries=4000):
        self.ttl = ttl
        self.history_ttl = history_ttl
        self.max_entries = max_entries
        self._lock = threading.Lock()
        self._store = {}
        self._inflight = {}

    @staticmethod
    def _key(path, params):
        items = sorted((str(k), str(v)) for k, v in (params or {}).items())
        return json.dumps([VMP_QUERY_URL, path, items], ensure_ascii=True, separators=(",", ":"))

    def _ttl_for(self, path, params):
        if self.ttl <= 0:
            return 0
        if path.endswith("/query_range"):
            # 分块 range query 覆盖的是已封口的历史日: end 早于 1 小时前按历史 TTL 缓存
            try:
                if now_ts() - float(params["end"]) > 3600:
                    return self.history_ttl
            except (KeyError, TypeError, ValueError):
                pass
            return self.ttl
        if path.endswith("/query") and params.get("time") is not None:
            try:
                if now_ts() - float(params["time"]) > 3600:
                    return self.history_ttl
            except (TypeError, ValueError):
                pass
        return self.ttl

    def _cached_locked(self, key):
        item = self._store.get(key)
        if not item:
            return None
        expires_at, payload = item
        if time.time() >= expires_at:
            self._store.pop(key, None)
            return None
        return payload

    def purge(self):
        """清空已缓存的原始查询结果 (手动刷新时调用: fresh 必须真的回源, 不能命中短缓存)"""
        with self._lock:
            self._store.clear()

    def get_or_load(self, path, params, loader):
        """单飞加载: 同一原始查询并发到达时只让一个线程回源, 其余等待并复用结果"""
        ttl = self._ttl_for(path, params)
        if ttl <= 0:
            return loader()
        key = self._key(path, params)
        with self._lock:
            cached = self._cached_locked(key)
            if cached is not None:
                return cached
            waiter = self._inflight.get(key)
            if waiter is None:
                waiter = {
                    "event": threading.Event(),
                    "value": None,
                    "error": None,
                    "done": False,
                }
                self._inflight[key] = waiter
                leader = True
            else:
                leader = False

        if not leader:
            # 等领头请求到面板超时前 (默认 6s); 仍未完成就快速失败交给端点 stale 缓存。
            # 自己再回源会在慢 VMP 下把同一条查询翻倍, 是并发堆积的放大器。
            waiter["event"].wait(timeout=VMP_QUERY_WAIT_SEC)
            if not waiter["done"]:
                raise ApiError(
                    502, "vmp 单飞等待超时", "vmp_unavailable", "upstream_error"
                )
            if waiter["error"] is not None:
                raise waiter["error"]
            return waiter["value"]

        try:
            value = loader()
        except Exception as exc:
            with self._lock:
                waiter["error"] = exc
                waiter["done"] = True
                self._inflight.pop(key, None)
                waiter["event"].set()
            raise

        with self._lock:
            if len(self._store) >= self.max_entries:
                self._store.clear()
            self._store[key] = (time.time() + ttl, value)
            waiter["value"] = value
            waiter["done"] = True
            self._inflight.pop(key, None)
            waiter["event"].set()
        return value


class _AdmissionControl:
    """服务端重查询准入控制: 把在途 handler 数限制在有界范围, 饱和时快速拒绝"""

    def __init__(self, max_inflight, wait_sec):
        self._sem = threading.BoundedSemaphore(max_inflight) if max_inflight > 0 else None
        self.wait_sec = max(float(wait_sec), 0.0)

    def acquire(self, wait_sec=None):
        if self._sem is None:
            return True
        timeout = self.wait_sec if wait_sec is None else max(float(wait_sec), 0.0)
        if timeout > 0:
            return self._sem.acquire(timeout=timeout)
        return self._sem.acquire(blocking=False)

    def release(self):
        if self._sem is not None:
            self._sem.release()


ADMISSION = _AdmissionControl(MAX_INFLIGHT, ADMIT_WAIT_SEC)
SWR_REFRESH_SEM = (
    threading.BoundedSemaphore(SWR_MAX_CONCURRENCY) if SWR_MAX_CONCURRENCY > 0 else None
)


def _vmp_retry_delay(headers, attempt):
    """429 优先尊重 Retry-After; 其余瞬时错误指数退避, 统一钳制在合理上限"""
    raw = None
    if headers is not None:
        try:
            raw = headers.get("Retry-After")
        except AttributeError:
            raw = None
    if raw is not None:
        try:
            value = float(str(raw).strip())
            if value > 0:
                return min(value, VMP_MAX_RETRY_AFTER_SEC)
        except (TypeError, ValueError):
            pass
    return min(0.5 * (2 ** attempt), VMP_MAX_RETRY_AFTER_SEC)


VMP_THROTTLE = _VmpThrottle(VMP_MAX_QPS, VMP_MAX_CONCURRENCY)
VMP_QUERY_CACHE = _VmpQueryCache(VMP_QUERY_CACHE_TTL, VMP_HISTORY_QUERY_CACHE_TTL)


def _sign_v4_get(full_path, params, creds):
    """火山引擎 V4 (HMAC-SHA256) 签名 GET 请求, 返回 (url, headers)。
    VMP 查询端点的 AK/SK 鉴权方式 (service=vmp), 官方支持临时凭证:
    sessionToken 放 X-Security-Token 头并参与签名。永久凭证走同一路径 (无 token)。"""
    parts = urllib.parse.urlsplit(VMP_QUERY_URL)
    host = parts.netloc
    region = _vmp_region()
    now = time.gmtime()
    x_date = time.strftime("%Y%m%dT%H%M%SZ", now)
    scope = f"{x_date[:8]}/{region}/vmp/request"
    # canonical query: RFC3986 编码 + ASCII 排序, 与实际发送字节完全一致
    qs = "&".join(f"{_v4_quote(k)}={_v4_quote(v)}" for k, v in sorted(params.items()))
    headers = {"host": host, "x-date": x_date}
    if creds["token"]:
        headers["x-security-token"] = creds["token"]
    signed_headers = ";".join(sorted(headers))
    canonical_headers = "".join(f"{k}:{headers[k]}\n" for k in sorted(headers))
    canonical_request = "\n".join([
        "GET", full_path, qs, canonical_headers, signed_headers,
        hashlib.sha256(b"").hexdigest(),
    ])
    string_to_sign = "\n".join([
        "HMAC-SHA256", x_date, scope,
        hashlib.sha256(canonical_request.encode()).hexdigest(),
    ])

    def _hmac(key, msg):
        return hmac.new(key, msg.encode(), hashlib.sha256).digest()

    k_signing = _hmac(_hmac(_hmac(_hmac(creds["sk"].encode(), x_date[:8]), region), "vmp"), "request")
    signature = hmac.new(k_signing, string_to_sign.encode(), hashlib.sha256).hexdigest()
    out = {
        "X-Date": x_date,
        "Authorization": (
            f"HMAC-SHA256 Credential={creds['ak']}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        ),
    }
    if creds["token"]:
        out["X-Security-Token"] = creds["token"]
    return f"{parts.scheme}://{host}{full_path}?{qs}", out


def _vmp_get(path, params, auth=None):
    """调用 VMP, 返回 data.result; 失败抛 ApiError。网络错误/5xx/429 退避重试
    (429 先设全局冷却, 排队中的线程同服从冷却, 避免整批撞同一个限流窗口)
    auth: sts_credentials_from_headers() 的凭证 → V4 签名 (生产路径);
    缺省回退环境变量 BASIC 永久凭证 (本地开发用)"""
    if not VMP_QUERY_URL:
        raise ApiError(502, "VMP_QUERY_URL 未配置", "vmp_unavailable", "upstream_error")

    def load():
        if auth:
            url, vmp_headers = _sign_v4_get(
                urllib.parse.urlsplit(VMP_QUERY_URL).path.rstrip("/") + path, params, auth)
        else:
            url = VMP_QUERY_URL + path + "?" + urllib.parse.urlencode(params)
            vmp_headers = {}
            if BASIC_USER or BASIC_PASS:
                token = b64encode(f"{BASIC_USER}:{BASIC_PASS}".encode()).decode()
                vmp_headers["Authorization"] = f"Basic {token}"
        vmp_headers["User-Agent"] = "blueregion-usage/1.1"
        req = urllib.request.Request(url, headers=vmp_headers)
        # 批量查询 (多指标 or 合并) 单请求扫描量是单指标的数倍, 超时按批量放宽
        timeout = (VMP_BUNDLE_TIMEOUT_SEC if PROMQL_METRIC_LABEL in (params.get("query") or "")
                   else VMP_TIMEOUT_SEC)
        deadline = time.monotonic() + VMP_CALL_DEADLINE_SEC
        last_err = None
        for attempt in range(VMP_MAX_ATTEMPTS):
            remaining = deadline - time.monotonic()
            if remaining <= 0.2:
                break
            try:
                VMP_THROTTLE.acquire(deadline=deadline)
            except TimeoutError:
                last_err = ApiError(
                    502, "vmp 查询排队超时", "vmp_unavailable", "upstream_error"
                )
                break
            retry_delay = None
            rate_limited = False
            try:
                with urllib.request.urlopen(
                    req, timeout=min(timeout, max(0.2, deadline - time.monotonic()))
                ) as resp:
                    body = json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                code, headers = e.code, e.headers
                try:
                    e.close()
                except Exception:
                    pass
                if code == 429 or code >= 500:
                    last_err = ApiError(502, f"vmp http {code}", "vmp_unavailable", "upstream_error")
                    rate_limited = code == 429
                    retry_delay = _vmp_retry_delay(headers, attempt)
                    if rate_limited:
                        # 先设全局冷却再释放并发槽, 防止排队线程立刻撞上同一个限流窗口
                        VMP_THROTTLE.cool_down(retry_delay)
                else:
                    raise ApiError(502, f"vmp http {code}", "vmp_unavailable", "upstream_error")
            except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as e:
                last_err = ApiError(502, f"vmp 请求失败: {e}", "vmp_unavailable", "upstream_error")
                retry_delay = _vmp_retry_delay(None, attempt)
            else:
                if body.get("status") != "success":
                    raise ApiError(
                        502, f"vmp error: {body.get('error', 'unknown')}", "vmp_unavailable", "upstream_error"
                    )
                return body.get("data", {}).get("result", [])
            finally:
                VMP_THROTTLE.release()

            if attempt + 1 < VMP_MAX_ATTEMPTS:
                remaining = deadline - time.monotonic()
                if remaining <= 0.2 or retry_delay >= remaining - 0.1:
                    break
                if not rate_limited:
                    time.sleep(retry_delay)
                continue
            break
        if last_err is None:
            last_err = ApiError(502, "vmp 查询超时", "vmp_unavailable", "upstream_error")
        if VMP_FAILURE_COOLDOWN_SEC > 0:
            # 熔断式短冷却: VMP 连续慢/失败时让后续查询先退避, 不在同一坏窗口里反复重试
            VMP_THROTTLE.cool_down(VMP_FAILURE_COOLDOWN_SEC)
        raise last_err

    return VMP_QUERY_CACHE.get_or_load(path, params, load)


def vmp_instant(promql, ts=None, auth=None):
    """instant query; ts 为空时由 VMP 取当前时刻"""
    params = {"query": promql}
    if ts:
        params["time"] = str(ts)
    return _vmp_get("/api/v1/query", params, auth)


def vmp_query_range(promql, start, end, step, auth=None):
    """range query。仅配合 sum_over_time 子查询使用: 每个 step 独立聚合完整子窗口,
    不依赖原始采样点密度, 不存在大 step 降采样丢数据问题"""
    params = {"query": promql, "start": str(start), "end": str(end), "step": str(step)}
    return _vmp_get("/api/v1/query_range", params, auth)


PROMQL_METRIC_LABEL = "bru_metric"


def _union_metrics(parts):
    """把多指标查询合成一条 PromQL: 每个子表达式打上 bru_metric 标签后用 or 合并。
    一次 VMP 请求即可取回同一时间点的全部指标, 避免按指标数放大 QPS。"""
    wrapped = []
    for key, expr in parts:
        wrapped.append(
            f'label_replace(({expr}), "{PROMQL_METRIC_LABEL}", "{key}", "", "")'
        )
    return " or ".join(wrapped)


def _iter_metric_rows(result):
    """遍历批量查询结果, 产出 (bru_metric, labels, row)。
    整批结果都没有 bru_metric 标签时抛错: VMP 不接受 label_replace 会返回无标签序列,
    静默丢弃会让全部指标归零 (看起来像"没有流量"), 必须显式失败, 交端点层 stale 兜底。"""
    rows = result or []
    labelled = 0
    for row in rows:
        labels = row.get("metric") or {}
        key = labels.get(PROMQL_METRIC_LABEL)
        if not key:
            continue
        labelled += 1
        yield key, labels, row
    if rows and not labelled:
        raise ApiError(502, "vmp 批量查询未返回 bru_metric 标签", "vmp_unavailable", "upstream_error")


def _vector_metric_values(result):
    """批量标量查询结果 -> {bru_metric: value}; 多序列按指标名累加"""
    out = {}
    for key, _labels, row in _iter_metric_rows(result):
        out[key] = out.get(key, 0.0) + float(row["value"][1])
    return out


def _vector_metric_pairs(result):
    """批量 model/provider 查询 -> {bru_metric: [(model, provider, value)]}
    (model / provider label 统一过 normalize_model / normalize_provider 归一,
    抹平历史时序点里残留的英文厂商名与带日期后缀的模型名)"""
    out = {}
    for key, labels, row in _iter_metric_rows(result):
        out.setdefault(key, []).append((
            normalize_model(labels.get("model", "")),
            normalize_provider(labels.get("provider", "")),
            float(row["value"][1]),
        ))
    return out


def _vector_metric_by_label(result, label):
    """批量按 label 分组查询 -> {bru_metric: {label_value: value}}
    (model / provider 分组同样过归一化; 归一后为空仍记为 "unknown")"""
    out = {}
    for key, labels, row in _iter_metric_rows(result):
        raw = labels.get(label, "")
        if label == "model":
            group = normalize_model(raw)
        elif label == "provider":
            group = normalize_provider(raw)
        else:
            group = raw
        group = group or "unknown"
        bucket = out.setdefault(key, {})
        bucket[group] = bucket.get(group, 0.0) + float(row["value"][1])
    return out


def _range_metric_series(result):
    """批量 range query -> [(bru_metric, labels, [[ts, value], ...])]"""
    out = []
    for key, labels, row in _iter_metric_rows(result):
        out.append((key, dict(labels), row.get("values") or []))
    return out


# ---------------------------------------------------------------- 计量价目 (Credit)
# 折后价 = 目录价 (公开, 代码内置) × 厂商折扣 (商务敏感, 仅存 discount.json, 严禁入库)。
# 本模块是唯一计算方: 逐日分类 token 折算为 Credit 随 by-model 下发,
# 折扣/折后单价任何接口不得向外透出; 面板只接收算好的 credit 数值。
#
# 目录价按模型维度 (与厂商无关, 不同厂商同目录模型同价); 模型 label 与目录键的
# 对应: 精确命中目录键, 或去掉 '厂商/' 前缀后以目录键结尾 (如 volcengine/deepseek-v4.1-flash
# -> deepseek-v4.1-flash)。厂商归属取自 VMP provider label (查 token 时天然可得)。

CATALOG_PRICES = {
    # 模型目录价 (公开信息, 1 Credit = 1 元; 单位 Credit / 百万 tokens = 元/千token x 1000;
    # 由 release/build_pricing.py 从内部目录价表生成, 生效日历史区间语义 [from, 下一条 from))
    # 按模型维度与厂商无关; 新模型上线在源表维护后重跑本脚本, 或直接增补此处
    "MiniMax-M3": [{"from": "2026-07-01", "input": 7.92, "cached": 1.58, "output": 31.7}],
    "MiniMax-M3.1-Flash": [{"from": "2026-11-09", "input": 1, "cached": 0.1, "output": 4}],
    "MiniMax-M4": [{"from": "2026-12-08", "input": 5, "cached": 0.3, "output": 20}],
    "deepseek-v4-flash": [{"from": "2026-07-01", "input": 3, "cached": 0.1, "output": 9}],
    "deepseek-v4-flash-0731": [{"from": "2026-07-01", "input": 2, "cached": 0.04, "output": 8}],
    "deepseek-v4-pro": [{"from": "2026-07-01", "input": 9, "cached": 0.3, "output": 27}],
    "deepseek-v4.1-flash": [{"from": "2026-09-20", "input": 2, "cached": 0.04, "output": 8}],
    "doubao-seed-2.1-pro": [{"from": "2026-07-01", "input": 6, "cached": 1.2, "output": 30}],
    "doubao-seed-evolving": [{"from": "2026-08-01", "input": 6, "cached": 1.2, "output": 30}],
    "glm-5-3-260814": [{"from": "2026-08-01", "input": 8, "cached": 2, "output": 28}],
    "glm-5.1": [{"from": "2026-07-01", "input": 8, "cached": 2, "output": 28}],
    "glm-5.2": [{"from": "2026-07-01", "input": 8, "cached": 2, "output": 28}],
    "glm-5.3": [{"from": "2026-08-01", "input": 8, "cached": 2, "output": 28}],
    "glm-5.3-flash": [{"from": "2026-08-27", "input": 0.8, "cached": 0.23, "output": 2.8}],
    "glm-5.4": [{"from": "2026-11-25", "input": 8, "cached": 2, "output": 28}],
    "hy3": [{"from": "2026-07-01", "input": 2, "cached": 0.8, "output": 8}],
    "hy4": [{"from": "2026-11-19", "input": 6, "cached": 0.3, "output": 18}],
    "hy4-flash": [{"from": "2026-11-19", "input": 0.5, "cached": 0.02, "output": 2}],
    "kimi-k2.7": [{"from": "2026-07-01", "input": 6.5, "cached": 1.3, "output": 27}],
    "kimi-k2.7-code": [{"from": "2026-07-01", "input": 6.5, "cached": 1.3, "output": 27}],
    "kimi-k3": [{"from": "2026-07-01", "input": 20, "cached": 2, "output": 100}, {"from": "2026-09-14", "input": 20, "cached": 2, "output": 100}],
    "kimi-k3.1-pro": [{"from": "2026-11-09", "input": 13, "cached": 1.3, "output": 68}],
    "qwen3.7-max": [{"from": "2026-07-01", "input": 12, "cached": 1.2, "output": 36}],
    "qwen3.7-plus": [{"from": "2026-07-01", "input": 2, "cached": 0.4, "output": 8}],
    "qwen3.8-flash": [{"from": "2026-08-01", "input": 0.8, "cached": 0.1, "output": 2.7}],
    "qwen3.8-max": [{"from": "2026-09-03", "input": 12, "cached": 1.5, "output": 36}],
    "qwen4-max": [{"from": "2026-11-18", "input": 10, "cached": 0.5, "output": 30}],
}


def _catalog_model_for(model_label, catalog):
    """VMP 模型 label -> 目录模型名: 精确命中目录键, 或 '厂商/' 前缀 + 目录键结尾;
    目录外模型返回 None (credit=null 降级)"""
    if model_label in catalog:
        return model_label
    for key in catalog:
        if model_label.endswith("/" + key):
            return key
    return None


# ---------------------------------------------------------------- 标签归一化 (provider / model)
# VMP 时序点写入后不回溯修正, 定时 SQL 归一化规则上线前写入的历史点会残留原始 label:
#   provider: 英文/杂写法 (Volcengine / Tencent / zhipu-response) 与 unknown
#   model:    带日期后缀的上游模型名 (kimi-k3-1-pro-261024)
# 函数侧统一兜底归一, 保证: ① 同一厂商不因写法不同被拆成两家 (by-provider 拆家);
# ② 折扣表 (键=中文厂商名) 查得到, 不会因英文 label 查不到而整天丢弃 Credit;
# ③ 白名单外的 label 一律视同缺 label, 绝不原样下发 (面板不猜厂商)。

# 权威厂商白名单: 定时 SQL 归一化后的标签集合 (折扣表以此为键, 见 discount.json)
PROVIDER_WHITELIST = frozenset({
    "火山", "智谱", "百炼", "稀宇", "腾讯", "腾讯测试", "百度", "月之暗面",
})

# 历史脏 label -> 权威厂商名 (小写精确匹配; 只收录已确认出现过的写法, 不做模糊猜测)
PROVIDER_ALIASES = {
    "volcengine": "火山",
    "ark": "火山",
    "zhipu": "智谱",
    "zhipu-response": "智谱",
    "bigmodel": "智谱",
    "dashscope": "百炼",
    "aliyun": "百炼",
    "minimax": "稀宇",
    "tencent": "腾讯",
    "baidu": "百度",
    "qianfan": "百度",
    "moonshot": "月之暗面",
}

# 上游模型名的日期后缀 (如 kimi-k3-1-pro-261024 / glm-5-2-260617)
_MODEL_DATE_SUFFIX = re.compile(r"[-_]\d{6}$")

# 白名单按长度降序: 保证 腾讯测试 先于 腾讯 匹配 (与定时 SQL 把 腾讯测试% 排在 腾讯% 之前同口径)
_PROVIDER_BY_LEN = tuple(sorted(PROVIDER_WHITELIST, key=len, reverse=True))


def normalize_provider(raw):
    """VMP provider label -> 权威中文厂商名; 白名单外 (含 unknown / 空) 返回 "" (视同缺 label)。
    匹配顺序: 白名单精确 -> 英文别名 -> 中文前缀 (与定时 SQL 的 LIKE '厂商%' 同口径)。"""
    s = (raw or "").strip()
    if not s:
        return ""
    if s in PROVIDER_WHITELIST:
        return s
    alias = PROVIDER_ALIASES.get(s.lower())
    if alias:
        return alias
    for name in _PROVIDER_BY_LEN:
        if s.startswith(name):
            return name
    return ""


def _canonical_model_key(s):
    """模型名比较键: 小写 + 去掉分隔符 (kimi-k3-1-pro 与 kimi-k3.1-pro 同键)"""
    return re.sub(r"[-_.]", "", s.lower())


def normalize_model(raw, catalog=None):
    """VMP model label -> 目录模型名 (仅在能唯一对上目录键时归一, 否则原样返回)。
    归一顺序: 已能对上目录 (含 '厂商/目录键') 则不动 -> 去日期后缀 -> 分隔符无关匹配。
    目录外模型 (如 hy3) 与歧义命中一律原样返回, 交 _catalog_model_for 走 credit=null 降级。"""
    if not raw:
        return raw
    cat = CATALOG if catalog is None else catalog
    if _catalog_model_for(raw, cat):
        return raw
    bare = raw.rsplit("/", 1)[-1]
    stripped = _MODEL_DATE_SUFFIX.sub("", bare)
    for cand in (bare, stripped):
        if cand and cand != raw and _catalog_model_for(cand, cat):
            return cand
    key = _canonical_model_key(stripped)
    if not key:
        return raw
    hits = [k for k in cat if _canonical_model_key(k) == key]
    return hits[0] if len(hits) == 1 else raw


def _price_on(hist, date_str):
    """价格/折扣生效区间查询: 最后一条 from <= 当天的记录; 无条目返回 None。
    区间语义 [from, 下一条 from)"""
    result = None
    for entry in hist:
        if entry["from"] <= date_str:
            result = entry
        else:
            break
    return result


def _catalog_price_on(catalog, cat_model, date_str):
    """某天生效的目录价 (input, cached, output) 三元组; 无条目返回 None"""
    e = _price_on(catalog.get(cat_model, []), date_str)
    return (e["input"], e["cached"], e["output"]) if e else None


def _discount_path():
    """折扣表路径: DISCOUNT_FILE 环境变量 > 与本模块同目录 discount.json"""
    explicit = os.environ.get("DISCOUNT_FILE", "").strip()
    if explicit:
        return explicit
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "discount.json")


def load_discounts():
    """读取厂商×模型折扣表; 缺失/损坏返回 {} (所有模型 credit=null, 面板显示 --)。
    结构: {"<provider>": {"<目录模型>": [{"from": "YYYY-MM-DD", "factor": x}, ...]}}
    按生效日升序; _comment 键自动忽略。折扣率不出本模块"""
    try:
        with open(_discount_path(), "r", encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        print(f"[warn] discount 折扣表不可用 ({e}), 所有模型 credit 将返回 null", flush=True)
        return {}
    out = {}
    for provider, models in raw.items():
        if provider.startswith("_") or not isinstance(models, dict):
            continue
        sub = {}
        for model, hist in models.items():
            if not isinstance(hist, list):
                continue
            entries = [e for e in hist if isinstance(e, dict)
                       and isinstance(e.get("from"), str)
                       and isinstance(e.get("factor"), (int, float))]
            if entries:
                entries.sort(key=lambda x: x["from"])
                sub[model] = entries
        if sub:
            out[provider] = sub
    return out


def _discount_on(discounts, provider, cat_model, date_str):
    """某天生效的折扣系数; 无条目返回 None (不默认原价, 防止漏维护静默按原价计量)"""
    e = _price_on(discounts.get(provider, {}).get(cat_model, []), date_str)
    return e["factor"] if e else None


def credit_for_routes(catalog, discounts, model_label, routes):
    """窗口 Credit 分项: 逐厂商 × 逐日 Σ (未命中×input + 命中×cached + 输出×output) × 折扣 ÷ 百万,
    目录价与折扣各自按当日生效值分段求和。routes 为该模型按 VMP provider 拆分的逐日明细
    (by-model 的 routes 字段): 厂商归属精确到每个 token, 同一模型的流量分布在多个厂商时
    各按自己的折扣计量, 不再把整个模型归到流量最大的厂商。
    返回 {"total", "input", "cached", "output", "daily":[{date, credit, input, cached, output}],
    "by_provider": {provider: {"total","input","cached","output"}}}
    (单位 Credit); daily 日期升序, 某天无生效目录价/折扣时该天不出现在 daily 中
    (面板据此断线而非按旧系数回退)。某天有流量但部分厂商缺目录价/折扣时, 该天整体不进
    daily 也不计入 total (面板断线, 不把缺折扣的厂商静默少算) —— by_provider 用同一套
    unpriced 过滤, 保证各厂商分项之和恒等于行级 total (面板展开子行不会与父行对不上)。
    目录外模型 / 无 routes / 全窗口无折扣条目 返回 None (面板 --)"""
    cat_model = _catalog_model_for(model_label, catalog)
    if not cat_model or not routes:
        return None
    agg = {"total": 0.0, "input": 0.0, "cached": 0.0, "output": 0.0}
    by_date = {}  # date -> [input, cached, output] (插入顺序即日期升序)
    by_prov = {}  # provider -> {date: [input, cached, output]}
    unpriced = set()  # 有流量但缺目录价/折扣的日期
    has = False
    for route in routes:
        provider = route["provider"]
        for row in route["daily"]:
            price = _catalog_price_on(catalog, cat_model, row["date"])
            factor = _discount_on(discounts, provider, cat_model, row["date"])
            if price is None or factor is None:
                if (row.get("req_tokens") or 0) + (row.get("rsp_tokens") or 0) > 0:
                    unpriced.add(row["date"])
                continue
            has = True
            i = max(row["req_tokens"] - row["cached_tokens"], 0) * price[0] * factor / 1e6
            c = row["cached_tokens"] * price[1] * factor / 1e6
            o = row["rsp_tokens"] * price[2] * factor / 1e6
            acc = by_date.setdefault(row["date"], [0.0, 0.0, 0.0])
            acc[0] += i
            acc[1] += c
            acc[2] += o
            pacc = by_prov.setdefault(provider, {}).setdefault(row["date"], [0.0, 0.0, 0.0])
            pacc[0] += i
            pacc[1] += c
            pacc[2] += o
    if not has:
        return None
    daily = []
    for date_str, acc in sorted(by_date.items()):
        if date_str in unpriced:
            continue
        credit = sum(acc)
        agg["input"] += acc[0]
        agg["cached"] += acc[1]
        agg["output"] += acc[2]
        agg["total"] += credit
        daily.append({"date": date_str, "credit": credit, "input": acc[0], "cached": acc[1], "output": acc[2]})
    if not daily:
        return None  # 全窗口都有流量但缺价目/折扣: 整体无计量 (与旧口径一致, 面板 --)
    agg["daily"] = daily
    # 厂商分项: 与行级共用 unpriced 过滤, 各厂商之和恒等于 agg["total"];
    # 整窗口都落在 unpriced 的厂商不出现在 by_provider (面板子行显示 -- 而非 0)
    prov_out = {}
    for provider, by_d in by_prov.items():
        pi = pc = po = 0.0
        kept = False
        for date_str, acc in by_d.items():
            if date_str in unpriced:
                continue
            kept = True
            pi += acc[0]
            pc += acc[1]
            po += acc[2]
        if kept:
            prov_out[provider] = {"total": pi + pc + po, "input": pi, "cached": pc, "output": po}
    agg["by_provider"] = prov_out
    return agg


# ---------------------------------------------------------------- PromQL 查询编排


def vmp_totals(consumer, window, auth=None, eval_ts=None):
    """窗口合计: 四类 token + 请求数 (Gauge 用 sum_over_time, 共用 eval_ts 消除多指标时间错位)"""
    ts = _live_eval_ts() if eval_ts is None else eval_ts
    w = window_span(window, ts)
    base = f'{{consumer="{esc(consumer)}"}}[{w}]'
    q = _union_metrics([
        (key, f"sum(sum_over_time({metric}{base}))")
        for key, metric in METRICS
    ])
    totals = {key: 0.0 for key, _ in METRICS}
    totals.update(_vector_metric_values(vmp_instant(q, ts, auth)))
    return totals


COMPARE_LABEL = {"today": "yesterday", "week": "prev_week", "month": "prev_month"}


def _prev_eval_ts(window, base_ts=None):
    """环比基准时刻: today -> 昨日同刻; week -> 上周同刻; month -> 上月同刻
    (日号超出上月天数时钳到上月末, 如 3/31 -> 2/28)"""
    now = now_ts() if base_ts is None else int(base_ts)
    if window == "today":
        return now - 86400
    if window == "week":
        return now - 7 * 86400
    d = datetime.fromtimestamp(now, tz=TZ)
    y, m = (d.year - 1, 12) if d.month == 1 else (d.year, d.month - 1)
    day = min(d.day, monthrange(y, m)[1])
    return int(datetime(y, m, day, d.hour, d.minute, d.second, tzinfo=TZ).timestamp())


def vmp_totals_prev(consumer, window, auth=None, eval_ts=None):
    """上一等长日历周期合计 (环比基准): 窗口宽相同, 评估点回移一个周期。
    today → 昨日同时段; week → 上周同时段; month → 上月同时段"""
    base = _live_eval_ts() if eval_ts is None else eval_ts
    w = window_span(window, base)
    ts = _prev_eval_ts(window, base)
    selector = f'{{consumer="{esc(consumer)}"}}[{w}]'
    q = _union_metrics([
        (key, f"sum(sum_over_time({metric}{selector}))")
        for key, metric in METRICS
    ])
    totals = {key: 0.0 for key, _ in METRICS}
    totals.update(_vector_metric_values(vmp_instant(q, ts, auth)))
    return totals


def _daily_bundle_one(consumer, day_start_ts, eval_ts, window, auth):
    """单日全部指标一次取回 (按 model/provider 保留分组)。
    daily / daily-credit / by-model 的逐日明细共用这一条完全相同的原始查询,
    既把查询数从 天×4 降到 天×1, 又能让三者在 VMP 原始查询缓存上直接复用。"""
    base = f'{{consumer="{esc(consumer)}"}}[{window}]'
    q = _union_metrics([
        (key, f"sum by (model, provider) (sum_over_time({metric}{base}))")
        for key, metric in METRICS
    ])
    return day_start_ts, _vector_metric_pairs(vmp_instant(q, eval_ts, auth))


_DAY_ORIGIN = 57600  # UTC+8 本地日零点相对 epoch 的偏移: 所有本地日零点 ≡ 57600 (mod 86400)


def _chunk_bounds(day_start_ts, today0):
    """day_start_ts 所在对齐分块覆盖的 [首个日零点, 末个日零点]:
    只含已完结日 (≤ 昨日) 且不早于保留期下界。分块边界按本地日零点固定对齐,
    因此不同端点 (daily 14 天 / by-model 本月) 落到同一分块时查询参数完全一致, 可复用原始缓存。"""
    span = VMP_RANGE_CHUNK_DAYS * 86400
    first = ((day_start_ts - _DAY_ORIGIN) // span) * span + _DAY_ORIGIN
    last = first + span - 86400
    floor = today0 - (RETENTION_DAYS - 1) * 86400
    return max(first, floor), min(last, today0 - 86400)


def _daily_chunk_range(consumer, first_ds, last_ds, auth):
    """一个对齐分块内全部已完结日的批量 range query (1 条顶 N 条 instant)。
    每个 step = 该日次日零点, sum_over_time([1d]) 覆盖整日, 语义与逐日 instant 完全一致;
    返回 {day_start: {bru_metric: [(model, provider, value)]}}。"""
    base = f'{{consumer="{esc(consumer)}"}}[1d]'
    q = _union_metrics([
        (key, f"sum by (model, provider) (sum_over_time({metric}{base}))")
        for key, metric in METRICS
    ])
    result = vmp_query_range(q, first_ds + 86400, last_ds + 86400, 86400, auth)
    out = {}
    for key, labels, values in _range_metric_series(result):
        model = normalize_model(labels.get("model", ""))
        provider = normalize_provider(labels.get("provider", ""))
        for ts, val in values:
            ds = int(float(ts)) - 86400
            if ds < first_ds or ds > last_ds:
                continue
            out.setdefault(ds, {}).setdefault(key, []).append((model, provider, float(val)))
    return out


def _daily_bundles(consumer, day_starts, today0, cur_ts, auth):
    """取回若干本地日的 (model, provider) 分组指标: {day_start: {bru_metric: [(model, provider, value)]}}。
    已完结日按对齐分块走 range query (每块 1 条, 跨端点参数一致可复用原始缓存);
    当日仍用 1 条 instant ([至今]@cur_ts)。VMP_DAILY_RANGE=0 时回退逐日 instant。"""
    out = {}
    if not VMP_DAILY_RANGE:
        with ThreadPoolExecutor(max_workers=DAILY_QUERY_WORKERS) as pool:
            futs = []
            for ds in day_starts:
                ets, window = (cur_ts, today_span(cur_ts)) if ds == today0 else (ds + 86400, "1d")
                futs.append(pool.submit(_daily_bundle_one, consumer, ds, ets, window, auth))
            for f in futs:
                ds, by_key = f.result()
                out[ds] = by_key
        return out

    chunks = set()
    for ds in day_starts:
        if ds >= today0:
            continue
        first, last = _chunk_bounds(ds, today0)
        if first <= last:
            chunks.add((first, last))
    with ThreadPoolExecutor(max_workers=DAILY_QUERY_WORKERS) as pool:
        futs = [pool.submit(_daily_chunk_range, consumer, first, last, auth)
                for first, last in sorted(chunks)]
        today_fut = None
        if today0 in day_starts:
            today_fut = pool.submit(_daily_bundle_one, consumer, today0, cur_ts, today_span(cur_ts), auth)
        for f in futs:
            for ds, by_key in f.result().items():
                out.setdefault(ds, {}).update(by_key)
        if today_fut is not None:
            ds, by_key = today_fut.result()
            out[ds] = by_key
    wanted = set(day_starts)
    return {ds: by_key for ds, by_key in out.items() if ds in wanted}


def vmp_daily(consumer, days, auth=None, eval_ts=None):
    """近 N 个本地日桶。历史天: [1d]@次日零点 (按对齐分块走 range query); 当日: [至今]@eval_ts (部分数据)"""
    cur_ts = _live_eval_ts() if eval_ts is None else eval_ts
    today0 = today_start_ts(cur_ts)
    day_starts = [today0 - i * 86400 for i in range(days - 1, -1, -1)]
    results = {}
    for ds, by_key in _daily_bundles(consumer, day_starts, today0, cur_ts, auth).items():
        for key, pairs in by_key.items():
            results[(ds, key)] = sum(val for _, _, val in pairs)

    rows = []
    for ds in day_starts:
        req = results.get((ds, "req_tokens"), 0.0)
        cached = results.get((ds, "cached_tokens"), 0.0)
        rows.append({
            "date": fmt_date(ds),
            "req_tokens": round(req),
            "rsp_tokens": round(results.get((ds, "rsp_tokens"), 0.0)),
            "cached_tokens": round(cached),
            "cache_hit_rate": round(cached / req, 4) if req else None,
            "request_count": round(results.get((ds, "request_count"), 0.0)),
            "complete": ds < today0,  # 当日未完结标记 (面板据此降透明度)
        })
    return rows


def _credit_for_pairs(groups, date):
    """按 (model, provider) 分组计算某桶 Credit (Credit, has_price)。
    groups: {(model, provider): {req_tokens, rsp_tokens, cached_tokens}};
    目录外/无折扣的分组跳过; has_price=False 表示该桶无可计价分组 (与空桶区分)"""
    credit = 0.0
    has = False
    for (model, provider), vals in groups.items():
        cat_model = _catalog_model_for(model, CATALOG)
        if not cat_model:
            continue
        price = _catalog_price_on(CATALOG, cat_model, date)
        factor = _discount_on(DISCOUNTS, provider, cat_model, date)
        if price is None or factor is None:
            continue
        has = True
        req = round(vals.get("req_tokens", 0.0))
        cached = round(vals.get("cached_tokens", 0.0))
        rsp = round(vals.get("rsp_tokens", 0.0))
        credit += max(req - cached, 0) * price[0] * factor / 1e6
        credit += cached * price[1] * factor / 1e6
        credit += rsp * price[2] * factor / 1e6
    return credit, has


def _token_groups(groups):
    """(model, provider) 分组 -> [{model, provider, tokens}], 随 daily-credit / hourly-credit 下发。
    面板据此把 Tokens 精确归属到「厂商/模型」路由, 取网关 /v1/models 的 Credit 系数自算
    (Tokens 合计口径, 与 credit 的 token 类型计量互不依赖); 只保留有流量的分组, 按 Tokens 降序"""
    out = [
        {"model": m, "provider": p, "tokens": round(v.get("req_tokens", 0.0) + v.get("rsp_tokens", 0.0))}
        for (m, p), v in groups.items()
    ]
    return sorted((g for g in out if g["tokens"] > 0), key=lambda g: (-g["tokens"], g["model"], g["provider"]))


def vmp_daily_credit(consumer, days, auth=None, eval_ts=None):
    """近 N 个本地日 (UTC+8) 的逐日 Credit, 日期范围与 /v1/usage/daily 完全一致。
    逐日按 model+provider 分组, 以当日生效目录价 × 厂商折扣计量, 并随行下发 groups
    (厂商×模型 Tokens 拆分) 供面板按网关系数自算另一种口径。
    空日 (无任何流量) 返回 credit=0.0, 与 daily 的 token 0 对齐、折线连续;
    有流量但没有任何可计价分组时返回 None (面板断线)。已完结日按对齐分块走 range query
    (每块 1 条), 与 daily / by-model 的逐日明细使用完全相同的原始查询, 可跨端点复用缓存。
    provider 取 VMP label (中文名, 即折扣表厂商键), 同一模型多 provider 时分别计量"""
    cur_ts = _live_eval_ts() if eval_ts is None else eval_ts
    today0 = today_start_ts(cur_ts)
    day_starts = [today0 - i * 86400 for i in range(days - 1, -1, -1)]
    cells = {}  # (day_start, key) -> [(model, provider, value)]
    for ds, by_key in _daily_bundles(consumer, day_starts, today0, cur_ts, auth).items():
        for key, pairs in by_key.items():
            cells[(ds, key)] = pairs

    out = []
    for ds in day_starts:
        groups = {}
        for key in ("req_tokens", "rsp_tokens", "cached_tokens"):
            for model, provider, val in cells.get((ds, key), []):
                if not model or not provider:
                    continue
                groups.setdefault((model, provider), {})[key] = val
        credit, has = _credit_for_pairs(groups, fmt_date(ds))
        # 空日 = 确定 0 Credit (与 token 0 对齐); 有流量但无价目才断线
        out.append({"date": fmt_date(ds), "credit": credit if (has or not groups) else None,
                    "groups": _token_groups(groups)})
    return out


def vmp_hourly_credit(consumer, hours, auth=None, eval_ts=None):
    """近 N 个小时桶 (整点对齐) + 当前未完结小时的逐时 Credit; ts 与 /v1/usage/hourly 对齐。
    历史整点桶用一条 range query ([1h] step=1h) 取回, 当前小时用一条 instant query
    取回; 每个桶按 model+provider 分组计量。空桶返回 credit=0.0, 有流量但无可计价
    分组时返回 None (面板断线)"""
    now = _live_eval_ts() if eval_ts is None else int(eval_ts)
    hour0 = now - (now % 3600)
    start = hour0 - (hours - 1) * 3600
    metrics = [(k, m) for k, m in METRICS if k in ("req_tokens", "rsp_tokens", "cached_tokens")]
    cells = {}  # (hour_start, key) -> [(model, provider, value)]

    def fetch_history():
        if hour0 < start + 3600:
            return []
        selector = f'{{consumer="{esc(consumer)}"}}[1h]'
        q = _union_metrics([
            (key, f"sum by (model, provider) (sum_over_time({metric}{selector}))")
            for key, metric in metrics
        ])
        return vmp_query_range(q, start + 3600, hour0, 3600, auth)

    span_min = max((now - hour0) // 60, 1)

    def fetch_current():
        if span_min <= 1:  # 整点刚过 1 分钟内不补, 与 vmp_hourly 一致
            return {}
        selector = f'{{consumer="{esc(consumer)}"}}[{span_min}m]'
        q = _union_metrics([
            (key, f"sum by (model, provider) (sum_over_time({metric}{selector}))")
            for key, metric in metrics
        ])
        return _vector_metric_pairs(vmp_instant(q, now, auth))

    # 历史区间与当前小时并行, 避免两次 VMP 查询串行叠加超过面板 10s 超时
    with ThreadPoolExecutor(max_workers=2) as pool:
        f_history = pool.submit(fetch_history)
        f_current = pool.submit(fetch_current)
        result, current = f_history.result(), f_current.result()

    for key, labels, values in _range_metric_series(result):
        model = normalize_model(labels.get("model", ""))
        provider = normalize_provider(labels.get("provider", ""))
        for ts, val in values:
            bucket = int(float(ts)) - 3600
            cells.setdefault((bucket, key), []).append((model, provider, float(val)))
    for key, pairs in current.items():
        cells[(hour0, key)] = pairs

    out = []
    bs = start
    while bs <= hour0:
        groups = {}
        for key in ("req_tokens", "rsp_tokens", "cached_tokens"):
            for model, provider, val in cells.get((bs, key), []):
                # 缺 model/provider label 的流量无法定位厂商折扣, 与 daily-credit 口径一致不计入分组
                if not model or not provider:
                    continue
                groups.setdefault((model, provider), {})[key] = val
        credit, has = _credit_for_pairs(groups, fmt_date(bs))
        out.append({"ts": bs, "credit": credit if (has or not groups) else None,
                    "groups": _token_groups(groups)})
        bs += 3600
    return out


def vmp_breakdown(consumer, window, label, auth=None, eval_ts=None):
    """by-model / by-provider 拆分。provider label 直接是中文名, 无需映射
    cached_tokens: 输入中的缓存命中部分 (OpenAI 规范 req_tokens 含缓存命中),
    面板据此拆出 输入(未命中) = req_tokens - cached_tokens 分别计量"""
    ts = _live_eval_ts() if eval_ts is None else eval_ts
    w = window_span(window, ts)
    base = f'{{consumer="{esc(consumer)}"}}[{w}]'
    q = _union_metrics([
        (key, f"sum by (model, provider) (sum_over_time({metric}{base}))")
        for key, metric in METRICS
    ])
    by_key = _vector_metric_pairs(vmp_instant(q, ts, auth))
    agg = {}
    for key, pairs in by_key.items():
        bucket = agg.setdefault(key, {})
        for model, provider, val in pairs:
            group = model if label == "model" else provider
            group = group or "unknown"
            bucket[group] = bucket.get(group, 0.0) + val
    req = agg.get("req_tokens", {})
    rsp = agg.get("rsp_tokens", {})
    cached = agg.get("cached_tokens", {})
    count = agg.get("request_count", {})
    # 多模型无数据时返回空序列, data 为空, 面板显示"暂无调用记录"
    keys = sorted(set(req) | set(rsp), key=lambda k: req.get(k, 0) + rsp.get(k, 0), reverse=True)
    grand = sum(req.get(k, 0) + rsp.get(k, 0) for k in keys)
    return [
        {
            label: k,
            "req_tokens": round(req.get(k, 0)),
            "rsp_tokens": round(rsp.get(k, 0)),
            "cached_tokens": round(cached.get(k, 0)),
            "total_tokens": round(req.get(k, 0) + rsp.get(k, 0)),
            "request_count": round(count.get(k, 0)),
            "share": round((req.get(k, 0) + rsp.get(k, 0)) / grand, 4) if grand > 0 else None,
        }
        for k in keys
    ]


def _daily_rows(day_starts, days):
    """{day_start -> {key: value}} -> 逐日明细行 (无流量日补 0, 日期逐日连续)"""
    rows = []
    for ds in day_starts:
        cell = days.get(ds, {})
        req, rsp = cell.get("req_tokens", 0.0), cell.get("rsp_tokens", 0.0)
        cached = cell.get("cached_tokens", 0.0)
        rows.append({
            "date": fmt_date(ds),
            "req_tokens": round(req),
            "rsp_tokens": round(rsp),
            "cached_tokens": round(cached),
            "total_tokens": round(req + rsp),
        })
    return rows


def vmp_model_daily(consumer, window, auth=None, eval_ts=None):
    """窗口内 逐日 × 逐模型 的 req/rsp/cached tokens (服务端 Credit 分段计量 +
    旧面板按日生效系数分段自算共用同一份数据), 以及 逐日 × 逐(厂商, 模型) 的同一份拆分。
    历史天 [1d]@次日零点 (按对齐分块走 range query); 当日 [至今]@eval_ts; 无流量日补 0, 日期逐日连续。
    返回 ({model: rows}, {(model, provider): rows}, {(model, provider): request_count}):
    前两者出自同一批查询 (sum by (model, provider)), 查询数与只按 model 拆分相同, 行级数字也完全一致;
    第三项是厂商级请求数合计 —— request_count 本就在同一批查询里 (METRICS 已含), 只做窗口聚合,
    不下发逐日明细, 避免 by-model 响应体按 天×厂商 膨胀。
    缺 provider label 的流量以 (model, "") 单独成组, 不丢数。"""
    cur_ts = _live_eval_ts() if eval_ts is None else eval_ts
    today0 = today_start_ts(cur_ts)
    day_starts = window_day_starts(window, cur_ts)
    pair_cells = {}  # (model, provider) -> {day_start -> {key: value}}
    model_cells = {}  # model -> {day_start -> {key: value}}
    pair_counts = {}  # (model, provider) -> 窗口内 request_count 合计 (仅聚合, 不进逐日明细)
    for ds, by_key in _daily_bundles(consumer, day_starts, today0, cur_ts, auth).items():
        for key, pairs in by_key.items():
            if key == "request_count":
                for model, provider, val in pairs:
                    if not model:
                        continue
                    k = (model, provider)
                    pair_counts[k] = pair_counts.get(k, 0.0) + val
                continue
            if key not in ("req_tokens", "rsp_tokens", "cached_tokens"):
                continue
            for model, provider, val in pairs:
                if not model:
                    continue
                pcell = pair_cells.setdefault((model, provider), {}).setdefault(ds, {})
                pcell[key] = pcell.get(key, 0.0) + val
                mcell = model_cells.setdefault(model, {}).setdefault(ds, {})
                mcell[key] = mcell.get(key, 0.0) + val
    by_pair = {pair: _daily_rows(day_starts, days) for pair, days in pair_cells.items()}
    by_model = {model: _daily_rows(day_starts, days) for model, days in model_cells.items()}
    return by_model, by_pair, pair_counts


def vmp_ttft(consumer, hours, group_by, auth=None):
    """per-model/provider TTFT。ttft_avg_ms 是每分钟均值, 窗口内按分钟等权平均;
    samples_min = 分钟样本数。按请求加权需 VMP recording rule (二期)"""
    base = f'{{consumer="{esc(consumer)}"}}[{hours}h]'
    q = _union_metrics([
        ("ttft", f"sum by ({group_by}) (avg_over_time({TTFT_METRIC}{base}))"),
        ("samples", f"sum by ({group_by}) (count_over_time({TTFT_METRIC}{base}))"),
    ])
    by_key = _vector_metric_by_label(vmp_instant(q, auth=auth), group_by)
    ttft = by_key.get("ttft", {})
    samples = by_key.get("samples", {})
    return [
        {group_by: k, "ttft_avg_ms": round(v, 1), "samples_min": int(samples.get(k, 0))}
        for k, v in sorted(ttft.items(), key=lambda kv: kv[1])
    ]


def vmp_hourly(consumer, hours, auth=None, eval_ts=None):
    """近 N 个小时桶 (整点对齐) + 当前未完结小时。每桶 = 该小时四指标合计。
    历史整点桶用 query_range sum_over_time([1h]) step=1h (每步独立全窗口聚合);
    当前未完结小时用动态窗口 instant 补 (评估时刻统一走 _live_eval_ts, 与 summary/by-model 对齐);
    无流量小时补 0, 保证横轴逐小时连续"""
    now = _live_eval_ts() if eval_ts is None else int(eval_ts)
    hour0 = now - (now % 3600)  # 当前小时起点
    start = hour0 - (hours - 1) * 3600  # 最早桶起点
    buckets = {}

    def fetch_history():
        if hour0 < start + 3600:
            return []
        selector = f'{{consumer="{esc(consumer)}"}}[1h]'
        q = _union_metrics([
            (key, f"sum(sum_over_time({metric}{selector}))")
            for key, metric in METRICS
        ])
        return vmp_query_range(q, start + 3600, hour0, 3600, auth)

    span_min = max((now - hour0) // 60, 1)

    def fetch_current():
        if span_min <= 1:  # 整点刚过 1 分钟内不补, 避免空桶
            return {}
        selector = f'{{consumer="{esc(consumer)}"}}[{span_min}m]'
        q = _union_metrics([
            (key, f"sum(sum_over_time({metric}{selector}))")
            for key, metric in METRICS
        ])
        return _vector_metric_values(vmp_instant(q, now, auth))

    # 历史区间与当前小时并行, 避免两次 VMP 查询串行叠加超过面板 10s 超时
    with ThreadPoolExecutor(max_workers=2) as pool:
        f_history = pool.submit(fetch_history)
        f_current = pool.submit(fetch_current)
        result, current = f_history.result(), f_current.result()

    for key, _, values in _range_metric_series(result):
        for ts, val in values:
            buckets.setdefault(int(float(ts)) - 3600, {})[key] = float(val)
    buckets.setdefault(hour0, {}).update(current)
    rows = []
    bs = start
    while bs <= hour0:  # 从最早桶到当前小时逐桶输出 (缺失置 0)
        b = buckets.get(bs, {})
        rows.append({
            "ts": bs,
            "req_tokens": round(b.get("req_tokens", 0.0)),
            "rsp_tokens": round(b.get("rsp_tokens", 0.0)),
            "cached_tokens": round(b.get("cached_tokens", 0.0)),
            "request_count": round(b.get("request_count", 0.0)),
            "complete": bs < hour0,  # 当前小时未完结标记
        })
        bs += 3600
    return rows


# ---------------------------------------------------------------- 缓存


class TTLCache:
    def __init__(self, ttl):
        self.ttl = ttl
        self._store = {}  # key -> (updated_ts, payload)
        self._expired = set()  # 被 expire_matching 标记为「下次必须重拉」的键
        self._fresh_at = {}  # key -> last_bypass_ts
        self._refreshing = set()  # 后台 stale-while-revalidate 正在刷新的键
        self._refresh_after = {}  # key -> 后台刷新失败后的最早重试时间
        self._lock = threading.Lock()

    def get_fresh(self, key, ttl=None):
        eff_ttl = self.ttl if ttl is None else ttl
        if eff_ttl <= 0:
            return None
        with self._lock:
            if key in self._expired:
                return None
            item = self._store.get(key)
            if item and time.time() - item[0] < eff_ttl:
                return item[1]
            return None

    def get_stale(self, key, include_expired=True):
        with self._lock:
            if not include_expired and key in self._expired:
                return None
            item = self._store.get(key)
            if item and time.time() - item[0] < STALE_TOLERANCE_SEC:
                return item[1]
            return None

    def set(self, key, payload):
        with self._lock:
            self._set_locked(key, payload)

    def set_if_not_newer(self, key, payload, since_ts):
        """后台刷新写回前检查: 若期间同步请求已写入更新值, 不允许旧结果覆盖新值"""
        with self._lock:
            item = self._store.get(key)
            if item and item[0] > since_ts:
                return False
            self._set_locked(key, payload)
            return True

    def _set_locked(self, key, payload):
        if len(self._store) > 2000:  # 容量上限, 防内存膨胀
            self._store.clear()
            self._expired.clear()
            self._fresh_at.clear()
            self._refresh_after.clear()
        self._store[key] = (time.time(), payload)
        self._expired.discard(key)
        self._refresh_after.pop(key, None)

    def claim_refresh(self, key):
        """认领一个后台刷新任务; 同键同时只允许一个, 失败后按 SWR_RETRY_SEC 退避"""
        now = time.time()
        with self._lock:
            if key in self._refreshing:
                return False
            if now < self._refresh_after.get(key, 0):
                return False
            self._refreshing.add(key)
            if len(self._refreshing) > 2000:
                self._refreshing.clear()
                self._refreshing.add(key)
            return True

    def finish_refresh(self, key, success):
        with self._lock:
            self._refreshing.discard(key)
            if success:
                self._refresh_after.pop(key, None)
            elif SWR_RETRY_SEC > 0:
                self._refresh_after[key] = time.time() + SWR_RETRY_SEC
                if len(self._refresh_after) > 4000:
                    self._refresh_after.clear()

    def cancel_refresh(self, key):
        """未真正发出刷新时撤销认领, 不计入失败退避"""
        with self._lock:
            self._refreshing.discard(key)

    def allow_fresh(self, key, cooldown_sec):
        if cooldown_sec <= 0:
            return True
        now = time.time()
        with self._lock:
            last = self._fresh_at.get(key)
            if last is not None and now - last < cooldown_sec:
                return False
            if len(self._fresh_at) > 2000:
                self._fresh_at.clear()
            self._fresh_at[key] = now
            return True

    def expire_matching(self, predicate, min_age_sec=0):
        """将匹配键标记为下次 fresh 读不到 (必须重拉), 但保留原始写入时间供 5xx STALE 兜底。

        min_age_sec > 0 时仅使写入至少经过 min_age_sec 秒的缓存过期, 避免同轮晚到请求误伤刚落库的窄窗口。
        不再靠回拨时间戳实现: TTL >= STALE_TOLERANCE_SEC 时回拨会让 STALE 兜底也一并失效。
        """
        now = time.time()
        with self._lock:
            for k, item in list(self._store.items()):
                if min_age_sec > 0 and now - item[0] < min_age_sec:
                    continue
                if predicate(k):
                    self._expired.add(k)
            if len(self._expired) > 4000:  # 容量上限, 防内存膨胀
                self._expired.clear()


CACHE = TTLCache(CACHE_TTL) if CACHE_TTL > 0 else None


def _canonical_cache_key(path, params, consumer):
    """生成规范缓存键 (剥离 fresh 控制参数, 使 bypass 写入能被常规请求命中)"""
    pairs = []
    for k in sorted(params):
        if k == "fresh":
            continue
        for v in params[k]:
            pairs.append((k, v))
    query = urllib.parse.urlencode(pairs)
    return f"{path}?{query}#{consumer}"


def _window_from_cache_key(key):
    q = key.split("?", 1)[1].rsplit("#", 1)[0] if "?" in key else ""
    qs = urllib.parse.parse_qs(q)
    return (qs.get("window") or qs.get("period") or ["today"])[0]


USAGE_PATHS = ("/v1/usage/summary", "/v1/usage/by-model", "/v1/usage/by-provider")
HOURLY_PATHS = ("/v1/usage/hourly", "/v1/usage/hourly-credit")
DAILY_PATHS = ("/v1/usage/daily", "/v1/usage/daily-credit")
TODAY_PATHS = HOURLY_PATHS + DAILY_PATHS


def _effective_cache_ttl(path, params):
    """含当日窗口的接口 (today / hourly* / daily*) 单独受 TODAY_CACHE_TTL 上限约束, 避免长 TTL 导致今日数字回退"""
    if path in USAGE_PATHS and get_window(params) == "today":
        return TODAY_CACHE_TTL
    if path in TODAY_PATHS:
        return TODAY_CACHE_TTL
    return CACHE_TTL


def _expire_wider_caches(cache, path, params, consumer):
    """窄窗口 (today/week) 回源写入新值时, 使同消费者的宽窗口缓存立即过期, 避免同分期倒挂;
    宽窗口 / 逐日接口回源写入新值时, 使同实例较早 (>= REVERSE_TODAY_MIN_AGE_SEC) 的
    今日 usage 与逐时桶缓存过期, 避免单实例旧值回退。

    失效范围覆盖同一消费者的全部 usage 端点: 只失效同 path 会让
    「供应商分布图 / 明细表」的 week/month 继续命中旧缓存, 与刚回源的窄窗口数据不一致。
    """
    if not cache:
        return
    suffix = f"#{consumer}"
    win = get_window(params) if path in USAGE_PATHS else None

    if path in USAGE_PATHS and win in ("today", "week"):
        targets = ("week", "month") if win == "today" else ("month",)

        def match_wider(k):
            if not k.endswith(suffix):
                return False
            head = k.split("?", 1)[0]
            if head in USAGE_PATHS:
                return _window_from_cache_key(k) in targets
            # 今日回源后, 逐日趋势 (daily / daily-credit) 的最新桶也要重拉
            if win == "today":
                return head in DAILY_PATHS
            return False

        cache.expire_matching(match_wider)

    if (path in USAGE_PATHS and win in ("week", "month")) or path in DAILY_PATHS:
        def match_today(k):
            if not k.endswith(suffix):
                return False
            head = k.split("?", 1)[0]
            if head in USAGE_PATHS:
                return _window_from_cache_key(k) == "today"
            # 只反向失效逐时桶; daily / daily-credit 之间互不打穿 (同批并发回源会互相把刚落库的值打掉)
            return head in HOURLY_PATHS

        cache.expire_matching(match_today, min_age_sec=REVERSE_TODAY_MIN_AGE_SEC)


def _start_background_refresh(cache, cache_key, path, endpoint, consumer, params, auth):
    """stale-while-revalidate: 后台刷新一个过期缓存键; 同键单飞且受刷新/准入双重限流"""
    if not SWR_ENABLED or cache is None or SWR_REFRESH_SEM is None:
        return False
    if not cache.claim_refresh(cache_key):
        return False
    if not SWR_REFRESH_SEM.acquire(blocking=False):
        cache.cancel_refresh(cache_key)
        return False
    if not ADMISSION.acquire(wait_sec=0):
        SWR_REFRESH_SEM.release()
        cache.cancel_refresh(cache_key)
        return False

    def run():
        success = False
        started_at = time.time()
        try:
            payload = endpoint(consumer, params, auth)
            if cache.set_if_not_newer(cache_key, payload, started_at):
                _expire_wider_caches(cache, path, params, consumer)
            success = True
        except Exception as exc:
            # 后台刷新失败不影响当前已返回的 stale 响应; 仅记录非预期异常
            if not isinstance(exc, ApiError):
                print(f"[swr] refresh error {type(exc).__name__}: {exc}", flush=True)
        finally:
            cache.finish_refresh(cache_key, success)
            ADMISSION.release()
            SWR_REFRESH_SEM.release()

    try:
        threading.Thread(target=run, name="bru-swr-refresh", daemon=True).start()
    except Exception:
        ADMISSION.release()
        SWR_REFRESH_SEM.release()
        cache.cancel_refresh(cache_key)
        return False
    return True


# ---------------------------------------------------------------- Mock 数据
# 数值量级与 2026-09-05 线上 B 版快照一致, 模型/供应商名贴合真实目录

MOCK_MODELS = [
    # (model, provider, req_tokens, rsp_tokens, request_count, ttft_ms, samples_min, cached_tokens)
    ("deepseek-v4-pro", "火山", 1667833, 556665, 194, 676.7, 341, 620412),
    ("doubao-seed-2.1-pro", "火山", 1221504, 421027, 189, 303.3, 578, 356008),
    ("glm-5.2", "智谱", 925708, 198445, 50, 959.8, 318, 184930),
    ("qwen3.7-max", "百炼", 281275, 114634, 161, 1342.5, 79, 52310),
    ("MiniMax-M3", "稀宇", 180253, 40469, 88, 812.4, 120, 27460),
    ("hy3", "火山", 90000, 30000, 30, 500.0, 60, 10000),  # 无价目条目, 验证 credit=null 降级
]

MOCK_DAILY_BASE = {
    "req_tokens": 1_050_000,
    "rsp_tokens": 430_000,
    "req_cached_tokens": 360_000,
    "request_count": 160,
}

# mock 目录价 (假数据): 与 MOCK_MODELS 模型对齐, 含 2026-10-20 目录价变更 (验证分段);
# hy3 故意不在目录 (目录外模型, 验证 credit=null 降级)
MOCK_CATALOG = {
    "deepseek-v4-pro":     [{"from": "2026-08-01", "input": 1.00, "cached": 0.20, "output": 3.00}],
    "doubao-seed-2.1-pro": [{"from": "2026-08-01", "input": 1.00, "cached": 0.20, "output": 3.00}],
    "glm-5.2":             [{"from": "2026-08-01", "input": 1.00, "cached": 0.20, "output": 3.00}],
    "qwen3.7-max":         [{"from": "2026-08-01", "input": 2.00, "cached": 0.40, "output": 6.00},
                            {"from": "2026-10-20", "input": 2.50, "cached": 0.50, "output": 7.50}],
    "MiniMax-M3":          [{"from": "2026-08-01", "input": 1.00, "cached": 0.20, "output": 3.00}],
}

# mock 折扣表: 全部 1.0 (无折扣语义), 不携带任何真实折扣信息; 厂商键=VMP provider label
MOCK_DISCOUNT = {
    "火山":  {"deepseek-v4-pro": [{"from": "2026-08-01", "factor": 1.00}],
             "doubao-seed-2.1-pro": [{"from": "2026-08-01", "factor": 1.00}]},
    "智谱":  {"glm-5.2": [{"from": "2026-08-01", "factor": 1.00}]},
    "百炼":  {"qwen3.7-max": [{"from": "2026-08-01", "factor": 1.00}]},
    "稀宇":  {"MiniMax-M3": [{"from": "2026-08-01", "factor": 1.00}]},
    # 目录外模型 (hy3) 无条目 -> credit 恒为 None
}


def _mock_day_value(metric, day_ts):
    """某天某指标的总量 (按天确定性抖动 ±20%)"""
    jitter = ((day_ts // 86400) % 5 - 2) * 0.1
    return MOCK_DAILY_BASE[metric] * (1 + jitter)


def _mock_window_days(q):
    """PromQL 动态窗口 [XdYhZmWs] -> 天数 (浮点, 下限 1 分钟); 无动态窗口返回 None"""
    span = re.search(r"\[(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\]", q)  # 形如 4d17h30m15s / 9h30m / 45m
    if not span or not any(span.groups()):
        return None
    secs = (
        int(span.group(1) or 0) * 86400
        + int(span.group(2) or 0) * 3600
        + int(span.group(3) or 0) * 60
        + int(span.group(4) or 0)
    )
    return max(secs, 60) / 86400


def _mock_vmp_get(path, params):
    """按 PromQL 形态伪造 VMP 返回 (仅供本地开发)"""
    q = params.get("query", "")
    # 批量指标查询: label_replace(... "bru_metric" ...) or ... -> 拆回单指标后逐个伪造
    if PROMQL_METRIC_LABEL in q and "label_replace" in q:
        pattern = re.compile(
            r'^label_replace\(\((.*)\), "' + re.escape(PROMQL_METRIC_LABEL) + r'", "([^"]+)", "", ""\)$',
            re.S,
        )
        out = []
        for part in q.split(" or "):
            m = pattern.match(part.strip())
            if not m:
                raise ValueError("unrecognized batched mock query: " + part[:120])
            subq, key = m.group(1), m.group(2)
            for row in _mock_vmp_get(path, {**params, "query": subq}):
                clone = dict(row)
                clone["metric"] = dict(row.get("metric") or {})
                clone["metric"][PROMQL_METRIC_LABEL] = key
                out.append(clone)
        return out
    eval_ts = int(float(params.get("time", now_ts())))
    by_provider = "by (provider)" in q
    by_label = "sum by" in q

    # TTFT: avg_over_time -> 各 label 的分钟均值; count_over_time -> 分钟样本数
    if "avg_over_time" in q or "count_over_time" in q:
        is_avg = "avg_over_time" in q
        rows = []
        if by_provider:
            agg = {}
            for _, p, _, _, _, ttft, smp, _ in MOCK_MODELS:
                n, s = agg.get(p, (0.0, 0))
                agg[p] = (n + ttft * smp, s + smp)
            for p, (n, s) in agg.items():
                v = n / s if is_avg and s else float(s)
                rows.append({"metric": {"provider": p}, "value": [eval_ts, f"{v:.1f}"]})
        else:
            for m, _, _, _, _, ttft, smp, _ in MOCK_MODELS:
                v = ttft if is_avg else float(smp)
                rows.append({"metric": {"model": m}, "value": [eval_ts, f"{v:.1f}"]})
        return rows

    metric = next((m for m in MOCK_DAILY_BASE if f"{m}{{" in q), None)
    if metric is None:
        return []

    # range query (hourly 用): 按 step 逐桶返回矩阵, 每小时确定性抖动 ±20%
    if "start" in params and "end" in params:
        start, end, step = (int(float(params[k])) for k in ("start", "end", "step"))
        if "by (model, provider)" in q:
            per_model = {"req_tokens": 2, "rsp_tokens": 3, "request_count": 4, "req_cached_tokens": 7}
            idx = per_model.get(metric)
            if idx is None:
                return []
            raw_total = sum(r[idx] for r in MOCK_MODELS) or 1
            scale = MOCK_DAILY_BASE[metric] / raw_total / 24
            rows = []
            for r in MOCK_MODELS:
                values = []
                ts = start
                while ts <= end:
                    jitter = ((ts // 3600) % 5 - 2) * 0.1
                    values.append([ts, f"{r[idx] * scale * (1 + jitter):.1f}"])
                    ts += step
                rows.append({"metric": {"model": r[0], "provider": r[1]}, "values": values})
            return rows
        values = []
        ts = start
        while ts <= end:
            jitter = ((ts // 3600) % 5 - 2) * 0.1
            values.append([ts, f"{MOCK_DAILY_BASE[metric] / 24 * (1 + jitter):.1f}"])
            ts += step
        return [{"metric": {}, "values": values}]

    # sum by (model|provider) 拆分: [1d]+time -> 历史整日 (日级抖动, 与 _mock_day_value 同步);
    # 动态窗口 -> 按窗口时长等比缩放 (窗口合计与逐日明细自洽)
    if by_label:
        if "[1d]" in q and "time" in params:
            factor = 1 + (((eval_ts - 86400) // 86400) % 5 - 2) * 0.1
        elif "[1h]" in q and "time" in params:
            # 与 ungrouped 分时 range 查询的逐小时抖动一致 (ts 为桶末整点)
            factor = (1 + ((eval_ts // 3600) % 5 - 2) * 0.1) / 24
        else:
            factor = _mock_window_days(q) or 1.0
        rows = []
        if "by (model, provider)" in q:
            per_model = {"req_tokens": 2, "rsp_tokens": 3, "request_count": 4, "req_cached_tokens": 7}
            if metric in per_model:
                idx = per_model[metric]
                raw_total = sum(r[idx] for r in MOCK_MODELS) or 1
                scale = MOCK_DAILY_BASE[metric] / raw_total
                rows = [
                    {"metric": {"model": r[0], "provider": r[1]},
                     "value": [eval_ts, f"{r[idx] * scale * factor:.1f}"]}
                    for r in MOCK_MODELS
                ]
        elif by_provider:
            agg = {}
            for _, p, req, rsp, cnt, _, _, cached in MOCK_MODELS:
                slot = agg.setdefault(
                    p, {"req_tokens": 0, "rsp_tokens": 0, "request_count": 0, "req_cached_tokens": 0}
                )
                slot["req_tokens"] += req
                slot["rsp_tokens"] += rsp
                slot["request_count"] += cnt
                slot["req_cached_tokens"] += cached
            for p, vals in agg.items():
                if metric in vals:
                    rows.append({"metric": {"provider": p}, "value": [eval_ts, f"{vals[metric] * factor:.1f}"]})
        else:
            per_model = {"req_tokens": 2, "rsp_tokens": 3, "request_count": 4, "req_cached_tokens": 7}
            if metric in per_model:
                idx = per_model[metric]
                rows = [
                    {"metric": {"model": r[0]}, "value": [eval_ts, f"{r[idx] * factor:.1f}"]}
                    for r in MOCK_MODELS
                ]
        return rows

    # 单指标总量: [1d]+time -> 指定日; 其余动态窗口 (d/h/m 组合) -> 按窗口时长等比缩放
    if "[1d]" in q and "time" in params:
        return [{"metric": {}, "value": [eval_ts, f"{_mock_day_value(metric, eval_ts - 86400):.1f}"]}]
    elapsed = _mock_window_days(q)
    if elapsed is None:
        elapsed = max(now_ts() - today_start_ts(), 60) / 86400
    return [{"metric": {}, "value": [eval_ts, f"{MOCK_DAILY_BASE[metric] * elapsed:.1f}"]}]


if MOCK_MODE:
    _real_vmp_get = _vmp_get

    def _vmp_get(path, params, auth=None):  # noqa: F811
        return _mock_vmp_get(path, params)


# ---------------------------------------------------------------- 端点实现


def _maybe_mock_flag(payload):
    if MOCK_MODE:
        payload["mock"] = True
    return payload


def endpoint_summary(consumer, params, auth):
    window = get_window(params)
    eval_ts = _round_eval_ts(consumer, params)
    window_span(window, eval_ts)  # 校验
    # 当前窗口与上一等长周期并发查询, 共用 eval_ts 消除多指标时间错位
    with ThreadPoolExecutor(max_workers=2) as pool:
        f_cur = pool.submit(vmp_totals, consumer, window, auth, eval_ts)
        f_prev = pool.submit(vmp_totals_prev, consumer, window, auth, eval_ts)
        totals, prev = f_cur.result(), f_prev.result()
    req = totals.get("req_tokens", 0.0)
    cached = totals.get("cached_tokens", 0.0)
    return _maybe_mock_flag({
        "object": "usage_summary",
        "date": fmt_date(eval_ts),
        "timezone": TZ_NAME,
        "consumer": consumer,
        "data": {
            "req_tokens": round(req),
            "rsp_tokens": round(totals.get("rsp_tokens", 0.0)),
            "total_tokens": round(req + totals.get("rsp_tokens", 0.0)),
            "cached_tokens": round(cached),
            "cache_hit_rate": round(cached / req, 4) if req else None,
            "request_count": round(totals.get("request_count", 0.0)),
        },
        "compare": {
            "window": COMPARE_LABEL[window],
            "req_tokens": round(prev.get("req_tokens", 0.0)),
            "rsp_tokens": round(prev.get("rsp_tokens", 0.0)),
            "cached_tokens": round(prev.get("cached_tokens", 0.0)),
            "request_count": round(prev.get("request_count", 0.0)),
        },
        "as_of": eval_ts,
        "data_freshness_sec": _effective_cache_ttl("/v1/usage/summary", params),
    })


def endpoint_daily(consumer, params, auth):
    days = parse_int(params, "days", 7, 1, RETENTION_DAYS)
    eval_ts = _round_eval_ts(consumer, params)
    return _maybe_mock_flag({
        "object": "list",
        "timezone": TZ_NAME,
        "retention_days": RETENTION_DAYS,
        "data": vmp_daily(consumer, days, auth, eval_ts),
    })


def endpoint_daily_credit(consumer, params, auth):
    days = parse_int(params, "days", 7, 1, RETENTION_DAYS)
    eval_ts = _round_eval_ts(consumer, params)
    return _maybe_mock_flag({
        "object": "list",
        "timezone": TZ_NAME,
        "retention_days": RETENTION_DAYS,
        "as_of": eval_ts,
        "data": vmp_daily_credit(consumer, days, auth, eval_ts),
    })


def endpoint_by_model(consumer, params, auth):
    window = get_window(params)
    eval_ts = _round_eval_ts(consumer, params)
    window_span(window, eval_ts)  # 校验
    # 窗口合计 + 逐日明细 两路并发: 统一 eval_ts 确保多指标在同一时刻评估;
    # 逐日明细 (按 厂商×模型 拆分) 既供服务端按日生效价分段计量 Credit, 也随响应下发:
    # daily 供旧面板按日生效系数自算, routes 供面板按「厂商/模型」路由取网关系数
    with ThreadPoolExecutor(max_workers=2) as pool:
        f_rows = pool.submit(vmp_breakdown, consumer, window, "model", auth, eval_ts)
        f_daily = pool.submit(vmp_model_daily, consumer, window, auth, eval_ts)
        rows, (model_daily, pair_daily, pair_counts) = f_rows.result(), f_daily.result()
    pair_by_model = {}  # model -> [(provider, 逐日明细)] (避免每行扫全量 pair)
    for (model, provider), p_daily in pair_daily.items():
        pair_by_model.setdefault(model, []).append((provider, p_daily))
    for r in rows:
        daily = model_daily.get(r["model"], [])
        r["daily"] = daily
        # 厂商拆分: 同一模型的用量按 VMP provider label 分摊到各厂商, Tokens 合计与行级一致
        routes = []
        for provider, p_daily in pair_by_model.get(r["model"], []):
            routes.append({
                "provider": provider,
                "req_tokens": sum(d["req_tokens"] for d in p_daily),
                "rsp_tokens": sum(d["rsp_tokens"] for d in p_daily),
                "cached_tokens": sum(d["cached_tokens"] for d in p_daily),
                "total_tokens": sum(d["total_tokens"] for d in p_daily),
                "request_count": round(pair_counts.get((r["model"], provider), 0.0)),
                "daily": p_daily,
            })
        routes.sort(key=lambda x: (-x["total_tokens"], x["provider"]))
        r["routes"] = routes
        # 前端模型目录匹配需要实际厂商，避免同名模型误用其他厂商前缀:
        # provider 只在整行流量可归到唯一有 label 厂商 (且没有缺 label 流量) 时下发;
        # 多厂商混合 / 含缺 label 流量 / 无厂商拆分时为 None, 面板不猜厂商 (歧义时显示原始 id)
        vendors = {x["provider"] for x in routes if x["provider"] and x["total_tokens"] > 0}
        unlabelled = any((not x["provider"]) and x["total_tokens"] > 0 for x in routes)
        r["provider"] = next(iter(vendors)) if len(vendors) == 1 and not unlabelled else None
        bd = credit_for_routes(CATALOG, DISCOUNTS, r["model"], routes)
        r["credit"] = bd["total"] if bd else None
        # 厂商级 Credit 合计随 routes 一起下发 (面板模型明细展开子行用);
        # by_provider 与行级共用 unpriced 过滤, 各厂商之和恒等于 r["credit"]。
        # 只下发合计, 不下发输入/缓存/输出三类分项。
        prov_credit = (bd or {}).get("by_provider") or {}
        for x in routes:
            pc = prov_credit.get(x["provider"])
            x["credit"] = pc["total"] if pc else None
        # 逐日 Credit 随 daily 行一起下发 (面板趋势图叠加每日 Credit 折线用);
        # bd 为 None (目录外/无折扣) 时不加字段, 保持旧后端响应形状供面板走系数回退
        if bd:
            by_date = {d["date"]: d["credit"] for d in bd["daily"]}
            for row in daily:
                row["credit"] = by_date.get(row["date"])
    return _maybe_mock_flag({
        "object": "list",
        "window": window,
        "as_of": eval_ts,
        "data": rows,
    })


def endpoint_by_provider(consumer, params, auth):
    window = get_window(params)
    eval_ts = _round_eval_ts(consumer, params)
    window_span(window, eval_ts)  # 校验
    return _maybe_mock_flag({
        "object": "list",
        "window": window,
        "as_of": eval_ts,
        "data": vmp_breakdown(consumer, window, "provider", auth, eval_ts),
    })


def endpoint_performance(consumer, params, auth):
    hours = parse_int(params, "hours", 24, 1, MAX_PERFORMANCE_HOURS)
    group_by = params.get("group_by", ["model"])[0]
    if group_by not in ("model", "provider"):
        raise ApiError(400, "group_by 必须是: model, provider", "invalid_group_by")
    return _maybe_mock_flag({
        "object": "list",
        "hours": hours,
        "data": vmp_ttft(consumer, hours, group_by, auth),
    })


def resolve_hours(params, ts=None):
    """hourly / hourly-credit 共用的桶数解析:
    显式 hours=N 为近 N 小时滚动; 否则今日 00:00 (UTC+8) -> 当前小时 (分时图默认口径)"""
    if params.get("hours", [None])[0]:
        return parse_int(params, "hours", 24, 1, 72)
    now = now_ts() if ts is None else int(ts)
    hour0 = now - (now % 3600)
    return int((hour0 - today_start_ts(now)) // 3600) + 1


def endpoint_hourly(consumer, params, auth):
    # 默认: 今日 00:00 (UTC+8) -> 当前小时 (分时图口径, 横轴从左到右时间递增);
    # 显式 hours=N 时为近 N 小时滚动窗口 (调试用)
    eval_ts = _round_eval_ts(consumer, params)
    hours = resolve_hours(params, eval_ts)
    return _maybe_mock_flag({
        "object": "list",
        "hours": hours,
        "timezone": TZ_NAME,
        "data": vmp_hourly(consumer, hours, auth, eval_ts),
    })


def endpoint_hourly_credit(consumer, params, auth):
    # ts 与 endpoint_hourly 的桶序列对齐 (同一 resolve_hours 口径)
    eval_ts = _round_eval_ts(consumer, params)
    hours = resolve_hours(params, eval_ts)
    return _maybe_mock_flag({
        "object": "list",
        "hours": hours,
        "timezone": TZ_NAME,
        "as_of": eval_ts,
        "data": vmp_hourly_credit(consumer, hours, auth, eval_ts),
    })


ROUTES = {
    "/v1/usage/summary": endpoint_summary,
    "/v1/usage/daily": endpoint_daily,
    "/v1/usage/daily-credit": endpoint_daily_credit,
    "/v1/usage/hourly": endpoint_hourly,
    "/v1/usage/hourly-credit": endpoint_hourly_credit,
    "/v1/usage/by-model": endpoint_by_model,
    "/v1/usage/by-provider": endpoint_by_provider,
    "/v1/usage/performance": endpoint_performance,
}


def endpoint_mock_models(consumer, params, auth):
    """mock 模式的 /v1/models (仅本地开发, 模拟 functions/models 的响应形状)。
    qwen3.7-max 系数在 2 天前发生变更 (2.64 -> 3.60), 用于验证面板按日分段计量;
    生产环境 /v1/models 由独立的 models 函数承担, 不经过本服务"""
    change_day = fmt_date(today_start_ts() - 2 * 86400)
    today = fmt_date(now_ts())
    histories = {
        "deepseek-v4-pro": [{"from": "2026-08-01", "credit": 0.99}],
        "doubao-seed-2.1-pro": [{"from": "2026-08-01", "credit": 1.85}],
        "glm-5.2": [{"from": "2026-08-01", "credit": 1.46}],
        "qwen3.7-max": [{"from": "2026-08-01", "credit": 2.64},
                        {"from": change_day, "credit": 3.60}],
        "MiniMax-M3": [{"from": "2026-08-01", "credit": 1.47}],
    }
    data = []
    for r in MOCK_MODELS:
        hist = histories.get(r[0], [])
        cur = None
        for e in hist:
            if e["from"] <= today:
                cur = e["credit"]
        data.append({
            "id": r[0], "name": r[0], "object": "model", "created": 1700000000,
            "owned_by": "mock", "credit": cur, "credit_history": hist,
        })
    return {"object": "list", "data": data, "consumer": consumer, "mock": True}


if MOCK_MODE:
    ROUTES["/v1/models"] = endpoint_mock_models

# 折扣表启动加载: 仅服务端持有, 折扣不出函数; mock 模式缺文件时内置假数据兜底
DISCOUNTS = load_discounts()
CATALOG = CATALOG_PRICES
if MOCK_MODE and not DISCOUNTS:
    CATALOG = MOCK_CATALOG
    DISCOUNTS = MOCK_DISCOUNT


class Handler(BaseHTTPRequestHandler):
    server_version = "vefaas-ops/1.1"

    def _send_json(self, status, payload, extra_headers=None):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", CORS_ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _send_error(self, status, message, code, err_type="invalid_request_error"):
        self._send_json(
            status,
            {"error": {"message": message, "type": err_type, "code": code}},
        )

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", CORS_ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        # 预检缓存 10 分钟: 面板一次加载会并发请求 9-10 个接口, 每个带 Authorization
        # 都要先 OPTIONS; 缓存后冷启动期需要拨号的预检次数大幅下降
        self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path.rstrip("/"))
        endpoint = ROUTES.get(parsed.path)
        if not endpoint:
            self._send_error(404, "not found", "not_found")
            return

        consumer = resolve_consumer(self)
        if not consumer:
            self._send_error(
                401,
                "缺少或非法的消费者身份 (missing or malformed consumer identity)",
                "missing_consumer",
                "authentication_error",
            )
            return

        params = urllib.parse.parse_qs(parsed.query)
        fresh_req = params.get("fresh", [""])[0].lower() in ("1", "true")
        cache_key = _canonical_cache_key(parsed.path, params, consumer)
        auth = sts_credentials_from_headers(self)
        bypass = bool(CACHE and fresh_req and CACHE.allow_fresh(cache_key, FRESH_COOLDOWN_SEC))
        if bypass:
            # 手动刷新要真的回源: 原始查询短缓存同样要穿透, 否则 fresh 仍会拿到 15s 内的旧数据;
            # 但同一轮并发的多个 fresh 请求只清一次, 否则跨端点去重全失效
            _purge_raw_once(consumer)
        if CACHE and not bypass:
            hit = CACHE.get_fresh(cache_key, ttl=_effective_cache_ttl(parsed.path, params))
            if hit:
                self._send_json(200, hit, {"X-Cache": "HIT"})
                return
            if SWR_ENABLED:
                # 跨窗口主动失效的键代表一致性要求必须重拉, 不参与 stale-while-revalidate;
                # 只有自然超过 TTL 的缓存才后台刷新并立即返回。
                stale = CACHE.get_stale(cache_key, include_expired=False)
                if stale is not None:
                    _start_background_refresh(
                        CACHE, cache_key, parsed.path, endpoint, consumer, params, auth
                    )
                    payload = {**stale, "warning": "data_stale"}
                    self._send_json(200, payload, {"X-Cache": "STALE"})
                    return

        if not ADMISSION.acquire():
            stale = CACHE.get_stale(cache_key) if CACHE else None
            if stale is not None:
                payload = {**stale, "warning": "data_stale"}
                self._send_json(200, payload, {"X-Cache": "STALE"})
                return
            self._send_json(
                503,
                {"error": {
                    "message": "服务繁忙，请稍后重试",
                    "type": "overloaded_error",
                    "code": "server_busy",
                }},
                {"Retry-After": "1"},
            )
            return

        try:
            try:
                payload = endpoint(consumer, params, auth)
            except ApiError as e:
                if e.status >= 500 and CACHE:
                    stale = CACHE.get_stale(cache_key)
                    if stale:
                        payload = {**stale, "warning": "data_stale"}
                        self._send_json(200, payload, {"X-Cache": "STALE"})
                        return
                self._send_error(e.status, e.message, e.code, e.err_type)
                return
            except Exception as e:  # 防御性兜底, 内部细节只进函数日志
                self._send_error(500, "internal error", "internal", "internal_error")
                print(f"[error] consumer={mask_consumer(consumer)} {type(e).__name__}: {e}", flush=True)
                return

            if CACHE:
                CACHE.set(cache_key, payload)
                _expire_wider_caches(CACHE, parsed.path, params, consumer)
            self._send_json(200, payload, {"X-Cache": "BYPASS"} if bypass else None)
        finally:
            ADMISSION.release()

    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("VEFAAS_PORT", "8000"))
    mode = "mock" if MOCK_MODE else ("vmp: " + (VMP_QUERY_URL or "<VMP_QUERY_URL 未配置>"))
    if not MOCK_MODE and not VMP_QUERY_URL:
        print("[warn] VMP_QUERY_URL 未配置且非 mock 模式, 所有查询将返回 502", flush=True)
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    server.daemon_threads = True
    print(f"usage api listening on :{port} ({mode})", flush=True)
    server.serve_forever()
