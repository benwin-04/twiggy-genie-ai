"""Train a small intent classifier (char n-gram TF-IDF + logistic regression).
Runs on Google Colab or locally: needs dishes.json and intents.json in ./data or the current folder.
It only routes messages. Safety rules never depend on it."""
import json, os, random
from pathlib import Path
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import classification_report

random.seed(7)
DATA = Path(os.environ.get("DATA_DIR", "data" if Path("data/dishes.json").exists() else "."))
names = sorted({d["name"].split(" (")[0].lower() for d in json.load(open(DATA / "dishes.json"))})
intents = json.load(open(DATA / "intents.json"))
cuisines = ["south indian", "chinese", "biryani", "street food", "healthy", "desserts", "north indian", "seafood"]
allergies = ["peanuts", "dairy", "gluten", "soy", "eggs", "nuts", "shellfish"]

T = {
 "order": ["order {d}", "i want {d}", "get me {d} under {p}", "{d} please", "can i have {n} {d}", "send {d} to my place",
           "some {c} food for dinner", "order {c} food, no {a}", "i am allergic to {a}, get me {d}", "a veg meal under {p}",
           "{d} chahiye", "mujhe {d} mangwa do", "{p} ke andar kuch {c} order karo", "lunch from a {c} place in {m} minutes"],
 "vague": ["i am hungry", "surprise me", "anything is fine", "get me food", "what should i eat", "something good",
           "feed me", "i don't know what to have", "suggest something", "kuch bhi mangwa do", "bhook lagi hai",
           "something tasty please", "you decide", "dinner?", "kuch accha khilao", "whatever works"],
 "modify": ["make it {n}", "add one more {d}", "remove the {d}", "swap the {d} for {d2}", "change it to {d}", "less spicy please",
            "double the {d}", "i want {n} instead", "drop the last item", "replace that with something cheaper",
            "ek aur {d} add karo", "{d} hata do", "thoda kam teekha", "actually not {d}, {d2}"],
 "confirm": ["yes", "yes place it", "confirm", "go ahead", "looks good, order it", "ok do it", "sure, place the order",
             "haan kar do", "theek hai order karo", "yep", "that is correct", "proceed", "haan"],
 "cancel": ["cancel", "cancel my order", "do not place it", "no, stop", "forget it", "i changed my mind", "cancel the {d} order",
            "nahi chahiye", "order cancel karo", "rehne do", "abort that", "no thanks"],
 "track": ["where is my order", "track my order", "how long will it take", "order status", "has it left the restaurant",
           "when will the {d} arrive", "mera order kahan hai", "kitna time lagega", "is it out for delivery", "any update on my food"],
}

def fill(t):
    return t.format(d=random.choice(names), d2=random.choice(names), c=random.choice(cuisines), a=random.choice(allergies),
                    p=random.choice([150, 250, 300, 500]), n=random.choice(["two", "three", "2", "4"]), m=random.choice([30, 45]))

gold = {i["text"]: {"something nice": "vague", "make it two": "modify"}.get(i["text"], "order") for i in intents}
train = {(fill(t), label) for label, ts in T.items() for t in ts for _ in range(40)}
train = [(x, y) for x, y in sorted(train) if x not in gold]  # never train on the test sentences

# Phrased differently from the templates on purpose.
held = [("could you bring me a masala dosa", "order"), ("2 veg thalis to the office", "order"), ("craving momos tonight", "order"),
        ("ek plate idli bhej do", "order"), ("i could eat anything really", "vague"), ("help me pick", "vague"),
        ("pet mein chuhe daud rahe hain", "vague"), ("bump that up to three", "modify"), ("lose the dessert", "modify"),
        ("same but without paneer", "modify"), ("yeah that works", "confirm"), ("done, book it", "confirm"), ("bilkul, bhej do", "confirm"),
        ("scrap the whole thing", "cancel"), ("please don't send it", "cancel"), ("mat bhejo", "cancel"),
        ("is the rider close", "track"), ("still waiting, what happened", "track"), ("khana kab aayega", "track")]

vec = TfidfVectorizer(analyzer="char_wb", ngram_range=(2, 4), min_df=2, sublinear_tf=True)
model = LogisticRegression(C=10, max_iter=3000, class_weight="balanced").fit(vec.fit_transform([x for x, _ in train]), [y for _, y in train])

def evaluate(title, rows):
    pred = model.predict(vec.transform([x for x, _ in rows]))
    wrong = [(x, y, p) for (x, y), p in zip(rows, pred) if y != p]
    print(f"\n== {title}: {len(rows) - len(wrong)}/{len(rows)} correct")
    for x, y, p in wrong:
        print(f"   {x!r}: expected {y}, got {p}")
    return pred

print(f"training examples: {len(train)}")
evaluate("unique sentences from intents.json", list(gold.items()))
pred = evaluate("hand-written held-out sentences", held)
print(classification_report([y for _, y in held], pred, zero_division=0))

json.dump({"classes": model.classes_.tolist(), "vocab": {k: int(v) for k, v in vec.vocabulary_.items()}, "idf": vec.idf_.round(6).tolist(),
           "coef": model.coef_.round(6).tolist(), "intercept": model.intercept_.round(6).tolist()},
          open(DATA / "intent_model.json", "w"))
probs = model.predict_proba(vec.transform([x for x, _ in held]))
json.dump([[x, model.classes_[p.argmax()], float(p.max())] for (x, _), p in zip(held, probs)], open(DATA / "intent_parity.json", "w"))
