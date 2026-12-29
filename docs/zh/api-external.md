# 🔌 调价器对外 API（面向 LLM 定价 Agent）

> 面向外部服务的 machine-to-machine API：读取调价器状态，管理价格、策略和店铺设置。
> Namespace：**`/api/ext/v1`**。与 Web UI 相互独立（cookie 会话在这里无效）。

最后更新：2026-07-16。

---

## 1. 认证

每个请求都要携带统一的**主密钥（master key）**：

```
Authorization: Bearer <EXTERNAL_API_KEY>
```

（也可以改用请求头 `X-API-Key: <密钥>`。）

密钥在服务端通过环境变量 `EXTERNAL_API_KEY` 配置（生成方式：`openssl rand -hex 32`）。

**认证相关状态码：**
| 状态码 | 含义 |
|---|---|
| `401 unauthorized` | 密钥缺失或不正确 |
| `403 ip_forbidden` | IP 不在白名单中（`EXTERNAL_API_ALLOWED_IPS`） |
| `429 rate_limited` | 超出限流（默认每个 IP 120 req/min） |
| `503 not_configured` | 服务端未配置 `EXTERNAL_API_KEY` |
| `503 disabled` | 对外 API 已被 kill-switch 关闭 |

错误格式：`{ "error": "文本描述", "code": "机器可读的代码" }`。

### ⚠️ 安全须知（必读）
- **密钥 = 对价格的完全控制权。** 请当作机密保管：不要打印到日志，不要提交到仓库。
- **只走 HTTPS。** 若把端口暴露到公网，务必套一层 TLS（反向代理 / Let's Encrypt）—— 否则 Bearer 密钥会以明文被截获。
- **IP 白名单**（`EXTERNAL_API_ALLOWED_IPS`）—— 对外开放时必须填写。
- **按所有者决定，不设置 sanity-cap：** 服务端**不**校验价格是否合理（没有 floor 护栏）。价格正确性完全由 Agent 侧负责。所有写操作都会记入审计表（`external_api_log`）。
- **平台 token 不通过 API 暴露**（GET 不返回，PATCH 不接受）。token 管理以及店铺的创建/删除只能在 Web UI 中完成。
- **紧急开关：** 整个对外 API 可以被立即关闭（见 `app_settings` 中的 `external_api_enabled`，或未来 UI 中的按钮），无需更换密钥。

---

## 2. 数据模型

- **同一件商品在各店铺之间通过 `offer_id` 关联**（卖家货号 —— WB 与 Ozon 共用同一个）。
- **`cost_price`** —— 成本价，按 `offer_id` 全局唯一。
- **`ref_price`** —— 基准价（目标价），按店铺各自维护。**调价器负责守住 `ref_price`。**
- 店铺所属平台在 `platform` 字段中：`ozon` | `wildberries` | `yandex`。

**关于「守价」的重要说明：** 当你通过 `POST /stores/:id/prices` 设置价格时，该价格会被写入 `ref_price` —— 调价器随后会**守住**（保护）它，而不是把它回滚掉。如果商品上启用了实验型策略（`strategy_type != ref_price`），引擎仍可能改动价格：想把价格彻底锁死，请先通过 `PATCH /products/:offerId/strategy` 把商品切回 `ref_price`。

---

## 3. 接口

Base URL：`https://<host>/api/ext/v1`

### 读取

#### `GET /health`
状态概览。
```json
{ "ok": true, "external_api_enabled": true, "stores_count": 4,
  "stores": [{ "id": "...", "name": "OZON-A", "platform": "ozon",
               "repricer_enabled": true, "kill_switch": false, "last_updated_at": "..." }],
  "global_kill_switch": false }
```

#### `GET /stores`
默认只返回做决策所需的字段：`id, name, platform, repricer_enabled, strategy_kill_switch, tax_rate, min_margin_percent, last_updated_at`，外加表示密钥是否存在的标志位。`?full=1` —— 扩展视图（同样不含任何密钥）。
店铺列表，**不含密钥**。敏感字段被替换为 `has_ozon_creds`/`has_wb_creds`/`has_ym_creds` 标志位。

#### `GET /stores/:id`
店铺详情（调价器设置、阈值、kill-switch）。

#### `GET /stores/:id/products`
店铺商品。Query：`page`、`pageSize`（≤500）、`sort`（`key:asc|desc`）、`search`、`filter`（`all|on_sale|below_ref|no_cost|promo|errors|has_fbo|...`）、**`fields`**、**`format`**。

响应中包含 `management_mode`、`managed_by`、`strategy_type`、`in_experiment` —— 托管归属一眼可见，不必再为了拿 `sku_states` 而单独请求一次 `/context`。

```json
{ "data": [{ "offer_id": "SKU-0001", "name": "...", "price": "1035",
             "ref_price": 1035, "cost_price": 414, "min_price": "500",
             "stocks_fbo": 0, "strategy_type": "ref_price", "sales_30d": 12,
             "management_mode": "ref_price" }],
  "meta": { "total": 1025, "page": 1, "pageSize": 50 } }
```

##### 节省上下文

一张完整商品卡片有 31 个字段，约合**每件商品 258 个 token**。1 000 个 SKU 的目录按这种形式就是约 258 000 token，根本塞不进模型的上下文窗口。两个参数解决这个问题：

`fields=a,b,c` —— 只返回列出的字段；值为 `null` 的字段完全不返回。
`fields=default` —— 定价决策所需的字段集：`offer_id, price, marketing_price, min_price, ref_price, cost_price, floor_min_price, sales_30d, stocks_fbo, in_promo, promo_price, management_mode`。

`format=compact` —— 把列名从每一行中提出来：

```json
{ "data": { "cols": ["offer_id", "price", "ref_price", "cost_price", "floor_min_price"],
            "rows": [["SKU-0001", "1035", 1035, 414, 619],
                     ["SKU-0002", "740", 740, 240, 500]] },
  "meta": { "total": 1025, "page": 1, "pageSize": 500, "format": "compact" } }
```

真实数据实测（响应中含 500 件商品）：

| 请求 | 大小 | |
|---|---:|---:|
| 不带参数 | 10 196 字节 | —— |
| `fields=default` | 2 767 字节 | −73% |
| `fields=default&format=compact` | **1 175 字节** | **−88%** |

默认格式保持不变 —— 已有的 Agent 无需改动即可继续工作。

#### `GET /stores/:id/pricing-view`
为单个店铺定价之前所需的一切，一次请求拿全：上下文版本、限额、生效中的决策以及商品。取代 `GET /context` + `GET /stores/:id/products` 这一对请求。只读。

Query 与 `/products` 相同：`filter`、`sort`、`search`、`page`、`pageSize`（默认 100，≤500）、`fields`、`format=compact`。不传 `fields` 时，返回 `/products` 的 `fields=default` 字段集，外加 `managed_by` 和 `strategy_type`。允许的字段是固定列表；还可以请求 `name, old_price, ref_min_price, stocks_fbs, stocks_updated_at, in_experiment, visibility, is_quarantine, price_apply_status, price_apply_error, wb_price_base, wb_discount`。

```json
{ "data": { "context_version": 42,
            "policies": { "price_change_max_pct": 15, "mass_change_limit": 200,
                          "coinvest_share_ozon": 0.49, "require_floor": true },
            "global_kill_switch": false,
            "store": { "name": "OZON-A", "platform": "ozon", "repricer_enabled": 1,
                       "strategy_kill_switch": 0, "tax_rate": 6, "min_margin_percent": 20 },
            "decisions": [{ "id": 7, "kind": "policy", "author": "user", "title": "...",
                            "scope": "all", "created_at": "..." }],
            "products": { "cols": ["offer_id", "price", "..."], "rows": [["SKU-0001", "1035", "..."]] } },
  "meta": { "total": 37, "page": 1, "pageSize": 100, "has_more": false, "format": "compact" } }
```

- `context_version` 照常传给 `POST /stores/:id/prices`。
- `decisions` 包含本店铺的有效决策（`scope: "store"`）和全局决策（`scope: "all"`），最多取最新的 100 条；超出时 `meta` 中会有 `decisions_truncated: true`，此时请读 `GET /decisions`。
- 后续的商品页请从 `/products` 获取：没有必要重复上下文。
- 这里不包含：SKU 在其他店铺的模式、冻结原因、Agent 确认记录。这些在 `GET /context` 中。

#### `GET /stores/:id/sales?window=30`
按天的销售数据。不传 `offer_id` —— 返回窗口内的畅销榜；传 `offer_id` —— 返回该 SKU 的日序列。`window` ≤ 90。

#### `GET /stores/:id/repricer-logs`
调价器运行批次日志。Query：`action`、`period`、`page`、`limit`（≤500）。

行中已移除 `store_id` 和 `run_id`：前者在 URL 中已经有了，后者是 UUID，每行要多花约 27 个 token。运行批次列表改放在响应的 `meta.runs` 中。

#### `GET /stores/:id/pending`
价格推送状态（推送后校验）。Query：`status`（`PENDING|VERIFIED_OK|VERIFIED_FAIL|EXPIRED`）、`limit`（默认 100，≤500）、`since`（ISO 日期）、**`summary=1`**。

这张表是历史累积的，所以查询有上限。批量推送之后请取汇总，而不是拉全部行：

```json
{ "data": { "by_status": { "VERIFIED_OK": 78, "PENDING": 2, "VERIFIED_FAIL": 20 },
            "failures": [{ "offer_id": "SKU-0007", "sent_price": 1200,
                           "actual_price": 1350, "fail_reason": "..." }] } }
```

推送 1 000 个 SKU 后的校验：完整列表约 120 000 token，改用汇总约 400 token。

#### `GET /products/:offerId/cross-store`
该商品在所有店铺中的价格。

### 价格管理

#### `POST /stores/:id/prices`
直接向平台推送价格，同时写入基准价（调价器会守住）。
```json
// 请求
{ "updates": [{ "offer_id": "SKU-0001", "price": 1200, "min_price": 600, "old_price": 2400 }],
  "dry_run": false }
```
`min_price`/`old_price` 为可选（`old_price` 会按 Ozon 规则自动计算）。当 `dry_run: true` 时不会推送价格，只返回计算结果的 `preview`。
```json
// 响应
{ "success": true, "sent": 1, "item_errors": [], "dry_run": false }
```

#### `PUT /products/:offerId/master-price`
一次性把基准价（主价格）设置到该商品所在的全部店铺。
```json
{ "master_price": 1200 }
```

#### `POST /stores/:id/repricer/run`
触发一次调价器运行批次。要求店铺 `repricer_enabled = true`（否则返回 `400 repricer_disabled`）。

### 策略 / kill-switch

#### `PATCH /products/:offerId/strategy`
指定策略。不传 `store_id` —— 应用到该商品所在的全部店铺。
```json
{ "store_id": "...",           // 可选；不传则应用到该商品的全部店铺
  "strategy_type": "max_profit", // ref_price | max_profit | max_revenue | max_units | liquidation
  "price_min": 1000, "price_max": 2000,
  "target_margin": 30,          // 用于 max_units，单位 %
  "window_days": 30,            // 14 | 30 | 60
  "liquidation_max_loss_pct": 10 // 用于 liquidation
}
```
`strategy_type: "ref_price"` —— 取消实验（改为守住基准价）。

#### `POST /stores/:id/kill-switch`
店铺级 kill-switch：`{ "enabled": true }` —— 停止该店铺的全部实验，回退到基准价。

#### `POST /kill-switch/global`
全局 kill-switch：`{ "enabled": true }`。

### 店铺设置

#### `PATCH /stores/:id/settings`
仅限调价器设置。允许的字段：`repricer_enabled`、`repricer_interval_min`、`update_interval_minutes`、`threshold_drop_percent`、`threshold_rise_percent`、`antiban_enabled`、`min_margin_percent`、`tax_rate`。其余字段（token、id）会被**忽略**。

---

## 4. Agent 的典型工作循环

1. `GET /health` —— 服务是否存活，有哪些店铺。
2. `GET /stores/:id/pricing-view?filter=on_sale&format=compact` —— 一次请求拿到上下文、限额和商品；需要销售序列时再调 `GET /stores/:id/sales?window=30`。
3. 在外部服务中计算价格。
4. `POST /stores/:id/prices` 带 `dry_run: true` —— 校验计算结果。
5. `POST /stores/:id/prices`（`dry_run: false`）—— 正式推送。价格会成为基准价，由调价器守住。
6. `GET /stores/:id/pending` —— 确认平台已生效（约 3 分钟后）。
7. 出现问题时 —— `POST /kill-switch/global { "enabled": true }`。

---

## 5. 服务端配置

```bash
# 1. 生成密钥并写入服务器上的 .env
echo "EXTERNAL_API_KEY=$(openssl rand -hex 32)" >> .env
# 2. （对外访问）填写 IP 白名单
echo "EXTERNAL_API_ALLOWED_IPS=<agent 的 ip>" >> .env
# 3. 重启容器（或执行 ./deploy.sh）
```

如果该端口可从公网访问，务必用 TLS 代理把它挡住，并填好 `EXTERNAL_API_ALLOWED_IPS`。密钥意味着对价格的完全控制权；走裸 HTTP 时它会以明文传输。
