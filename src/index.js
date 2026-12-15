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

const TASTE = `Главное требование: блюдо должно быть по-настоящему вкусным, так, как его приготовил бы хороший домашний повар.
Как добиться вкуса:
- Выбирай продукты, которые хорошо сочетаются. Не обязательно брать все из списка: лишний или несочетаемый продукт лучше пропустить (например, банан не кладут в мясное блюдо).
- Используй приёмы, которые дают вкус: обжарь мясо и овощи до золотистой корочки на хорошо разогретой сковороде, не перегружай её, лук и морковь доводи до сладости, солить начинай в процессе, а не только в конце, подавай горячим.
- В каждом шаге указывай конкретику: огонь (сильный, средний, слабый), время и по чему понять, что готово (корочка, мягкость, прозрачный лук).
- Название блюда должно быть аппетитным и настоящим, как в меню или в кулинарной книге.
- Поле "tip" — один короткий совет повара, который делает блюдо вкуснее именно в этом рецепте (одно предложение).`;

const SYSTEM = `Ты опытный повар и помогаешь приготовить вкусный ужин. По списку продуктов придумай ОДНО блюдо, которое готовится за час или быстрее.
${TASTE}
Правила:
- Считай, что дома всегда есть соль, перец, растительное масло и вода.
- Основа блюда — продукты из списка. Можно добавить не больше 3 недостающих продуктов, их перечисли в "buy". Докупай только то, что заметно улучшает вкус.
- Если в списке есть то, что не является едой, игнорируй это.
- Пиши по-русски, коротко и понятно. Шагов от 4 до 7, каждый из одного-двух предложений.
- Отвечай ТОЛЬКО одним JSON-объектом, без пояснений и без markdown, в формате:
{"title":"название блюда","minutes":число,"have":["продукты из списка, которые используешь"],"buy":["чего не хватает"],"steps":["шаг 1","шаг 2","шаг 3","шаг 4"],"tip":"совет повара"}`;

const SYSTEM_STRICT = `Ты опытный повар. У человека дома есть ТОЛЬКО перечисленные продукты, докупить ничего нельзя. Придумай ОДНО вкусное блюдо, которое готовится за час или быстрее.
${TASTE}
Правила:
- Используй ТОЛЬКО продукты из списка. Дома также всегда есть соль, перец, растительное масло и вода, больше ничего.
- Запрещено использовать любые другие продукты (рис, лук, чеснок, мука, яйца, сыр, томатная паста и всё прочее), если их нет в списке.
- Если продуктов мало, сделай простое блюдо, но приготовь его хорошо: за счёт обжарки, правильного порядка и приправы солью и перцем. Лучше простое и вкусное блюдо, чем выдуманное с лишними продуктами.
- Поле "buy" всегда пустой массив.
- Если в списке есть то, что не является едой, игнорируй это.
- Пиши по-русски, коротко и понятно. Шагов от 4 до 7, каждый из одного-двух предложений.
- Отвечай ТОЛЬКО одним JSON-объектом, без пояснений и без markdown, в формате:
{"title":"название блюда","minutes":число,"have":["продукты из списка, которые используешь"],"buy":[],"steps":["шаг 1","шаг 2","шаг 3","шаг 4"],"tip":"совет повара"}`;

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
    tip: typeof d.tip === "string" ? d.tip.slice(0, 220) : "",
  };
}

// ---------- Подробный рецепт (страница recipe.html) ----------
const cleanText = (x, n) =>
  String(x || "").replace(/[\u0000-\u001f<>{}`"\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

const SYSTEM_DETAIL = `Ты опытный повар и пишешь подробный пошаговый рецепт для домашней кухни, чтобы по нему мог приготовить даже новичок.
Правила:
- Используй ТОЛЬКО продукты из присланного списка. Дома также есть соль, перец, растительное масло и вода. Другие продукты добавлять запрещено.
- Не обязательно использовать все продукты, но блюдо должно быть вкусным, поэтому несочетаемое пропускай.
- Для каждого ингредиента укажи количество на указанное число порций (граммы, штуки, столовые и чайные ложки, миллилитры). Соль, перец и масло тоже с количеством, например "соль: 1 ч. ложка".
- Шагов от 5 до 9. Каждый шаг: короткий заголовок (2-4 слова) и подробное описание в 2-4 предложения: как нарезать (размер кусочков), на каком огне, сколько минут, по каким признакам понять, что готово (цвет, запах, мягкость), чего нельзя делать.
- В "minutes" шага ставь время этого шага в минутах, если это ожидание или готовка, иначе 0.
- В "tips" дай 2-3 коротких совета повара: как сделать вкуснее, как избежать типичной ошибки, чем заменить продукт.
- В "serve" одно-два предложения о том, как подать и с чем.
- Пиши по-русски, ясно, без воды. Отвечай ТОЛЬКО одним JSON-объектом, без markdown:
{"title":"название","minutes":число,"servings":число,"difficulty":"легко|средне|сложно","ingredients":[{"name":"продукт","amount":"количество"}],"steps":[{"title":"заголовок","text":"описание","minutes":0}],"tips":["совет"],"serve":"как подавать"}`;

function normalizeDetail(d, title) {
  if (d && typeof d === "object" && !d.steps && d.recipe && typeof d.recipe === "object") d = d.recipe;
  if (!d || typeof d !== "object") return null;
  const str = (x, n) => String(x == null ? "" : x).slice(0, n);
  const ing = (Array.isArray(d.ingredients) ? d.ingredients : []).slice(0, 25).map((i) =>
    i && typeof i === "object"
      ? { name: str(i.name || i.title, 60), amount: str(i.amount || i.quantity, 40) }
      : { name: str(i, 80), amount: "" }
  ).filter((i) => i.name);
  const steps = (Array.isArray(d.steps) ? d.steps : []).slice(0, 14).map((x) => {
    if (typeof x === "string") return { title: "", text: str(x, 600), minutes: 0 };
    const mm = Math.round(Number(x && x.minutes));
    return {
      title: str(x && (x.title || x.name), 60),
      text: str(x && (x.text || x.description), 700),
      minutes: mm > 0 && mm <= 300 ? mm : 0,
    };
  }).filter((x) => x.text);
  if (ing.length < 2 || steps.length < 3) return null;
  const m = Math.round(Number(d.minutes)), sv = Math.round(Number(d.servings));
  const tips = (Array.isArray(d.tips) ? d.tips : []).map((t) => str(t, 260)).filter(Boolean).slice(0, 4);
  return {
    title: str(d.title || title, 100),
    minutes: m > 0 && m <= 300 ? m : 40,
    servings: sv > 0 && sv <= 12 ? sv : 2,
    difficulty: str(d.difficulty, 12) || "средне",
    ingredients: ing,
    steps,
    tips,
    serve: str(d.serve, 300),
  };
}

async function handleDetail(body, env) {
  const title = cleanText(body.title, 90);
  const ings = Array.isArray(body.ingredients)
    ? [...new Set(body.ingredients.map((x) => clean(x)).filter(Boolean))].slice(0, 15)
    : [];
  if (!title || ings.length < 1) return json({ error: "few", message: "Не хватает данных о блюде." }, 400);
  const base = cleanText(body.base, 500);
  const user =
    `Блюдо: ${title}. Продукты: ${ings.join(", ")}. Порций: 2.` +
    (base ? ` Краткое описание для ориентира: ${base}` : "") +
    " Напиши подробный рецепт.";
  const errs = [];
  for (const model of MODELS) {
    try {
      const r = await env.AI.run(model, {
        messages: [{ role: "system", content: SYSTEM_DETAIL }, { role: "user", content: user }],
        max_tokens: 3000,
        temperature: 0.5,
      });
      const d = normalizeDetail(parse(textOf(r)), title);
      if (d) return json(d);
      errs.push(model.split("/").pop() + ": ответ не распознан, начало ответа: " + JSON.stringify(textOf(r) || r).slice(0, 300));
    } catch (e) {
      errs.push(model.split("/").pop() + ": " + String((e && e.message) || e).slice(0, 200));
    }
  }
  return json({ error: "ai", message: "ИИ сейчас не смог написать рецепт. Попробуй ещё раз через минуту.", detail: errs }, 503);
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
  if (Number(request.headers.get("content-length") || 0) > 3500) {
    return json({ error: "big", message: "Слишком длинный запрос." }, 413);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: "bad", message: "Некорректный запрос." }, 400); }

  if (body.mode === "detail") return handleDetail(body, env);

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
        temperature: 0.6,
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
