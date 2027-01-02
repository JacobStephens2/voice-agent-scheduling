/**
 * Compares what the agent said aloud with facts written as text. A speech
 * transcript may hold "$1,055", "one thousand fifty-five dollars" or "ten
 * fifty-five", and "May 12" or "May twelfth"; all count as the same fact.
 */
const SMALL: Readonly<Record<string, number>> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19,
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9,
  tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15,
  sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19,
};
const TENS: Readonly<Record<string, number>> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  twentieth: 20, thirtieth: 30,
};

const MONTHS = new Set([
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october",
  "november", "december",
]);
const ORDINAL = /(st|nd|rd|th)$/;
const STOP = /^[.,;:!?]$/;

interface Token {
  readonly text: string;
  readonly value?: number;
  /** Said with a dollar sign, "dollars", or "a student". */
  readonly money?: boolean;
  /** Follows punctuation, so it starts a new number. */
  readonly apart?: boolean;
  /** "oh five" */
  readonly leadingZero?: boolean;
}

function numberWord(word: string | undefined): boolean {
  return word !== undefined && (word in SMALL || word in TENS || word === "hundred" || word === "thousand");
}

/** Reads one spoken number starting at `from`. "ten fifty-five" is two numbers. */
function readNumber(words: readonly string[], from: number): { value: number; next: number } | undefined {
  let total = 0;
  let group = 0;
  let last: "none" | "small" | "tens" | "hundred" | "thousand" = "none";
  let at = from;
  if (words[at] === "a" && (words[at + 1] === "hundred" || words[at + 1] === "thousand")) {
    group = 1;
    last = "small";
    at += 1;
  }
  for (; at < words.length; at += 1) {
    const word = words[at]!;
    const afterScale = last === "hundred" || last === "thousand";
    if (word === "and" && afterScale && numberWord(words[at + 1])) continue;
    // "one thousand, fifty-five"
    if (word === "," && last === "thousand" && numberWord(words[at + 1])) continue;
    if (word in SMALL) {
      const value = SMALL[word]!;
      if (last === "small" || (last === "tens" && (value < 1 || value > 9))) break;
      group += value;
      last = "small";
    } else if (word in TENS) {
      if (last === "small" || last === "tens") break;
      group += TENS[word]!;
      last = "tens";
    } else if (word === "hundred" && (last === "small" || last === "tens") && group < 100) {
      group *= 100;
      last = "hundred";
    } else if (word === "thousand" && last !== "none" && last !== "thousand" && total === 0) {
      total = group * 1000;
      group = 0;
      last = "thousand";
    } else {
      break;
    }
    // "May twentieth three nights": an ordinal ends its number.
    if (ORDINAL.test(word) && word !== "thousand") {
      at += 1;
      break;
    }
  }
  return last === "none" ? undefined : { value: total + group, next: at };
}

function tokenize(text: string): Token[] {
  const words =
    text
      .toLowerCase()
      .replace(/\bd\.\s?c\.?/g, "dc ")
      .replace(/\bst\.?\s/g, "saint ")
      .replace(/['\u2019]/g, "")
      .replace(/(\d),(?=\d{3}\b)/g, "$1")
      .replace(/(\d)\.00\b/g, "$1")
      .replace(/(\d)(st|nd|rd|th)\b/g, "$1")
      .replace(/\$\s?(\d+(?:\.\d+)?)/g, " $1 dollars ")
      .match(/\d+(?:\.\d+)?|[a-z]+|[.,;:!?]/g) ?? [];
  const tokens: Token[] = [];
  let apart = false;
  for (let at = 0; at < words.length; ) {
    const word = words[at]!;
    if (STOP.test(word)) {
      apart = true;
      at += 1;
      continue;
    }
    const leadingZero = word === "oh" && (SMALL[words[at + 1] ?? ""] ?? 0) >= 1 && SMALL[words[at + 1]!]! <= 9;
    const from = leadingZero ? at + 1 : at;
    const number = /^\d/.test(word) ? { value: Number(word), next: at + 1 } : readNumber(words, from);
    if (number) {
      at = number.next;
      const dollars = words[at] === "dollars" || words[at] === "dollar";
      const perStudent = /^(a|per|each) student$/.test(`${words[at]} ${words[at + 1]}`) || words[at] === "each";
      if (dollars) at += 1;
      // "four each" is a count; no price here is under $100.
      const money = dollars || (perStudent && (number.value >= 100 || paired(tokens.at(-1), { ...number, text: "", apart, leadingZero }) !== undefined));
      tokens.push({ text: String(number.value), value: number.value, money, apart, leadingZero });
    } else {
      tokens.push({ text: word, apart });
      at += 1;
    }
    apart = false;
  }
  return dayAfterMonth(tokens);
}

/** Writes "May the twelfth" and "the twelfth of May" as "May 12". */
function dayAfterMonth(tokens: readonly Token[]): Token[] {
  const result: Token[] = [];
  for (let at = 0; at < tokens.length; at += 1) {
    const [token, second, third] = [tokens[at]!, tokens[at + 1], tokens[at + 2]];
    if (MONTHS.has(token.text) && second?.text === "the" && third?.value !== undefined) {
      result.push(token, third);
      at += 2;
    } else if (token.value !== undefined && second?.text === "of" && third && MONTHS.has(third.text)) {
      result.push(third, token);
      at += 2;
    } else {
      result.push(token);
    }
  }
  return result;
}

/** Number of spoken tokens that state `want` at `at`, or 0. */
function matches(said: readonly Token[], at: number, want: Token): number {
  const token = said[at];
  if (!token) return 0;
  if (want.value === undefined) return token.text === want.text ? 1 : 0;
  if (token.value === want.value && (!want.money || token.money)) return 1;
  const next = said[at + 1];
  return want.money && next?.money && paired(token, next) === want.value ? 2 : 0;
}

/** "ten fifty-five" for 1055, "seven thirty-five" for 735 and "seven oh five" for 705. */
function paired(first: Token | undefined, second: Token | undefined): number | undefined {
  if (first?.value === undefined || second?.value === undefined || first.money || second.apart) return undefined;
  const lowest = second.leadingZero ? 1 : 10;
  const fits = first.value >= 1 && first.value <= 99 && second.value >= lowest && second.value <= 99;
  return fits ? first.value * 100 + second.value : undefined;
}

/** Facts from `facts` that the speech does not state. */
export function missingFacts(speech: string, facts: readonly string[]): string[] {
  const said = tokenize(speech);
  return facts.filter((fact) => {
    const wanted = tokenize(fact);
    if (wanted.length === 0) return false;
    return !said.some((_, start) => {
      let at = start;
      for (const want of wanted) {
        const used = matches(said, at, want);
        if (used === 0) return false;
        at += used;
      }
      return true;
    });
  });
}

/** Dollar amounts in the speech. Each entry lists the readings that amount can have. */
export function spokenAmounts(speech: string): number[][] {
  const said = tokenize(speech);
  return said.flatMap((token, at) => {
    if (!token.money || token.value === undefined) return [];
    const pair = paired(said[at - 1], token);
    return [pair === undefined ? [token.value] : [token.value, pair]];
  });
}
