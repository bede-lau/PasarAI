const latinNumbers = new Map([
  ...[
    ["zero", "kosong"], ["one", "satu"], ["two", "dua"], ["three", "tiga"],
    ["four", "empat"], ["five", "lima"], ["six", "enam"], ["seven", "tujuh"],
    ["eight", "lapan"], ["nine", "sembilan"], ["ten", "sepuluh"],
    ["eleven", "sebelas"], ["twelve"], ["thirteen"], ["fourteen"],
    ["fifteen"], ["sixteen"], ["seventeen"], ["eighteen"], ["nineteen"],
  ].flatMap((words, value) => words.map((word) => [word, value])),
  ...["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
    .map((word, index) => [word, 20 + index * 10]),
  ["belas", 10], ["puluh", 10], ["hundred", 100], ["ratus", 100],
  ["thousand", 1000], ["ribu", 1000], ["seratus", 100], ["seribu", 1000],
]);
const latinMultipliers = new Set(["puluh", "hundred", "ratus", "thousand", "ribu"]);
const pointWords = new Set(["point", "decimal", "perpuluhan", "koma"]);
const hanDigits = new Map([
  ["零", 0], ["〇", 0], ["一", 1], ["二", 2], ["两", 2], ["兩", 2],
  ["三", 3], ["四", 4], ["五", 5], ["六", 6], ["七", 7], ["八", 8], ["九", 9],
]);
const hanMultipliers = new Map([["十", 10], ["百", 100], ["千", 1000], ["万", 10000], ["萬", 10000]]);
const groupedDigits = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u;

function hanNumber(raw) {
  const [integer, fraction] = raw.split(/[点點]/u);
  if ([...integer].every((digit) => hanDigits.has(digit))) {
    const a = [...integer].map((digit) => hanDigits.get(digit)).join("");
    const b = fraction ? `.${[...fraction].map((digit) => hanDigits.get(digit)).join("")}` : "";
    return Number(a + b);
  }
  let total = 0;
  let section = 0;
  let pending = null;
  for (const character of integer) {
    if (hanDigits.has(character)) {
      pending = hanDigits.get(character);
      continue;
    }
    const multiplier = hanMultipliers.get(character);
    if (multiplier === 10000) {
      total += (section + (pending ?? (section ? 0 : 1))) * multiplier;
      section = 0;
    } else {
      section += (pending ?? 1) * multiplier;
    }
    pending = null;
  }
  const decimal = fraction ? Number(`0.${[...fraction].map((digit) => hanDigits.get(digit)).join("")}`) : 0;
  return total + section + (pending ?? 0) + decimal;
}

function latinNumber(terms) {
  let total = 0;
  let pending = 0;
  let fraction = "";
  let decimal = false;
  for (const term of terms) {
    if (pointWords.has(term)) {
      decimal = true;
      continue;
    }
    const value = latinNumbers.get(term) ?? Number(term);
    if (decimal) {
      if (value > 9 || !Number.isInteger(value)) return NaN;
      fraction += String(value);
    } else if (latinMultipliers.has(term)) {
      pending = (pending || 1) * value;
      if (value >= 1000) {
        total += pending;
        pending = 0;
      }
    } else {
      pending += value;
    }
  }
  return total + pending + (fraction ? Number(`0.${fraction}`) : 0);
}

export function statedTelegramNumbers(text) {
  const normalized = text.normalize("NFKC").toLowerCase();
  const result = new Set();
  const numbers = [];
  let current = null;
  function store(end) {
    if (!current) return;
    const value = latinNumber(current.terms);
    if (Number.isFinite(value)) numbers.push({ start: current.start, end, value });
    if (current.terms.length === 2) {
      const [whole, cents] = current.terms.map((term) => latinNumbers.get(term));
      if (whole >= 1 && whole <= 19 && cents >= 20 && cents <= 90 && cents % 10 === 0
        && current.terms[1] !== "puluh") result.add(whole + cents / 100);
    }
    current = null;
  }
  let previousEnd = 0;
  const tokens = /-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?|[a-z]+|[零〇一二两兩三四五六七八九十百千万萬]+(?:[点點][零〇一二两兩三四五六七八九]+)?/gu;
  for (const match of normalized.matchAll(tokens)) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    const token = groupedDigits.test(raw) ? raw.replaceAll(",", "") : raw;
    const han = /^[\p{Script=Han}]/u.test(token);
    const numeric = /^-?\d/u.test(token);
    const join = current && /^[\s-]+$/u.test(normalized.slice(previousEnd, start));
    if (han || (!latinNumbers.has(token) && !pointWords.has(token) && !numeric) || !join) store(previousEnd);
    if (han) {
      numbers.push({ start, end, value: hanNumber(token) });
    } else if (latinNumbers.has(token) || (current && pointWords.has(token)) || numeric) {
      if (current && numeric && !current.terms.some((term) => pointWords.has(term))) store(previousEnd);
      current ??= { start, terms: [] };
      current.terms.push(token);
    }
    previousEnd = end;
  }
  store(previousEnd);
  for (let index = 0; index < numbers.length; index += 1) {
    const first = numbers[index];
    result.add(first.value);
    const second = numbers[index + 1];
    if (!second || !Number.isInteger(first.value) || !Number.isInteger(second.value)
      || first.value < 0 || second.value < 0 || second.value > 99) continue;
    const between = normalized.slice(first.end, second.start).trim();
    const after = normalized.slice(second.end);
    if (/^(?:ringgit(?:\s+and)?|令吉|林吉特|马币|馬幣|块|塊)$/u.test(between)
      && /^(?:\s*(?:sen|cents?|each)\b|\s*[仙分]|[\s.,!?。！？]*$)/u.test(after)) {
      result.add(first.value + second.value / 100);
    }
  }
  return result;
}
