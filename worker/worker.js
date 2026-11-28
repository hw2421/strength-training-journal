// CAVEMAN 力训馆 · 训练分析代理（Cloudflare Worker）
// 作用：把页面发来的训练数据转发给模型，密钥只存在 Cloudflare，不进入前端代码。
// 环境变量（用 wrangler secret put 设置）：
//   AI_BASE_URL  上游 OpenAI 兼容地址，例如 https://api.deepseek.com/v1
//   AI_API_KEY   上游密钥
//   MODEL_FAST   快速档模型名，例如 deepseek-chat
//   MODEL_DEEP   深度档模型名，例如 deepseek-reasoner
//   APP_TOKEN    页面访问口令（自己定，前端填同一个）
// 可选：AI_MODEL（只配一个模型时用）、MAX_TOKENS、SYSTEM_PROMPT

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,content-type',
  'Access-Control-Allow-Methods': 'POST,OPTIONS',
  'Access-Control-Max-Age': '86400'
};

const DEFAULT_SYSTEM = [
  '你是一名严谨的力量训练教练，熟悉 Juggernaut / RTS / 5-3-1 等体系，也懂疲劳管理与恢复。',
  '用户会提供自己的真实训练记录（含重量、次数、RPE、容量、当日总结）。',
  '分析要求：',
  '1) 先判断数据是否够用，不足就明确指出缺什么，不要编造。',
  '2) 结论必须落到具体数字（kg、组数、次数、RPE），不要只讲原则。',
  '3) 区分「数据支持的结论」和「经验推测」，后者要标注为推测。',
  '4) 给出一周内可执行的调整，并说明如果情况变差该如何回退。',
  '5) 用中文，Markdown 输出，不用寒暄，不复述用户数据。'
].join('\n');

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'content-type': 'application/json;charset=utf-8' }
  });

// 轻量限流：仅在同一 isolate 内生效，主要防线仍是 APP_TOKEN。
const HITS = new Map();
function tooMany(ip) {
  const now = Date.now();
  const rec = HITS.get(ip) || { n: 0, t: now };
  if (now - rec.t > 60000) {
    rec.n = 0;
    rec.t = now;
  }
  rec.n += 1;
  HITS.set(ip, rec);
  if (HITS.size > 4000) HITS.clear();
  return rec.n > 10;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

    if (req.method === 'GET') {
      return json({
        ok: true,
        service: 'lift-coach-proxy',
        models: { fast: env.MODEL_FAST || env.AI_MODEL || null, deep: env.MODEL_DEEP || env.AI_MODEL || null }
      });
    }
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    if (url.pathname !== '/' && url.pathname !== '/analyze') return json({ error: 'not_found' }, 404);

    const sent = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!env.APP_TOKEN || sent !== env.APP_TOKEN) {
      return json({ error: 'unauthorized', message: '访问口令不正确' }, 401);
    }

    const ip = req.headers.get('cf-connecting-ip') || 'unknown';
    if (tooMany(ip)) return json({ error: 'rate_limited', message: '请求太频繁，等一分钟再试' }, 429);

    let body;
    try {
      body = await req.json();
    } catch {
      return json({ error: 'bad_json', message: '请求体不是合法 JSON' }, 400);
    }

    const prompt = String(body.prompt || '').slice(0, 80000);
    if (prompt.length < 20) return json({ error: 'empty_prompt', message: '分析内容为空' }, 400);
    if (!env.AI_API_KEY) return json({ error: 'no_key', message: '服务端还没配置 AI_API_KEY' }, 500);

    const tier = body.model === 'fast' ? 'fast' : 'deep';
    const model = tier === 'fast' ? env.MODEL_FAST || env.AI_MODEL : env.MODEL_DEEP || env.AI_MODEL;
    if (!model) return json({ error: 'no_model', message: '服务端没配置模型名（MODEL_FAST / MODEL_DEEP）' }, 500);

    const stream = body.stream !== false;
    const payload = {
      model,
      messages: [
        { role: 'system', content: env.SYSTEM_PROMPT || DEFAULT_SYSTEM },
        { role: 'user', content: prompt }
      ],
      temperature: tier === 'fast' ? 0.4 : 0.3,
      max_tokens: Number(env.MAX_TOKENS || (tier === 'fast' ? 1200 : 3000)),
      stream
    };

    const endpoint = (env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '') + '/chat/completions';
    let upstream;
    try {
      upstream = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.AI_API_KEY },
        body: JSON.stringify(payload)
      });
    } catch (err) {
      return json({ error: 'upstream_unreachable', message: '连不上模型服务', detail: String(err).slice(0, 300) }, 502);
    }

    if (!upstream.ok) {
      const detail = (await upstream.text()).slice(0, 800);
      return json({ error: 'upstream_error', status: upstream.status, detail }, 502);
    }

    if (!stream) {
      const data = await upstream.json();
      const text = data?.choices?.[0]?.message?.content || '';
      return json({ text, model });
    }

    // 把上游 SSE 转成极简事件流：data: {"t":"增量"} / data: [DONE]
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    (async () => {
      const reader = upstream.body.getReader();
      let buf = '';
      const push = async (s) => {
        try {
          await writer.write(encoder.encode(s));
        } catch {}
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() || '';
          for (const line of lines) {
            const s = line.trim();
            if (!s.startsWith('data:')) continue;
            const data = s.slice(5).trim();
            if (data === '[DONE]') continue;
            try {
              const j = JSON.parse(data);
              const t = j?.choices?.[0]?.delta?.content;
              if (t) await push('data: ' + JSON.stringify({ t }) + '\n\n');
            } catch {}
          }
        }
      } catch (err) {
        await push('data: ' + JSON.stringify({ t: '\n\n[连接中断：' + String(err).slice(0, 120) + ']' }) + '\n\n');
      } finally {
        await push('data: [DONE]\n\n');
        try {
          await writer.close();
        } catch {}
      }
    })();

    return new Response(readable, {
      headers: {
        ...CORS,
        'content-type': 'text/event-stream;charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no'
      }
    });
  }
};
