# Twiggy Genie: commerce API and MCP server

Order food from any AI assistant over MCP, with allergy, diet and budget rules enforced on the server.

    npm install
    npm test        # end-to-end checks for MCP and REST
    npm start       # http://localhost:3000

Set `DATABASE_URL` to a Postgres connection string. Without it an in-process database is used and data is lost on restart.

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
- The login attempt limit is per server instance.
- `ml/train_intent.py` is an experiment (8/19 on new phrasing). The app does not use it.

## Not done yet

- Genie web app, evaluation script, `ARCHITECTURE.md`.
