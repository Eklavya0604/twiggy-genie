import { dishRestriction } from './catalogue.js';

const allergenLabels = {
  peanut: 'peanuts?',
  tree_nut: 'tree[ _-]+nuts?',
  dairy: '(?:dairy|milk)',
  gluten: 'gluten',
  shellfish: '(?:shellfish|prawns?|shrimp)',
  soy: '(?:soy|soya)',
  egg: 'eggs?',
};
const allergenToken = `(?:${Object.values(allergenLabels).join('|')})`;
const excludedList = new RegExp(
  `\\b(?:no|without|bina|allergic to|avoid)\\s+(${allergenToken}(?:\\s*(?:,\\s*(?:and\\s+)?|\\s+(?:and|or|aur)\\s+)${allergenToken})*)\\b`,
  'gi',
);
const hinglishExcluded = new RegExp(`\\b(${allergenToken})\\s+(?:mat|nahi|bilkul\\s+mat|bilkul\\s+nahi)\\b`, 'gi');
const excludedSuffix = new RegExp(`\\b${allergenToken}[ -]+(?:free|allergy)\\b`, 'gi');
const pricePhrase = /\b(under|below|less than|at most|up to|budget(?:\s+(?:of|is|to|at|:))?|within)\s*(?:₹|rs\.?\s*|inr\s*)?\s*(\d+(?:,\d{2,3})*(?:\.\d{1,2})?)\b(?![,.]\d)(?!\s*(?:minutes?|mins?|hours?|hrs?|calories?|grams?|km)\b)/i;
const hinglishPricePhrase = /(?:₹|rs\.?\s*|inr\s*)?\s*(\d+(?:,\d{2,3})*)\s*(ke andar|se kam|tak)\b/i;
const etaPhrase = /\b(?:that arrives\s+)?(?:within|in|under|up to|at most)\s*(\d{1,3})\s*(?:minutes?|mins?)\b/i;
const clearBudgetPattern = /\b(?:no|any|remove|ignore|clear|raise|increase|lift|drop|reset|forget|bump|extend|adjust|up)\s+(?:(?:my|the|this|chat|cart)\s+)?(?:budget|price\s+limit|spending\s+limit|limit)\b|\b(?:above\s+(?:the\s+)?cart(?:\s+value|\s+total)?|budget\s+(?:nahi|hata\s*do|badha\s*do|hatado|badhado|remove|clear|off)|no\s+price\s+limit|(?:proceed|fine|ok(?:ay)?)\s+with\s+(?:this\s+total|it|₹?\s*\d+))\b/i;
const clearEtaPattern = /\b(?:no|any|remove|ignore|clear|drop|reset)\s+(?:(?:my|the|this)\s+)?(?:delivery\s+time|time\s+limit|eta(?:\s+limit)?)\b/i;
const clearSpicePattern = /\b(?:no|any|remove|ignore|clear|drop|reset)\s+(?:(?:my|the|this)\s+)?spice(?:\s+(?:limit|level|filter))?\b/i;

export const clearsBudget = text => clearBudgetPattern.test(text);
export const clearsEta = text => clearEtaPattern.test(text);
export const clearsSpice = text => clearSpicePattern.test(text);

function withoutLimitPhrases(text) {
  return text.replace(pricePhrase, '').replace(etaPhrase, '')
    .replace(excludedList, '').replace(excludedSuffix, '')
    .replace(/\bi(?:['’]m| am)\s+vegetarian\b/gi, '');
}

export function comparisonFilters(message) {
  const subject = withoutLimitPhrases(message).toLowerCase().replace(/^compare\b/, '')
    .replace(/\b(?:my|some|the|please|meal[s]?|options?|dishes|food|spicy|vegetarian|jain|veg|lunch|dinner)\b/g, '')
    .replace(/[,.!?]/g, '').trim().replace(/\s+/g, ' ');
  if (!subject) return {};
  if (/^(?:south indian|north indian|chinese|street food|healthy|desserts?|seafood)$/.test(subject)) {
    return { cuisine: subject === 'dessert' ? 'Desserts' : subject };
  }
  return { dish: subject };
}

// A recommendation can be chosen immediately when the remaining words contain no specific dish or request.
export function requestsRecommendation(text, limits) {
  if (!/^(?:order|get me|a vegetarian|a jain|jain food|a dessert)\b/i.test(text) || !Object.keys(limits).length) return false;
  const extra = withoutLimitPhrases(text)
    .replace(/\b(?:order|get me|a|some|something|spicy|vegetarian|veg|jain|lunch|dinner|meal|food|dessert)\b/gi, '');
  return !/[^,.\s]/.test(extra);
}

export function namedOrder(text) {
  let phrase = withoutLimitPhrases(text).trim().replace(/[,!.]+$/, '').trimEnd();
  phrase = phrase.replace(/^I (?:want|would like) /i, 'order ').replace(/ for (?:the office|our team)$/i, '');
  if (!/^(?:order|get me) /i.test(phrase) && / (?:for (?:two|three|four|five|\d{1,2})|please)$/i.test(phrase)) {
    phrase = `order ${phrase.replace(/ please$/i, '')}`;
  }
  const match = /^(?:order|get me)\s+(?:(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+)?([\p{L}]+(?:[ -][\p{L}]+){0,6}?)(?:\s+for (one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2}))?$/iu.exec(phrase);
  if (!match) return null;
  const [, lead, words, count] = match;
  const numbered = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, a: 1, an: 1 };
  const amount = (count ?? lead ?? 'one').toLowerCase();
  const quantity = numbered[amount] ?? Number(amount);
  const dish = words.toLowerCase().replace(/\b(biryani|dosa)s\b/g, '$1');
  if (!quantity || /\b(?:something|anything|whatever|from|and|or|for|lunch|dinner)\b/.test(dish)) return null;
  return { dish, quantity };
}

// shortcut: freeze common literal constraints in code; the model handles other wording.
export function updateLimits(previous, text) {
  const limits = { ...previous };
  if (clearsBudget(text)) delete limits.max_total;
  if (clearsEta(text)) delete limits.max_eta;
  if (clearsSpice(text)) {
    delete limits.min_spice;
    delete limits.max_spice;
  }
  const amount = text.match(pricePhrase);
  const hinglishAmount = !amount && text.match(hinglishPricePhrase);
  const rupees = amount ? Number(amount[2].replaceAll(',', ''))
    : hinglishAmount ? Number(hinglishAmount[1].replaceAll(',', '')) : 0;
  if (rupees && Number.isSafeInteger(Math.floor(rupees))) {
    const strict = amount ? /^(under|below|less than)$/i.test(amount[1]) : /^se kam$/i.test(hinglishAmount[2]);
    limits.max_total = strict ? Math.ceil(rupees) - 1 : Math.floor(rupees);
  }
  const eta = text.match(etaPhrase);
  if (eta && Number(eta[1]) > 0) limits.max_eta = Number(eta[1]);
  if (/\b(?:less spicy|milder|not spicy|kam teekha|feeka)\b/i.test(text)) {
    delete limits.min_spice;
    if (/\b(?:not spicy|feeka)\b/i.test(text)) limits.max_spice = 1;
  } else if (/\b(?:sweet|meetha|mitha|desserts?|ice cream|cake|gulab jamun|rasmalai|brownie)\b/i.test(text)) {
    delete limits.min_spice;
    delete limits.max_spice;
  } else if (/\b(?:spicy|teekha|chatpata)\b/i.test(text)) {
    delete limits.max_spice;
    limits.min_spice = 4;
  }
  if (/\bjain\b/i.test(text)) limits.diet = 'jain';
  else if (limits.diet !== 'jain' && /\b(?:vegetarian|veg|shakahari)\b/i.test(text)
    && !/\bnon[ -]?(?:vegetarian|veg)\b/i.test(text)) limits.diet = 'veg';

  const excluded = [
    ...[...text.matchAll(excludedList)].map(match => match[1]),
    ...[...text.matchAll(hinglishExcluded)].map(match => match[1]),
  ].join(', ');
  const extra = Object.entries(allergenLabels).filter(([, pattern]) =>
    new RegExp(`\\b${pattern}\\b`, 'i').test(excluded)
    || new RegExp(`\\b${pattern}[ -]+(?:free|allergy)\\b`, 'i').test(text)).map(([name]) => name);
  if (extra.length) limits.exclude_allergens = [...new Set([...(limits.exclude_allergens ?? []), ...extra])];
  return limits;
}

export function guardedArgs(name, args, limits) {
  const { max_total, ...filters } = limits;
  const constrained = { ...args, ...filters };
  if (filters.exclude_allergens) {
    constrained.exclude_allergens = [...new Set([
      ...(Array.isArray(args.exclude_allergens) ? args.exclude_allergens : []), ...filters.exclude_allergens,
    ])];
  }
  if (filters.diet === 'veg' && args.diet === 'jain') constrained.diet = 'jain';
  if (filters.max_eta && args.max_eta > 0) constrained.max_eta = Math.min(filters.max_eta, args.max_eta);
  if (filters.min_spice !== undefined) constrained.min_spice = Math.max(filters.min_spice, args.min_spice ?? 0);
  if (filters.max_spice !== undefined) constrained.max_spice = Math.min(filters.max_spice, args.max_spice ?? 5);
  if (name === 'add_to_cart' && max_total !== undefined) {
    constrained.max_total = Math.min(max_total, args.max_total ?? Infinity);
  }
  if (name !== 'add_to_cart' && max_total !== undefined) {
    constrained.max_price = Math.min(max_total, args.max_price ?? Infinity);
  }
  return constrained;
}

export function previewIssue(preview, limits) {
  if (limits.max_total !== undefined && preview.total > limits.max_total) return 'The cart exceeds your requested budget.';
  if (limits.max_eta !== undefined && preview.eta_minutes > limits.max_eta) return 'The cart exceeds your requested delivery time.';
  if (preview.items.some(item => dishRestriction(item, { diet: limits.diet, allergens: limits.exclude_allergens ?? [] }))) {
    return 'The cart conflicts with your requested diet or allergen restrictions.';
  }
  if (preview.items.some(item => item.spice_level < (limits.min_spice ?? 0) || item.spice_level > (limits.max_spice ?? 5))) {
    return 'The cart does not meet your requested spice level.';
  }
  return null;
}
