# What to Cook: dishes from what's in your fridge

**Live demo: https://what-to-cook.zhizhan227.workers.dev/**

A website where you tick the ingredients you have at home and instantly see what you can cook. If the recipe database has no good match, AI invents a dish, and every dish has its own page with a detailed step-by-step recipe.

The interface is in Russian.

## Problem

"I have minced meat and a carrot, now what?" Most recipe sites search by dish name, not by what is actually in your kitchen. This one works the other way around: it shows what you can cook right now, and what you are missing one or two ingredients for.

## Features

- **Ingredient-based matching.** 39 ingredients and 37 recipes. Dishes are grouped into "ready to cook now", "missing one or two ingredients" and "need to buy more". A progress strip on each card shows how many ingredients you already have.
- **Custom ingredients.** Type in anything that isn't on the list. The search understands different word forms (for example "картошка" and "картофель").
- **AI recipe with two modes.** "Only what I have" (no shopping: the AI cooks from the selected items plus salt, pepper, oil and water) and "I can buy more". Every AI recipe comes with a short chef's tip.
- **Detailed recipe on a separate page.** Ingredients with quantities, 5–7 steps with heat level, timing and doneness cues, plus chef's tips. Ingredients can be ticked off, the page is printable, and the link can be shared.
- **Works without AI.** If the daily AI quota runs out, matching from the database keeps working.

## Architecture

```
what-to-cook/
├── public/
│   ├── index.html      main page: UI, matching, AI requests
│   ├── recipe.html     detailed recipe page
│   └── data.js         ingredient and recipe database
├── src/
│   └── index.js        Cloudflare Worker: backend, AI calls
└── wrangler.jsonc      config: static assets folder, Workers AI binding
```

- **Frontend:** plain HTML, CSS and JavaScript, no build step and no frameworks. Matching runs in the browser by set intersection: for each recipe, the required ingredients are compared with the selected ones. The selection is saved in the browser.
- **Backend:** a Cloudflare Worker. Requests to `/api/*` go to the Worker first (`run_worker_first`); everything else is served as static files.
- **AI:** Cloudflare Workers AI through the `AI` binding. No API keys are needed and there are no secrets in the code.
- **Hosting:** Cloudflare, deployed automatically on every commit to `main`.

### How the AI part works

Models are tried in order until one returns a usable answer: Llama 3.1 8B (fast), then Llama 3.3 70B, then GLM 4.7 Flash. Detailed recipes use the first two, each with a 45-second timeout.

Safety and resilience:

- requests are accepted only from the site itself (`Origin` check);
- input is sanitized: only letters, digits, spaces and hyphens are kept, so a foreign instruction cannot be injected into the prompt;
- request size and the number of ingredients are limited;
- model output is never trusted as is: it is parsed and validated. In "only what I have" mode the "to buy" list is cleared on the server even if the model returns one;
- detailed recipes are requested in a plain text format instead of JSON. It does not break because of a single stray character, and if the response is cut off, whatever arrived is still used;
- a finished detailed recipe is cached in the browser (`localStorage`).

## What went wrong and how I fixed it

The most interesting part of the project is the debugging.

1. **The AI binding could not be added in the dashboard.** Cloudflare had created the project as a Worker with static assets, and that type does not allow bindings in the UI. Fix: moved the server code to `src/index.js` and declared the binding in `wrangler.jsonc`.
2. **The AI "did not respond" although the quota was barely used** (109 of 10,000 neurons). The error message hid the real cause, so I made the server return per-model diagnostics, including the beginning of each model's answer. That revealed the cause: Gemma 4 is a reasoning model. It spent the whole token budget on its reasoning and returned `content: null`. Fix: removed it from the list and put Llama 3.3 70B in its place, which answers directly.
3. **Detailed recipes failed and were slow.** Models returned long JSON where one malformed character broke everything, and the server then fell through to the next model. Fix: a text format that tolerates truncation, plus a timeout per model.
4. **Token limit with Russian text.** Russian costs more tokens, and with a low limit recipes were cut off. The limit was tuned by testing.
5. **The site kept showing an old version after a commit.** I found that Cloudflare had built an earlier commit by comparing its hash with the latest one on GitHub.

## Limitations

- The free Workers AI quota is 10,000 neurons per day for the whole account, shared by all visitors. A detailed recipe on the large model costs noticeably more than a short one.
- Recipes are written by AI, so cooking times and quantities can be inaccurate. The site says so.
- Small models sometimes write weaker Russian, so quality should be checked on real ingredient sets.
- A detailed recipe opened through a shared link is generated again for the other person, because the cache is per browser.

## Run it yourself

1. Fork or clone the repository.
2. Connect it in Cloudflare: Workers & Pages → Create → Import a repository. Leave the build command empty and set the deploy command to `npx wrangler deploy`.
3. The Workers AI binding named `AI` is already declared in `wrangler.jsonc`, so nothing has to be added manually.

The AI features only work on the deployed site. If you open `index.html` locally, matching from the database works, and the AI button explains that the function is not available.

## Adding a recipe

Open `public/data.js` and add a line to the `R` array, following the neighbouring entries:

```js
["Dish name", ["ingredient1", "ingredient2"], minutes, "Short description of the steps."],
```

The detailed page for it is written by the AI automatically.

## Ideas for improvement

- Hand-written detailed recipes for the most popular dishes, so they open instantly.
- A cooking-time filter ("no longer than 20 minutes").
- Storing generated detailed recipes on the server (Cloudflare KV) to avoid spending AI quota on repeated requests.
- Streaming the recipe text as it is written.
