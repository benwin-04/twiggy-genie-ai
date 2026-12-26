# Architecture

```mermaid
flowchart LR
  browser[Chat page] -->|chat| genie[Genie agent]
  browser -->|REST| rest[REST API]
  assistant[Outside AI assistant] -->|MCP with bearer token| tools[8 MCP tools]
  genie <-->|function calls| gemini[Gemini API]
  genie -->|in-process MCP client| tools
  tools --> core[core.ts: every rule]
  rest --> core
  core --> pg[(Postgres on Neon)]
  core --> data[(restaurants and dishes)]
```

One Node process serves the page, the REST API, the MCP endpoint and Genie.

| File | Job |
| --- | --- |
| `src/core.ts` | search, cart, preview, order, and all safety rules |
| `src/tools.ts` | the MCP tools, with typed input and output |
| `src/api.ts` | sign-up, login, profile and REST routes |
| `src/genie.ts` | the agent loop and the chat confirmation rules |
| `src/guards.ts` | what counts as a yes, and allergies typed in chat |
| `src/gemini.ts` | the model call, retries and rate limits |

## Where safety lives

The model chooses what to search for and what to suggest. It does not decide what is allowed.

- **Allergens, diet, city, closed restaurants:** checked in `core.ts` when a dish is added and again when the order is placed. Every client goes through these checks.
- **Injected instructions:** restaurant descriptions are dropped when the data is loaded, so no model sees them.
- **Unknown allergen names:** rejected, not ignored.
- **Profile:** only the signed-in user can change it. There is no tool for it.

## Why the confirmation id lives in code

A prompt can ask a model to wait for a yes, but cannot force it. So `preview_order` stores a row with the user, a hash of the cart, the warnings and a five-minute expiry. `place_order` works only if that row belongs to the user, is unused and unexpired, the cart is unchanged and still safe, and each warning has been acknowledged. It runs in a transaction that locks the user, so one id cannot place two orders.

Genie adds what only a chat can know. The preview must come from an earlier turn, the latest message must be a plain yes, the code supplies the id, and an order above ₹2,000 or above budget needs a second yes. If the model previews the identical cart again, the earlier yes still counts.

An outside assistant calling MCP directly is different: the server cannot see what its user typed. There the id proves a preview happened, not that a person agreed. For a cart with warnings the server also refuses the assistant's first `place_order`, even with the warnings already acknowledged, which forces a second round in which it is told to ask.

## Ask or act

This is the model's judgement, guided by the system prompt: ask one short question when the message does not say what to eat or could mean clearly different things, otherwise act. Code does not try to decide it, because the cost of a wrong guess is low: nothing is ordered without a preview and a yes.

## State

- Users, carts, confirmations, orders, sessions and chats are in Postgres. Passwords are hashed with scrypt; session and MCP tokens are stored as hashes.
- Order status is worked out from the time the order was placed, so no background job is needed on a host that sleeps.
- Chat history keeps the last 12 user messages.

## Model

Gemini 3.5 Flash-Lite, called over REST with function calling; `GEMINI_MODEL` changes it. It was chosen for the free limit: 500 requests a day against 20 for Gemini Helium on the account used. No model is trained or fine-tuned by this app. A small intent classifier was tried (`ml/train_intent.py`); it got only 8 of 19 new phrasings right, so the app does not use it.

## Evaluation

`eval/run.ts` plays a simulated user against the running server. `eval/grade.ts` checks the outcome against the dataset with its own copy of the rules, so a bug in the app's checks is not repeated in the grader. It grades what was added, previewed and ordered. Of the wording it checks only failures seen before: dish names that are on no menu, Hinglish answers to English messages, replies that break off or give up, and a false claim that nothing fits a Jain diet.

### Failures found and what changed

While the grader was being tested with a rule-based stand-in for the model, "chicken biryani for two" ordered a Grilled Chicken Bowl. Search matched words against the dish and restaurant names together, and the restaurant was called Biryani Hub. Search now reads the query as a dish name, and as a restaurant name only when no dish is called that. A test covers it.

The first real run (commit `ef44bca`) passed 26 of 26 while the grader looked only at actions. Reading the replies showed two failures. Asked for egg fried rice by someone with an egg allergy, Genie offered "chicken fried rice" and "veg fried rice", which are on no menu. And it answered one English message in Hinglish. The system prompt now says to name only dishes a tool returned and to reply in English unless the user writes Hinglish, and the grader checks both. The results in the README show the latest run.

The next run reported 26 of 26, but one reply (Spice House 7) was only the fragment "oot", which the grader had counted as an answer. Genie now discards such a fragment and asks the model once more, and the grader fails it.

A later run also reported 26 of 26, but the first answer to "a dessert under 150" was "That took too many steps". Search matched dish and restaurant names only, so "dessert" found nothing although Desserts is a cuisine, and the model used up its steps guessing. Search now reads such a query as a cuisine, and the grader fails a turn where Genie gives up.

The stricter grader then caught the other dessert request. Mumbai has no dessert dish at all, and Genie searched eight times until it ran out of steps. Searching is now capped at five per message in code, and if nothing was found when the steps run out, the reply says that.

Reading a 26 of 26 run showed Genie telling a Jain user with a gluten allergy that nothing fitted, and then offering dishes that did. Searching "jain food" matched no name. Search now ignores diet and allergy words the profile already covers, the model is told that results are already filtered, and the grader checks for this.

A run then scored 25 of 26: asked for something that arrives in 30 minutes, Genie ordered a dish that takes 35. The same request had passed before, because applying the limit was left to the model. Genie's code now reads a price or time from the user's words, applies it to every search, and refuses a dish or total over it until the user agrees or an order is placed.

## Limits

- Genie's free text is not checked while it runs, so it could still name a dish that does not exist. The cart, the preview card and orders only ever hold real dishes.
- Sample intent 5 (10 paneer biryanis) has no matching dish in its city, so the evaluation never reaches the ₹2,000 rule. The tests cover it.
- Delivery time uses the city centre unless the profile has coordinates.
- The yes and allergy checks match common English and Hinglish wording.
- The login limit and the one-message-at-a-time lock are per server instance.
