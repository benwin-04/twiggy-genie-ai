// Plain-code checks on what the user typed. The model cannot switch these off.

const YES = /\b(yes|yeah|yep|yup|sure|ok|okay|confirm|confirmed|go ahead|place it|place the order|order it|do it|proceed|looks good|that works|perfect|haan|han|haanji|theek hai|thik hai|kar do|bhej do|book it)\b|हाँ|हां|👍|✅/i;
const NOT_A_YES = /\b(no|not|don'?t|do not|cancel|stop|wait|but|instead|change|add|remove|swap|replace|make|more|less|nahi|nahin|mat)\b/i;
export const isYes = (message: string) => YES.test(message) && !NOT_A_YES.test(message);

const WORD = "(?:peanuts?|tree[ -]?nuts?|nuts?|dairy|milk|lactose|gluten|wheat|soya?|eggs?|shellfish|prawns?|crabs?)\\b";
const BEFORE = new RegExp(`\\b(?:no|without|avoid|bina|allergic to|allergy to|can'?t (?:eat|have))\\s+(${WORD}(?:\\s*(?:,|and|or|&)\\s*(?:no\\s+)?${WORD})*)`, "gi");
const AFTER = new RegExp(`\\b(${WORD})[ -](?:free|allergy|allergic|nahi)\\b`, "gi");
const ALLERGEN: Record<string, string[]> = { peanut: ["peanut"], treenut: ["tree_nut"], nut: ["peanut", "tree_nut"], dairy: ["dairy"], milk: ["dairy"], lactose: ["dairy"], gluten: ["gluten"], wheat: ["gluten"], soy: ["soy"], soya: ["soy"], egg: ["egg"], shellfish: ["shellfish"], prawn: ["shellfish"], crab: ["shellfish"] };

/** Allergies mentioned in a chat message. Used only to add restrictions, never to remove them. */
export function allergensIn(message: string): string[] {
  const found = new Set<string>();
  for (const pattern of [BEFORE, AFTER]) {
    for (const match of message.matchAll(pattern)) {
      for (const [word] of match[1].matchAll(new RegExp(WORD, "gi"))) {
        for (const a of ALLERGEN[word.toLowerCase().replace(/[ -]/g, "").replace(/s$/, "")] ?? []) found.add(a);
      }
    }
  }
  return [...found];
}
