# 训练分析直连服务（Cloudflare Worker）

页面点「直接分析」→ 发给这个 Worker → Worker 带密钥调模型 → 结果流式回到页面。
**密钥只存在 Cloudflare，不出现在 index.html 里**，所以链接公开也不怕。

---

## 一、部署（Dashboard 方式，不用装命令行）

1. 打开 https://dash.cloudflare.com ，注册/登录（免费）。
2. 左侧 **Workers & Pages** → **Create** → **Worker** → 起个名字（如 `lift-coach-proxy`）→ **Deploy**。
3. 点 **Edit code**，把本目录 `worker.js` 的全部内容粘贴进去，覆盖默认代码 → **Deploy**。
4. 回到该 Worker → **Settings** → **Variables and Secrets**，逐条添加：

| 名称 | 类型 | 值 |
|---|---|---|
| `APP_TOKEN` | Secret | 自己定一串口令，例如 `caveman-9f3k2` |
| `AI_API_KEY` | Secret | 你的模型 API Key |
| `AI_BASE_URL` | Plaintext | OpenAI 兼容地址，如 `https://api.deepseek.com/v1` |
| `MODEL_FAST` | Plaintext | 快速档模型名，如 `deepseek-chat` |
| `MODEL_DEEP` | Plaintext | 深度档模型名，如 `deepseek-reasoner` |

> 只配一个模型也行：两个都填同一个名字，或只填 `AI_MODEL`。
> 改完变量必须再点一次 **Deploy** 才生效。

5. 记下 Worker 地址，形如 `https://lift-coach-proxy.你的子域.workers.dev`。

## 二、页面里连上

1. 打开训练分析页 → 「生成 AI 分析请求」→ 弹窗第 4 块「直连分析」→ **配置**。
2. 填 Worker 地址 + `APP_TOKEN` → 保存（只存在本机浏览器）。
3. 选好范围/重点/档位 → **直接分析**，结果流式显示，可复制、可中断。

## 三、自检

浏览器直接打开 Worker 地址（GET），应返回：

```json
{"ok":true,"service":"lift-coach-proxy","models":{"fast":"...","deep":"..."}}
```

`models` 里是 `null`，说明 `MODEL_FAST` / `MODEL_DEEP` 没配好。

## 四、常见问题

| 现象 | 原因 |
|---|---|
| 401 访问口令不正确 | 页面里填的 `APP_TOKEN` 和 Cloudflare 里的不一致（注意首尾空格） |
| 502 upstream_error | 上游地址或 Key 不对；`detail` 里有原始报错 |
| 502 upstream_unreachable | `AI_BASE_URL` 写错，或该域名在 Cloudflare 侧访问不到 |
| 429 请求太频繁 | 每分钟超过 10 次，等一分钟 |
| 微信里一直转圈 | 微信内置浏览器不支持流式读取，页面会自动退化成一次性返回，稍等即可 |

## 五、费用

Cloudflare Workers 免费额度：每天 10 万次请求，个人用完全够。
模型费用由你的 API 账号承担，可把 `MAX_TOKENS` 调小来控制单次成本。
