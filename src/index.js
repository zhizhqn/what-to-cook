// Cloudflare Worker: обрабатывает POST /api/recipe. Всё остальное отдаёт сайт (папка public).
// Принимает список продуктов, просит ИИ придумать блюдо, возвращает чистый JSON.
// Ключей не нужно: ИИ подключается через binding AI из файла wrangler.jsonc.

// Если модель пропадёт из бесплатного каталога, замени имя здесь.
// Список моделей: https://developers.cloudflare.com/workers-ai/models/
const MODELS = ["@cf/meta/llama-3.1-8b-instruct-fast", "@cf/google/gemma-4-26b-a4b-it", "@cf/zai-org/glm-4.7-flash"];

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

// Оставляем только буквы, цифры, пробел и дефис: так в запрос к ИИ не попадёт чужая инструкция.
const clean = (s) =>
  String(s).replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40);

const SYSTEM = `Ты повар-помощник. По списку продуктов придумай ОДНО простое блюдо, которое готовится за час или быстрее.
Правила:
- Считай, что дома всегда есть соль, перец, растительное масло и вода.
- Основа блюда — продукты из списка. Можно добавить не больше 3 недостающих продуктов, их перечисли в "buy".
- Если в списке есть то, что не является едой, игнорируй это.
- Пиши по-русски, коротко и понятно. Шагов от 3 до 7, каждый из одного-двух предложений.
- Отвечай ТОЛЬКО одним JSON-объектом, без пояснений и без markdown, в формате:
{"title":"название блюда","minutes":число,"have":["продукты из списка, которые используешь"],"buy":["чего не хватает"],"steps":["шаг 1","шаг 2","шаг 3"]}`;

const SYSTEM_STRICT = `Ты повар-помощник. У человека дома есть ТОЛЬКО перечисленные продукты, докупить ничего нельзя. Придумай ОДНО простое блюдо, которое готовится за час или быстрее.
Правила:
- Используй ТОЛЬКО продукты из списка. Дома также всегда есть соль, перец, растительное масло и вода, больше ничего.
- Запрещено использовать любые другие продукты (рис, лук, чеснок, мука, яйца, сыр, томатная паста и всё прочее), если их нет в списке. Не обязательно использовать все продукты из списка, бери те, что хорошо сочетаются.
- Если из этих продуктов получается только очень простое блюдо (жареное, тушёное, запечённое, варёное), это нормально. Лучше простое блюдо, чем выдуманное с лишними продуктами.
- Поле "buy" всегда пустой массив.
- Если в списке есть то, что не является едой, игнорируй это.
- Пиши по-русски, коротко и понятно. Шагов от 3 до 7, каждый из одного-двух предложений.
- Отвечай ТОЛЬКО одним JSON-объектом, без пояснений и без markdown, в формате:
{"title":"название блюда","minutes":число,"have":["продукты из списка, которые используешь"],"buy":[],"steps":["шаг 1","шаг 2","шаг 3"]}`;

function textOf(r) {
  if (!r) return "";
  if (typeof r === "string") return r;
  if (typeof r.response === "string") return r.response;
  if (r.response && typeof r.response === "object") return JSON.stringify(r.response);
  const c = r.choices && r.choices[0];
  if (c) {
    if (c.message && typeof c.message.content === "string") return c.message.content;
    if (typeof c.text === "string") return c.text;
  }
  if (typeof r.result === "string") return r.result;
  return "";
}

function parse(t) {
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
}

function normalize(d, strict) {
  // модель иногда оборачивает рецепт: {"recipe":{...}}
  if (d && typeof d === "object" && !d.title && d.recipe && typeof d.recipe === "object") d = d.recipe;
  if (!d || typeof d !== "object") return null;
  const title = d.title || d.name || d.dish;
  if (!title) return null;
  const arr = (x) => {
    if (typeof x === "string") x = x.split(/\n+/).map((v) => v.replace(/^\s*\d+[.)]\s*/, ""));
    return Array.isArray(x)
      ? x.map((v) => (v && typeof v === "object" ? Object.values(v).join(" ") : String(v)).slice(0, 220)).filter(Boolean).slice(0, 12)
      : [];
  };
  const steps = arr(d.steps || d.instructions);
  if (steps.length < 2) return null;
  const m = Math.round(Number(d.minutes || d.time));
  return {
    title: String(title).slice(0, 100),
    minutes: m > 0 && m <= 240 ? m : 30,
    have: arr(d.have || d.ingredients),
    buy: strict ? [] : arr(d.buy).slice(0, 5),
    steps,
  };
}

async function handleRecipe(request, env) {
  if (request.method !== "POST") return json({ error: "method", message: "Только POST." }, 405);

  // Принимаем запросы только с этого же сайта.
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) {
    return json({ error: "forbidden", message: "Запрос с чужого сайта." }, 403);
  }
  if (!env.AI) {
    return json({ error: "no_ai", message: "К сайту не подключён ИИ. Нужен binding с именем AI в настройках Cloudflare." }, 500);
  }
  if (Number(request.headers.get("content-length") || 0) > 2000) {
    return json({ error: "big", message: "Слишком длинный запрос." }, 413);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: "bad", message: "Некорректный запрос." }, 400); }

  const products = Array.isArray(body.products)
    ? [...new Set(body.products.map(clean).filter(Boolean))].slice(0, 15)
    : [];
  if (products.length < 2) return json({ error: "few", message: "Выбери хотя бы два продукта." }, 400);
  const avoid = clean(body.avoid || "");
  const strict = body.strict !== false; // по умолчанию только из того, что есть

  const user = (strict ? `Продукты, которые есть дома (больше ничего нет): ${products.join(", ")}.` : `Продукты: ${products.join(", ")}.`) + (avoid ? ` Не предлагай блюдо «${avoid}».` : "");

  const errs = [];
  for (const model of MODELS) {
    try {
      const r = await env.AI.run(model, {
        messages: [{ role: "system", content: strict ? SYSTEM_STRICT : SYSTEM }, { role: "user", content: user }],
        max_tokens: 1800,
        temperature: 0.7,
      });
      const d = normalize(parse(textOf(r)), strict);
      if (d) return json(d);
      errs.push(model.split("/").pop() + ": ответ не распознан, начало ответа: " + JSON.stringify(textOf(r) || r).slice(0, 300));
    } catch (e) {
      // пробуем следующую модель, причину сохраняем для диагностики
      errs.push(model.split("/").pop() + ": " + String((e && e.message) || e).slice(0, 200));
    }
  }
  return json({
    error: "ai",
    message: "ИИ сейчас не ответил. Возможно, закончился бесплатный дневной лимит. Попробуй позже, а обычный подбор блюд работает всегда.",
    detail: errs,
  }, 503);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/recipe") return handleRecipe(request, env);
    return env.ASSETS.fetch(request);
  },
};
