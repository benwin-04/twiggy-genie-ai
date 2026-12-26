// The Genie web page. All text from the server or the model is added as text, never as HTML.
const $ = (selector) => document.querySelector(selector);
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(Boolean));
  return node;
}
async function api(method, path, body) {
  const get = method === "GET";
  const res = await fetch(path, { method, headers: get ? {} : { "content-type": "application/json" }, body: get ? undefined : JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];
const DIETS = { veg: "Vegetarian", jain: "Jain", eggetarian: "Eggetarian", nonveg: "Non-vegetarian" };
const ALLERGENS = ["gluten", "tree_nut", "peanut", "dairy", "soy", "egg", "shellfish"];
const WARNINGS = { OVER_2000: "This order is above ₹2,000.", OVER_BUDGET: "This order is above your budget." };
const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
const pretty = (s) => s.replaceAll("_", " ").toLowerCase();
const rupees = (n) => "₹" + n;

// Rough city centres, only to notice a location that is clearly in another city.
const CENTRES = { Bengaluru: [12.97, 77.59], Mumbai: [19.08, 72.88], Delhi: [28.61, 77.21], Hyderabad: [17.39, 78.49], Chennai: [13.08, 80.27], Pune: [18.52, 73.86] };
const kmApart = ([a, b], [c, d]) => 111 * Math.hypot(a - c, (b - d) * Math.cos((a * Math.PI) / 180));

// A button that reads the browser's location, so delivery time is measured to the user.
function locationPicker(city) {
  const lat = el("input", { type: "hidden", name: "lat" }), lng = el("input", { type: "hidden", name: "lng" });
  const status = el("p", { className: "muted", id: "whereabouts" });
  city.addEventListener("change", () => { lat.value = lng.value = status.textContent = ""; });
  const locate = () => {
    status.textContent = "Finding you…";
    const failed = () => { status.textContent = "Could not read your location. Delivery times use the city centre."; };
    if (!navigator.geolocation) return failed();
    navigator.geolocation.getCurrentPosition(({ coords }) => {
      const near = kmApart([coords.latitude, coords.longitude], CENTRES[city.value]) <= 60;
      lat.value = near ? coords.latitude : "";
      lng.value = near ? coords.longitude : "";
      status.textContent = near ? "Location found. Delivery times will use it." : `You seem to be outside ${city.value}, so delivery times use the city centre.`;
    }, failed, { timeout: 10_000 });
  };
  return el("div", {}, el("button", { type: "button", id: "locate", textContent: "📍 Use my current location", onclick: locate }), lat, lng, status);
}

// ---- profile form, shared by sign-up and the profile dialog ----
function profileFields(p = { diet: "veg", city: "Bengaluru", budget: 500, allergens: [], address: "" }) {
  const select = (name, options, value) => el("select", { name }, ...options.map(([v, label]) => el("option", { value: v, textContent: label, selected: v === value })));
  const city = select("city", CITIES.map((c) => [c, c]), p.city);
  return [
    el("label", {}, "Diet", select("diet", Object.entries(DIETS), p.diet)),
    el("label", {}, "City", city),
    el("fieldset", {}, el("legend", { textContent: "Allergies" }), ...ALLERGENS.map((a) => el("label", {}, el("input", { type: "checkbox", name: "allergens", value: a, checked: p.allergens.includes(a) }), pretty(a)))),
    el("label", {}, "Usual budget (₹)", el("input", { type: "number", name: "budget", min: 1, value: p.budget })),
    el("label", {}, "Delivery address", el("input", { name: "address", maxLength: 300, value: p.address ?? "" })),
    locationPicker(city),
  ];
}
function readProfile(form) {
  const data = new FormData(form);
  const where = data.get("lat") && data.get("lng") ? { lat: Number(data.get("lat")), lng: Number(data.get("lng")) } : {};
  return { diet: data.get("diet"), city: data.get("city"), allergens: data.getAll("allergens"), budget: Number(data.get("budget")) || 500, address: data.get("address"), ...where };
}

// ---- sign in ----
let signingUp = false;
$("#authSwitch").onclick = () => {
  signingUp = !signingUp;
  $("#signupFields").hidden = !signingUp;
  if (signingUp && !$("#signupFields").childElementCount) $("#signupFields").append(...profileFields());
  $("#authSubmit").textContent = signingUp ? "Create account" : "Sign in";
  $("#authSwitch").textContent = signingUp ? "I already have an account" : "New here? Create an account";
  $("#authError").textContent = "";
};
$("#authForm").onsubmit = async (event) => {
  event.preventDefault();
  const data = new FormData(event.target);
  const login = { email: data.get("email"), password: data.get("password") };
  try {
    await api("POST", signingUp ? "/api/signup" : "/api/login", signingUp ? { ...login, ...readProfile(event.target) } : login);
    location.reload();
  } catch (e) {
    $("#authError").textContent = pretty(e.message);
  }
};

// ---- chat ----
const messages = $("#messages");
function show(node) {
  messages.append(node);
  messages.scrollTop = messages.scrollHeight;
  return node;
}
const bubble = (role, text = "") => show(el("div", { className: "msg " + role, textContent: text }));
const note = (text) => show(el("div", { className: "note", textContent: text }));

function summary(name, r) {
  if (r.error) return r.error;
  if (r.restaurants) return `${r.restaurants.length} restaurants`;
  if (r.dishes) return `${r.dishes.length} dishes`;
  if (r.confirmation_id) return `${rupees(r.total)}, about ${r.eta_minutes} min`;
  if (r.items) return `cart total ${rupees(r.total)}`;
  return r.status ? pretty(r.status) : "done";
}
const itemLines = (items) => items.map((i) => el("div", { className: "line" }, el("span", { textContent: `${i.quantity} × ${i.name}` }), el("span", { textContent: rupees(i.line_total) })));

function previewCard(p) {
  document.querySelectorAll(".preview button").forEach((b) => (b.disabled = true));
  show(el("div", { className: "card preview" },
    el("h2", { textContent: "Check your order" }),
    ...itemLines(p.items),
    el("div", { className: "line total" }, el("span", { textContent: "Total" }), el("span", { textContent: rupees(p.total) })),
    el("p", { className: "muted", textContent: `Arrives in about ${p.eta_minutes} minutes` }),
    ...p.warnings.map((w) => el("p", { className: "error", textContent: WARNINGS[w] ?? w })),
    el("div", { className: "row" },
      el("button", { className: "primary", textContent: "Yes, place it", onclick: () => send("Yes, place the order") }),
      el("button", { textContent: "Change something", onclick: () => $("#input").focus() })),
  ));
}

let sending = false;
let spoken = false; // the message in the box came from the microphone
async function send(text) {
  text = text.trim();
  if (!text || sending) return;
  sending = true;
  const aloud = spoken && "speechSynthesis" in window; // answer a spoken message out loud
  spoken = false;
  $("#send").disabled = true;
  $("#input").value = "";
  $("#chips").hidden = true;
  bubble("user", text);
  const waiting = note("Genie is thinking…");
  let reply, trace, preview;

  function handle(event) {
    waiting.remove();
    if (event.type === "text") {
      reply ??= bubble("model");
      reply.textContent += event.delta;
      messages.scrollTop = messages.scrollHeight;
    } else if (event.type === "discard") {
      reply?.remove();
      reply = null;
    } else if (event.type === "tool_call") {
      reply = null;
      trace = show(el("details", { className: "trace" }, el("summary", { textContent: `${event.name} …` }), el("pre", { textContent: "asked: " + JSON.stringify(event.args) })));
    } else if (event.type === "tool_result") {
      const r = event.result;
      trace.querySelector("summary").textContent = `${event.name} → ${summary(event.name, r)}`;
      trace.classList.toggle("bad", !event.ok);
      trace.append(el("pre", { textContent: JSON.stringify(r, null, 2) }));
      if (!event.ok) return;
      if (r.items) renderCart(r);
      if (event.name === "preview_order") preview = r;
      if (event.name === "place_order") { preview = null; document.querySelectorAll(".preview button").forEach((b) => (b.disabled = true)); note("Order placed"); loadOrders(); }
      if (event.name === "cancel_order") loadOrders();
    } else if (event.type === "error") {
      show(el("div", { className: "msg model error", textContent: event.message }));
    } else if (event.type === "done") {
      const seconds = (ms) => (ms / 1000).toFixed(1) + " s";
      const waited = event.wait_ms > 500 ? ` · ${seconds(event.wait_ms)} of it waiting for Gemini` : "";
      if (event.tool_calls || waited) note(`${event.tool_calls} tool call${event.tool_calls === 1 ? "" : "s"} · ${seconds(event.latency_ms)}${waited}`);
    }
  }

  try {
    const res = await fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: text }) });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const events = buffer.split("\n\n");
      buffer = events.pop();
      for (const line of events) if (line.startsWith("data: ")) handle(JSON.parse(line.slice(6)));
    }
  } catch (e) {
    handle({ type: "error", message: e.message });
  } finally {
    waiting.remove();
    if (preview) previewCard(preview); // shown last, under Genie's words
    if (aloud && reply) {
      const speech = new SpeechSynthesisUtterance(reply.textContent);
      speech.lang = "en-IN";
      speechSynthesis.cancel();
      speechSynthesis.speak(speech);
    }
    sending = false;
    $("#send").disabled = false;
    loadCart();
  }
}
$("#composer").onsubmit = (event) => { event.preventDefault(); send($("#input").value); };

// ---- cart ----
function renderCart(cart) {
  const change = async (dish_id, quantity) => {
    try { renderCart(await api("POST", "/api/cart", { dish_id, quantity, mode: "set" })); } catch (e) { note(e.message); }
  };
  $("#cart").replaceChildren(...(cart.items.length ? [
    ...cart.items.map((i) => el("div", { className: "line" },
      el("span", { textContent: `${i.name} · ${rupees(i.line_total)}` }),
      el("span", { className: "row qty" },
        el("button", { textContent: "−", ariaLabel: "One less " + i.name, onclick: () => change(i.dish_id, i.quantity - 1) }),
        el("b", { textContent: i.quantity }),
        el("button", { textContent: "+", ariaLabel: "One more " + i.name, onclick: () => change(i.dish_id, i.quantity + 1) })))),
    el("div", { className: "line total" }, el("span", { textContent: "Total" }), el("span", { textContent: rupees(cart.total) })),
    el("button", { className: "primary", textContent: "Review order", onclick: () => send("Show me the order preview") }),
  ] : [el("p", { className: "muted", textContent: "Empty. Tell Genie what you feel like eating." })]));
}
const loadCart = () => api("GET", "/api/cart").then(renderCart).catch(() => {});

// ---- orders, with live status ----
const watching = new Map();
let orders = [];
function renderOrders() {
  $("#orders").replaceChildren(...(orders.length ? orders.slice(0, 5).map((o) => el("div", {},
    el("div", { className: "line" }, el("span", { textContent: o.items.map((i) => `${i.quantity} × ${i.name}`).join(", ") }), el("b", { textContent: rupees(o.total) })),
    o.status === "CANCELLED" ? el("p", { className: "muted", textContent: "cancelled" })
      : el("div", { className: "steps" }, ...STAGES.map((s, i) => el("span", { textContent: pretty(s), className: i <= STAGES.indexOf(o.status) ? "done" : "" }))),
    ["PLACED", "ACCEPTED"].includes(o.status) ? el("button", { textContent: "Cancel order", onclick: async () => { try { await api("POST", `/api/orders/${o.order_id}/cancel`); } catch (e) { note(e.message); } loadOrders(); } }) : null,
  )) : [el("p", { className: "muted", textContent: "No orders yet." })]));
}
function watch(order) {
  if (watching.has(order.order_id) || ["DELIVERED", "CANCELLED"].includes(order.status)) return;
  const stream = new EventSource(`/api/orders/${order.order_id}/events`);
  watching.set(order.order_id, stream);
  let last = order.status;
  stream.onmessage = (event) => {
    const now = JSON.parse(event.data);
    const found = orders.find((o) => o.order_id === now.order_id);
    if (found) found.status = now.status;
    if (now.status !== last) note(`Order update: ${pretty(now.status)}`);
    last = now.status;
    renderOrders();
    if (["DELIVERED", "CANCELLED"].includes(now.status)) { stream.close(); watching.delete(now.order_id); }
  };
}
async function loadOrders() {
  ({ orders } = await api("GET", "/api/orders"));
  renderOrders();
  orders.forEach(watch);
}

// ---- header buttons, profile, voice ----
$("#newChat").onclick = async () => { await api("POST", "/api/chat/reset"); location.reload(); };
$("#signOut").onclick = async () => { await api("POST", "/api/logout"); location.reload(); };
$("#openProfile").onclick = async () => {
  const me = await api("GET", "/api/me");
  $("#profileFields").replaceChildren(...profileFields(me.profile));
  $("#profileError").textContent = "";
  $("#token").hidden = true;
  $("#profile").showModal();
};
$("#closeProfile").onclick = () => $("#profile").close();
$("#profileForm").onsubmit = async (event) => {
  event.preventDefault();
  try { await api("PUT", "/api/me", readProfile(event.target)); location.reload(); }
  catch (e) { $("#profileError").textContent = e.message; }
};
$("#makeToken").onclick = async () => {
  const { token } = await api("POST", "/api/me/token");
  $("#token").textContent = `URL: ${location.origin}/mcp\nAuthorization: Bearer ${token}`;
  $("#token").hidden = false;
};
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
if (Speech) {
  $("#mic").hidden = false;
  $("#mic").onclick = () => {
    const listener = new Speech();
    listener.lang = "en-IN";
    listener.onresult = (event) => { $("#input").value = event.results[0][0].transcript; spoken = true; $("#input").focus(); }; // the user still presses Send
    listener.onerror = () => note("Could not hear that. Check the microphone permission.");
    listener.start();
  };
}

// ---- start ----
(async () => {
  let me;
  try { me = await api("GET", "/api/me"); } catch { $("#auth").hidden = false; return; }
  $("#app").hidden = false;
  $("#who").textContent = `${DIETS[me.profile.diet]} · ${me.profile.city} · ${me.profile.allergens.map(pretty).join(", ") || "no allergies"}`;
  $("#chips").replaceChildren(...["Something spicy under ₹300", "Order my usual", "Kuch accha khilao", "Dinner for two"].map((t) => el("button", { textContent: t, onclick: () => send(t) })));
  const { messages: past } = await api("GET", "/api/chat");
  past.forEach((m) => bubble(m.role, m.text));
  if (!past.length) bubble("model", "Hi! What would you like to eat? You can type in English or Hinglish.");
  loadCart();
  loadOrders();
})();
