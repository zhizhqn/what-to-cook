// Cloudflare Worker: обрабатывает POST /api/recipe. Всё остальное отдаёт сайт (папка public).
// Принимает список продуктов, просит ИИ придумать блюдо, возвращает чистый JSON.
// Ключей не нужно: ИИ подключается через binding AI из файла wrangler.jsonc.

// Если модель пропадёт из бесплатного каталога, замени имя здесь.
// Список моделей: https://developers.cloudflare.com/workers-ai/models/
// Gemma 4 убрана: она «рассуждает» и тратит весь лимит токенов на мысли (поле reasoning), а content остаётся пустым.
// Порядок: быстрая Llama 8B, потом более сильная Llama 70B (быстрая версия), потом GLM.
const MODELS = ["@cf/meta/llama-3.1-8b-instruct-fast", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/zai-org/glm-4.7-flash"];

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

const SYSTEM_DETAIL = `Ты опытный повар. Напиши подробный, но компактный пошаговый рецепт для домашней кухни, чтобы приготовил даже новичок.
Правила:
- Используй ТОЛЬКО продукты из присланного списка. Дома также есть соль, перец, растительное масло и вода. Другие продукты добавлять запрещено. Несочетаемое пропускай, блюдо должно быть вкусным.
- У каждого ингредиента укажи количество на 2 порции (граммы, штуки, ложки, миллилитры).
- Шагов от 5 до 7. В каждом шаге: огонь, время, по чему понять, что готово. Описание шага 2-3 предложения.
- Пиши по-русски, без воды. Никакого JSON и markdown, строго в таком формате (названия разделов заглавными, как здесь):

НАЗВАНИЕ: название блюда
ВРЕМЯ: число минут
ПОРЦИИ: 2
СЛОЖНОСТЬ: легко
ИНГРЕДИЕНТЫ:
- продукт | количество
- продукт | количество
ШАГИ:
1. Короткий заголовок | описание шага | минуты числом или 0
2. Короткий заголовок | описание шага | минуты числом или 0
СОВЕТЫ:
- совет повара
- совет повара
ПОДАЧА: как подать`;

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

// Разбор текстового формата. Если ответ обрезан, берём всё, что успело прийти.
function parseDetailText(t, title) {
  const clip = (x, n) => String(x || "").replace(/\*\*|__|`|^#+\s*/g, "").trim().slice(0, n);
  const out = { title: "", minutes: 0, servings: 0, difficulty: "", ingredients: [], steps: [], tips: [], serve: "" };
  let sec = "";
  for (let raw of String(t).split(/\r?\n/)) {
    const line = raw.replace(/\*\*|__/g, "").trim();
    if (!line) continue;
    let m;
    if ((m = line.match(/^#*\s*(НАЗВАНИЕ|ВРЕМЯ|ПОРЦИИ|СЛОЖНОСТЬ|ПОДАЧА)\s*[:：]\s*(.*)$/i))) {
      const k = m[1].toUpperCase(), v = m[2];
      if (k === "НАЗВАНИЕ") out.title = clip(v, 100);
      else if (k === "ВРЕМЯ") out.minutes = parseInt(v, 10) || 0;
      else if (k === "ПОРЦИИ") out.servings = parseInt(v, 10) || 0;
      else if (k === "СЛОЖНОСТЬ") out.difficulty = clip(v, 12).toLowerCase();
      else if (k === "ПОДАЧА") { out.serve = clip(v, 300); sec = "serve"; }
      continue;
    }
    if ((m = line.match(/^#*\s*(ИНГРЕДИЕНТЫ|ШАГИ|СОВЕТЫ)\s*[:：]?\s*$/i))) { sec = m[1].toUpperCase(); continue; }
    if (sec === "ИНГРЕДИЕНТЫ") {
      const l = line.replace(/^[-•*–—]\s*/, "");
      const parts = l.split(/\s*\|\s*|\s+[—–]\s+/);
      const name = clip(parts[0], 60).replace(/[:：]\s*$/, "");
      if (name) out.ingredients.push({ name, amount: clip(parts.slice(1).join(", "), 40) });
    } else if (sec === "ШАГИ") {
      if ((m = line.match(/^\d+\s*[.)]\s*(.*)$/))) {
        const parts = m[1].split(/\s*\|\s*/);
        let st;
        if (parts.length >= 2) {
          const mm = parseInt(parts[2], 10);
          st = { title: clip(parts[0], 60), text: clip(parts[1], 700), minutes: mm > 0 && mm <= 300 ? mm : 0 };
        } else st = { title: "", text: clip(m[1], 700), minutes: 0 };
        out.steps.push(st);
      } else if (out.steps.length) {
        const st = out.steps[out.steps.length - 1];
        st.text = (st.text + " " + clip(line, 300)).slice(0, 700);
      }
    } else if (sec === "СОВЕТЫ") {
      const l = clip(line.replace(/^[-•*–—\d.)]+\s*/, ""), 260);
      if (l) out.tips.push(l);
    } else if (sec === "serve") {
      out.serve = (out.serve + " " + clip(line, 200)).trim().slice(0, 300);
    }
  }
  if (out.ingredients.length < 2 || out.steps.length < 3) return null;
  const mn = out.minutes;
  return {
    title: out.title || title,
    minutes: mn > 0 && mn <= 300 ? mn : 40,
    servings: out.servings > 0 && out.servings <= 12 ? out.servings : 2,
    difficulty: out.difficulty || "средне",
    ingredients: out.ingredients.slice(0, 25),
    steps: out.steps.slice(0, 12),
    tips: out.tips.slice(0, 4),
    serve: out.serve,
  };
}

// Модель могла выдать JSON вместо текста: принимаем оба варианта.
function detailFrom(text, title) {
  return parseDetailText(text, title) || normalizeDetail(parse(text), title);
}

const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("таймаут " + ms / 1000 + " с")), ms))]);

// Для подробного рецепта: быстрая модель, потом одна запасная. Медленную GLM не берём.
const MODELS_DETAIL = [MODELS[0], MODELS[1]];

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
    " Напиши подробный рецепт в заданном формате.";
  const errs = [];
  for (const model of MODELS_DETAIL) {
    try {
      const r = await withTimeout(
        env.AI.run(model, {
          messages: [{ role: "system", content: SYSTEM_DETAIL }, { role: "user", content: user }],
          max_tokens: 2200,
          temperature: 0.5,
        }),
        45000
      );
      const txt = textOf(r);
      const d = detailFrom(txt, title);
      if (d) return json(d);
      errs.push(model.split("/").pop() + ": ответ не распознан, начало ответа: " + JSON.stringify(txt || r).slice(0, 300));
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
