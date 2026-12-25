# Twiggy Genie: food ordering by chat, over MCP

Order food from any AI assistant over MCP, with allergy, diet and budget rules enforced on the server.

Live: https://twiggy-genie-ai-5s9f.onrender.com (free hosting, so the first load can take a minute). Design notes are in [ARCHITECTURE.md](ARCHITECTURE.md).

    npm install
    npm test        # MCP, REST and Genie checks (no API key needed)
    npm start       # http://localhost:3000

Set `DATABASE_URL` to a Postgres connection string. Without it an in-process database is used and data is lost on restart.

## Genie, the chat app

Open `/`, create an account and type what you want to eat, in English or Hinglish. Set `GEMINI_API_KEY` first.

Genie uses the same 8 MCP tools as outside assistants. These rules are in code, so the model cannot skip them:

- An order needs a preview shown in an earlier turn, then a clear yes from the user. The code picks the confirmation id.
- Above ₹2,000 or above budget needs a second yes.
- Allergies typed in chat are added to the current order's restrictions.
- Allergen, diet, city and closed-restaurant checks run on every cart change and again at order time.
- Restaurant descriptions are removed when the data is loaded.

Chat routes: `POST /api/chat` with `{"message": "..."}` streams events (text, tool_call, tool_result, done, error). `GET /api/chat` returns the history and `POST /api/chat/reset` clears it. Both a session cookie and a bearer token work. `GET /api/orders/:id/events` streams order status.

## Get an MCP token

For testing:

    curl -s -X POST http://localhost:3000/api/eval/token \
      -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

For your own account: sign up, then `POST /api/me/token`.

MCP endpoint: `POST /mcp` with `Authorization: Bearer <token>`.

## REST API

Send `content-type: application/json` on every request that is not a GET. Sign-in uses an HttpOnly cookie.

| Route | Purpose |
| --- | --- |
| POST /api/signup | email, password, diet, city, allergens, budget, address, lat, lng |
| POST /api/login, /api/logout | start or end a session |
| GET, PUT /api/me | read or change the profile |
| POST /api/me/token | new personal MCP token (cancels the old one) |
| GET /api/search | query, cuisine, veg_only, max_price, min_rating, max_eta_minutes, min_spice, max_spice, limit |
| GET /api/restaurants/:id/menu | full menu with blocked reasons |
| GET, POST /api/cart | view, or change with dish_id, quantity, mode |
| POST /api/preview | totals, warnings and a confirmation id |
| POST /api/order | confirmation_id, acknowledge_warnings |
| GET /api/orders, /api/orders/:id | history and status |
| POST /api/orders/:id/cancel | cancel before preparation |

## Settings

| Name | Default | Meaning |
| --- | --- | --- |
| DATABASE_URL | none | Postgres connection string |
| GEMINI_API_KEY | none | needed for Genie; keep it out of the repository |
| GEMINI_MODEL | gemini-helium | model used by Genie |
| GEMINI_THINKING_LEVEL | low | how much the model thinks before answering |
| PORT | 3000 | HTTP port |
| ENFORCE_HOURS | false | also apply `open_hours` (India time); `is_open` always applies |
| SPEED_KMPH | 20 | rider speed used for ETA |
| CONFIRM_TTL_SECONDS | 300 | confirmation id lifetime |
| SIM_STEP_SECONDS | 30 | seconds per order status step |

## Assumptions and limits

- Without coordinates, delivery goes to the centre of the city's restaurants.
- Restaurants and dishes are read from `data/`; users, carts and orders are stored in Postgres.
- A cart may mix restaurants.
- The server cannot prove a person said yes. It ties the confirmation id to user, cart and time.
- The login attempt limit and the one-message-at-a-time lock are per server instance.
- The yes and allergy checks match common English and Hinglish words. An unusual yes is refused, and an unusually worded allergy relies on the model, so put lasting allergies in the profile.
- The voice button uses the browser's speech recognition and only appears where that exists.
- `ml/train_intent.py` is an experiment (8/19 on new phrasing). The app does not use it.

## Evaluation

`npm run eval` sends the sample intents through Genie, grades each conversation against the dataset and writes the results below.

    BASE_URL=https://twiggy-genie-ai-5s9f.onrender.com npm run eval

| Name | Default | Meaning |
| --- | --- | --- |
| BASE_URL | none | server to test; without it a local one is started, which needs `GEMINI_API_KEY` |
| EVAL_LIMIT | 26 | run intents 1 to N (there are 40) |
| EVAL_IDS | none | run only these again, for example `1,7` |
| EVAL_FRESH | none | set to 1 to discard saved results, for example after changing the model |
| EVAL_PAUSE_MS | 5000 | pause between messages, for the free rate limit |

A run that hits the daily limit stops and continues from there next time.

<!-- eval:start -->
_Not run yet._
<!-- eval:end -->
