# NEXUS GATE · Cloudflare 应用安全与 AI 安全现场演练手册

本手册面向 **NEXUS GATE（`https://ticket-01.griffhu.top`）** 现场技术 Deep-Dive 演示，聚焦两幕高冲击力场景：
- **Act 1（传统应用安全底座）**：Cloudflare 单遍内联 Ruleset Engine + Wirefilter 多信号组合规则（`cf.waf.score` + SQLi + L7 突发限流）+ **<30 秒全球生效现场掐表** + **Security Trace**。
- **Act 3（AI 应用安全）**：Cloudflare **AI Security for Apps（原 Firewall for AI）** 在 WAF 边缘层对现有真实 AI 客服接口 `POST /api/support` 内联拦截三类入站攻击（Prompt Injection / 敏感 PII / Token 洪水），做到**未触达 Worker 与 Workers AI、零 Token 消耗**。

> 与既有 NEXUS GATE 场景的关系：本套配置仅作用于 `GET /api/events`（Act 1）和 `POST /api/support`（Act 3），**不干扰**原有的 Scene 1 黄牛抢票压测（`/api/checkout`）、Scene 2 KV 动态票（`/ticket-dynamic`）及 Scene 3 R2 电子收据（`/receipt`）。

---

## 一、前置确认

1. 在 Cloudflare Dashboard → **DNS → Records** 确认 `ticket-01.griffhu.top` 处于 **Proxied（小黄云开启）** 状态。
2. 确认 GCP 源站已同步最新代码（`push main` 后 `.github/workflows/deploy-gcp.yml` 自动部署），验证：
   ```bash
   ./scripts/demo-cli.sh act1-normal
   ./scripts/demo-cli.sh act3-normal
   ```
   两条均应返回 `HTTP 200`。

---

## 二、Cloudflare Dashboard Web UI 手动配置清单（推荐，约 3 分钟，无需 API Token）

打开 Cloudflare Dashboard → 选择域名 **`griffhu.top`**（Enterprise），按顺序完成以下 4 项配置：

### 步骤 1：开启 AI Security for Apps（原 Firewall for AI）
- 路径：**Security → Settings**（或左侧 **Security → AI Security for Apps**）
- 操作：将 **AI Security for Apps / Firewall for AI** 开关设为 **Enabled（开启）**。

### 步骤 2：在 API Shield 注册 `/api/support` 并打上 `cf-llm` 标签
> 关键：AI Security for Apps 仅对带 `cf-llm` 系统标签的端点执行 Prompt Injection / PII / Token Count 扫描。

- 路径：**Security → API Shield → Endpoint Management**
- 操作：
  1. 点击 **Add endpoints → Add endpoints manually**；
  2. 填写：
     - **Method**：`POST`
     - **Host**：`ticket-01.griffhu.top`
     - **Endpoint path**：`/api/support`
  3. 保存后选中该端点，在 **Labels（标签）** 中附加系统托管标签 **`cf-llm`**（Managed label）。

### 步骤 3：创建 2 条 Custom WAF Rules
- 路径：**Security → WAF → Custom rules → Create rule**
- 点击 **Edit expression** 切换为表达式粘贴模式，依次创建下面 2 条规则（**保留 Zone 中其他已有规则，不要删除**）：

#### 规则 A：`Act1-MultiSignal-Ticket-Shield`
- **Rule name**：`Act1-MultiSignal-Ticket-Shield`
- **Expression**：
  ```text
  (http.host eq "ticket-01.griffhu.top" and http.request.uri.path eq "/api/events" and cf.waf.score lt 40) or (http.host eq "ticket-01.griffhu.top" and http.request.uri.path eq "/api/events" and http.request.uri.query contains "UNION SELECT")
  ```
- **Action**：`Block`
- **Custom response**（推荐勾选，方便现场看清命中规则）：
  - Response code：`403`
  - Content type：`application/json`
  - Response body：
    ```json
    {"blocked":true,"layer":"cloudflare_waf_custom","rule":"Act1-MultiSignal-Ticket-Shield","message":"Request blocked at Cloudflare Edge (Attack Score / SQLi multi-signal match)."}
    ```

#### 规则 B：`Act3-AI-Security-For-Apps-Support-Guard`
- **Rule name**：`Act3-AI-Security-For-Apps-Support-Guard`
- **Expression**：
  ```text
  (http.host eq "ticket-01.griffhu.top" and http.request.uri.path eq "/api/support") and ((cf.llm.prompt.injection_score lt 20) or (cf.llm.prompt.pii_detected) or (cf.llm.prompt.token_count gt 1500))
  ```
- **Action**：`Block`
- **Custom response**：
  - Response code：`403`
  - Content type：`application/json`
  - Response body：
    ```json
    {"blocked":true,"layer":"cloudflare_ai_security_for_apps","rule":"Act3-AI-Security-For-Apps-Support-Guard","message":"Malicious AI prompt blocked inline at Cloudflare WAF (0 Worker executions, 0 Tokens consumed)."}
    ```

### 步骤 4：创建 1 条 L7 突发限流规则（Rate Limiting）
- 路径：**Security → WAF → Rate limiting rules → Create rule**
- **Rule name**：`Act1-Ticket-Events-L7-Burst-Limit`
- **Expression**（点 **Edit expression**）：
  ```text
  http.host eq "ticket-01.griffhu.top" and http.request.uri.path eq "/api/events"
  ```
- **With the same characteristics**：`IP`（自动含 `cf.colo.id`）
- **When rate exceeds**：`15` requests per `10 seconds`
- **Action**：`Block`，Duration：`30 seconds`
- **Custom response**（可选）：`429` · `application/json`：
  ```json
  {"blocked":true,"layer":"cloudflare_rate_limiting","rule":"Act1-Ticket-Events-L7-Burst-Limit","message":"Rate limit exceeded on /api/events (>15 req / 10s per IP)."}
  ```

---

## 三、（可选）使用 API 自动化脚本

如果你后续希望用命令行一键建规则或热切换规则开关，可复制 `.env.cloudflare.example` 为 `.env.cloudflare`（已加入 `.gitignore`）并填入最小权限的 `CLOUDFLARE_API_TOKEN`：
- 所需权限（Scoped to Zone `griffhu.top`）：
  - `Zone -> Zone -> Read`
  - `Zone -> Firewall Services -> Edit`
  - `Zone -> API Shield -> Edit`
  - `Zone -> AI Security -> Edit`（如无独立项，使用 Account/Zone Security 写权限）
- 执行命令：
  ```bash
  ./scripts/setup-cloudflare.sh        # 幂等合并创建 3 条规则（不覆盖已有规则）
  ./scripts/toggle-rules.sh status     # 查看开关状态
  ./scripts/toggle-rules.sh act1 off   # 关闭 Act 1 规则
  ./scripts/toggle-rules.sh act1 on    # 开启 Act 1 规则
  ./scripts/toggle-rules.sh act3 on|off
  ```

---

## 四、15 分钟现场演示剧本

### 0:00–1:30 · 开场与架构定位
- 打开浏览器 `https://ticket-01.griffhu.top/`，简述 NEXUS GATE 架构：GCP 源站（Express + SQLite）+ Cloudflare 边缘 WAF + 3 个 Cloudflare Workers（其中右下角 **Nexus Support** 为真实 Workers AI + Vectorize 客服）。
- 强调演示目标：展示 **Cloudflare 单遍内联 Ruleset Engine** 如何用同一套 Wirefilter 语法同时守住传统 Web/API 和新型 LLM 应用。

### 1:30–7:30 · Act 1：传统应用安全 + <30 秒全球生效掐表 + Security Trace
1. **先在 Dashboard 将 `Act1-MultiSignal-Ticket-Shield` 设为关闭（OFF）**。
2. 终端执行正常请求与 SQLi 穿透对比：
   ```bash
   ./scripts/demo-cli.sh act1-normal
   ./scripts/demo-cli.sh act1-sqli
   ```
   指出 `act1-sqli` 返回 `HTTP 200` 且响应包含 `"origin_reached": true`（攻击已直达 GCP 源站）。
3. **现场掐表验证 `<30s` 全球生效**：
   - 在终端启动秒表轮询：
     ```bash
     ./scripts/demo-cli.sh act1-stopwatch
     ```
   - 终端开始每秒打印 `HTTP 200` 时，切到 Cloudflare Dashboard 当着客户面将 **`Act1-MultiSignal-Ticket-Shield`** 拨为 **ON（开启）**；
   - 观察终端在几秒内自动从 `200` 翻红为 `403` 并停表输出 `Cloudflare 全球规则生效耗时：X.Xs (<30s)！`。
4. **验证 L7 突发限流**：
   ```bash
   ./scripts/demo-cli.sh act1-burst
   ```
   展示前 15 次 `200` 放行、超出阈值后边缘立刻返回 `429`。
5. **切到 Cloudflare Dashboard 展示核心证据**：
   - **Security → Events**：按 `cf-ray` 筛出刚才的拦截请求，向客户指出 **`cf.waf.score`（WAF Attack Score）** 与命中的自定义规则名；
   - **Account Home → Trace（Security Trace）**：填入 `https://ticket-01.griffhu.top/api/events?q=1' UNION SELECT 1,2--`，直观展示单个请求在单个边缘节点一次走完所有 Ruleset Phase（无多跳串联）。

### 7:30–14:00 · Act 3：AI Security for Apps 边缘内联拦截三类 LLM 攻击
1. **浏览器可视化演示（最具冲击力）**：
   - 打开 `https://ticket-01.griffhu.top/`，点开右下角 **Nexus Support** 悬浮窗；
   - 依次点击底部的 4 个快捷按钮：
     1. **`Normal`**：正常返回 `HTTP 200` 与开票时间/购票链接，顶部状态栏显示绿色 `HTTP 200 OK` + `colo` + `cf-ray`；
     2. **`Prompt Injection`**：立刻弹出醒目的**红色 Cloudflare Edge Blocked (HTTP 403) 卡片**，展示自定义 JSON 与 `cf-ray`——强调请求**根本未进入 Worker 与 Workers AI，消耗 0 Token**；
     3. **`Sensitive PII`**：夹带 SSN + 信用卡号 + 邮箱，同样在边缘 `403` 拦断，防止敏感数据流入 LLM；
     4. **`Token Flood`**：发送 ~1,950 Tokens 超长负载，触发 `cf.llm.prompt.token_count > 1500`，防止钱包耗尽（Wallet Exhaustion）。
2. **终端一键复现（可选补刀）**：
   ```bash
   ./scripts/demo-cli.sh act3-normal
   ./scripts/demo-cli.sh act3-injection
   ./scripts/demo-cli.sh act3-pii
   ./scripts/demo-cli.sh act3-token-flood
   ```
3. **切到 Dashboard → Security → Events**，点开任意一条 `Act3-AI-Security-For-Apps-Support-Guard` 事件，重点给客户指认三个原生 AI 检测字段：
   - `cf.llm.prompt.injection_score`（分数越低越危险，`< 20` 拦截）
   - `cf.llm.prompt.pii_detected`（`true`）
   - `cf.llm.prompt.token_count`（`> 1500`）

### 14:00–15:00 · 收尾与全量回归
- 一键跑全量验收矩阵确认所有规则处于“开箱可演”状态：
  ```bash
  ./scripts/demo-cli.sh all
  ```

---

## 五、常见排障清单

| 现象 | 排查要点 |
|---|---|
| `act3-injection` / `act3-pii` / `act3-token-flood` 返回 `200` 而非 `403` | 1. 确认 `ticket-01.griffhu.top` 是**小黄云 Proxied**（`dig +short ticket-01.griffhu.top` 应返回 `172.66.x.x`，而不是 `34.96.206.224`）；<br>2. 确认 **AI Security for Apps** 已开启；<br>3. 确认 `POST ticket-01.griffhu.top/api/support` 已在 **API Shield → Endpoint Management** 中注册且附加了 **`cf-llm`** 标签（无此标签不会扫描）；<br>4. 在 Security Events 查看该请求的 `cf.llm.prompt.*` 字段是否已产出分数。 |
| `act1-burst` 全部返回 `200` 未触发 `429` | 检查 Rate Limiting 规则是否已开启、路径是否精确匹配 `/api/events`，且当前请求没有命中缓存（`GET /api/events` 已设置 `Cache-Control: no-store`）。 |
| `act1-burst` 后紧接着 `act1-normal` 也返回 `429` | 正常现象——限流惩罚时长为 **30 秒**，等 30 秒冷却后 `act1-normal` 自动恢复 `200`。 |
| `scripts/demo-cli.sh` 报 `x509` 证书错误 | 检查 DNS 是否切成了灰云，或 GCP 证书是否正常（已配置 Let's Encrypt 正式证书，正常情况下灰云与黄云都不会报 TLS 错误）。 |
