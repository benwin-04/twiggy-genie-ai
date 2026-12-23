# Twiggy starter: safety rules and MCP server

    npm install
    npm test        # 17 end-to-end checks
    npm start       # http://localhost:3000

Get a test token:

    curl -s -X POST http://localhost:3000/api/eval/token \
      -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'

MCP endpoint: `POST /mcp` with `Authorization: Bearer <token>`. Check:

    npx -y @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http \
      --header "Authorization: Bearer <token>" --method tools/list

## Settings (environment variables)

| Name | Default | Meaning |
| --- | --- | --- |
| PORT | 3000 | HTTP port |
| ENFORCE_HOURS | false | also apply `open_hours` (India time); `is_open` always applies |
| SPEED_KMPH | 20 | rider speed used for ETA |
| CONFIRM_TTL_SECONDS | 300 | confirmation id lifetime |
| SIM_STEP_SECONDS | 30 | seconds per order status step |

## Not done yet

- Storage is in memory: users, carts, orders and tokens vanish on restart. Move to Postgres before deploying.
- No sign-up or login, profile page, REST routes or web app.
- Delivery location is the centre of the city's restaurants.
- A cart may mix restaurants.
- The server cannot prove a human said yes. It binds the confirmation id to user, cart and time,
  and needs a second call for warnings. The web app must also block `place_order` in the preview turn.
- `ml/train_intent.py` is an experiment (8/19 on new phrasing). The app does not use it.
