import type { AppointmentProposal } from "./booking-proposal.js";
import { SCHEDULING_TIMEZONE } from "./policy.js";

export type ReadbackField = keyof Omit<AppointmentProposal, "proposalId" | "callId">;

interface FieldPattern {
  readonly field: ReadbackField;
  readonly pattern: RegExp;
  readonly accepts?: (text: string, before: string, after: string) => boolean;
}

const DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const SMALL_NUMBERS = [
  ...DIGITS, "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const ORDINALS = [
  "", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth",
  "tenth", "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth",
  "seventeenth", "eighteenth", "nineteenth", "twentieth", "twenty-first", "twenty-second",
  "twenty-third", "twenty-fourth", "twenty-fifth", "twenty-sixth", "twenty-seventh",
  "twenty-eighth", "twenty-ninth", "thirtieth", "thirty-first",
];
const EASTERN_YEAR = new Intl.DateTimeFormat("en-US", { timeZone: SCHEDULING_TIMEZONE, year: "numeric" });
const WEEKDAY_AND_MONTH = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long", month: "long" });

// Match against the original transcript so each field keeps its UTF-16 span.
const FIELD_CHARACTER = String.raw`[\p{L}\p{N}\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}_]`;
const FIELD_START = `(?<!${FIELD_CHARACTER})`;
const FIELD_END = `(?!${FIELD_CHARACTER})`;
const WORD_SPACE = String.raw`[\s\p{Pd}]+`;
const FIELD_SPACE = String.raw`[\s\p{P}]+`;
const DIGIT_WORDS = [...DIGITS, "oh"];
const PHONE_PART = `(?:[0-9]+|${DIGIT_WORDS.join("|")})${FIELD_END}`;
// A period followed by whitespace ends the number. An inline period groups digits.
const PHONE_GROUP = String.raw`(?:[\s,()\p{Pd}]+|\.(?=\S))`;
const PHONE_PATTERN = String.raw`(?:\+\s*|plus[\s\p{Pd}]+)?${PHONE_PART}(?:${PHONE_GROUP}${PHONE_PART})*`;

const TENS_WORDS = TENS.filter(Boolean).join("|");
const UNIT_WORDS = DIGITS.slice(1).join("|");
const CARDINAL_PATTERN = `(?:[0-9]+|(?:${TENS_WORDS})(?:${WORD_SPACE}(?:${UNIT_WORDS}))?|${SMALL_NUMBERS.join("|")})`;
const HOUR_MINUTE_SEPARATOR = `(?:\\s*:\\s*|${WORD_SPACE})`;
const OCLOCK = String.raw`o[’'\s]*clock`;
const ZERO_MINUTES = `zero${WORD_SPACE}zero`;
const CLOCK_PATTERN = `${CARDINAL_PATTERN}(?:${HOUR_MINUTE_SEPARATOR}(?:${ZERO_MINUTES}|${CARDINAL_PATTERN})|${WORD_SPACE}${OCLOCK})?\\s*${meridiemPattern("[ap]")}`;
const RANGE_CONNECTOR = String.raw`\.?\s*(?:(?:to|through|until)\s+|[–—]\s*)`;
const PRECEDING_RANGE_START = new RegExp(`${FIELD_START}${CLOCK_PATTERN}${RANGE_CONNECTOR}$`, "iu");
const FOLLOWING_RANGE_END = new RegExp(`^${RANGE_CONNECTOR}${CLOCK_PATTERN}`, "iu");
const TIMEZONE_PATTERN = `Eastern(?:${WORD_SPACE}Time|${WORD_SPACE}(?:[a-z]+${WORD_SPACE}){1,3}Time)?`;
const EASTERN = new RegExp(`^Eastern(?:${WORD_SPACE}Time)?$`, "iu");

export function prepareSpokenReadback(proposal: AppointmentProposal, referenceTime: Date) {
  const year = Number(proposal.date.slice(0, 4));
  const day = Number(proposal.date.slice(8));
  const dateParts = WEEKDAY_AND_MONTH.formatToParts(new Date(`${proposal.date}T12:00:00Z`));
  const weekday = dateParts.find((part) => part.type === "weekday")?.value ?? "";
  const month = dateParts.find((part) => part.type === "month")?.value ?? "";
  const includeYear = String(year) !== EASTERN_YEAR.format(referenceTime);
  const callback = callbackReadback(proposal.callbackNumber);
  const start = timeReadback(proposal.startTime);
  const end = timeReadback(proposal.endTime);
  const date = `${weekday}, ${month} ${ORDINALS[day]}${includeYear ? `, ${spokenYear(year)}` : ""}`;
  const spokenDay = dayPattern(day);
  const monthFirst = `${month}${WORD_SPACE}(?:the${WORD_SPACE})?${spokenDay}`;
  const dayFirst = `(?:the${WORD_SPACE})?${spokenDay}${WORD_SPACE}of${WORD_SPACE}${month}${FIELD_END}`;
  const datePattern = `${weekday}${FIELD_SPACE}(?:${monthFirst}|${dayFirst})${yearPattern(year, includeYear)}`;
  const timezone = "Eastern Time";
  const sentence = `${proposal.callerName}, callback number ${callback.spoken}, ${date}, ${start.spoken} to ${end.spoken} ${timezone}`;
  const fields: FieldPattern[] = [
    fieldPattern("callerName", textPattern(proposal.callerName)),
    fieldPattern("callbackNumber", PHONE_PATTERN, callback.accepts),
    fieldPattern("date", datePattern),
    fieldPattern("startTime", CLOCK_PATTERN, (text, before) => start.pattern.test(text) && !PRECEDING_RANGE_START.test(before)),
    fieldPattern("endTime", CLOCK_PATTERN, (text, _before, after) => end.pattern.test(text) && !FOLLOWING_RANGE_END.test(after)),
    fieldPattern("timezone", TIMEZONE_PATTERN, (text) => EASTERN.test(text)),
  ];
  if (proposal.purpose) {
    fields.push(fieldPattern("purpose", textPattern(proposal.purpose)));
  }
  return { sentence: proposal.purpose ? `${sentence}. Purpose: ${proposal.purpose}` : sentence, fields };
}

function fieldPattern(field: ReadbackField, source: string, accepts?: FieldPattern["accepts"]): FieldPattern {
  return { field, pattern: new RegExp(`${FIELD_START}(?:${source})${FIELD_END}`, "giu"), accepts };
}

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textPattern(text: string): string {
  const words = text.match(/(?:[^\s\p{P}]|['’])+/gu) ?? [];
  const patterns = words.map((word) => word.split(/['’]+/u)
    .filter(Boolean)
    .map((part) => Array.from(part, escapePattern).join("['’]?"))
    .join(`(?:${FIELD_SPACE})?`)).filter(Boolean);
  return patterns.length ? patterns.join(FIELD_SPACE) : "(?!)";
}

function cardinal(number: number): string {
  if (number < 20) return SMALL_NUMBERS[number] ?? "";
  const remainder = number % 10;
  const tens = TENS[Math.floor(number / 10)];
  return remainder ? `${tens}-${DIGITS[remainder]}` : `${tens}`;
}

function numberPattern(number: number): string {
  return `(?:${number}|${cardinal(number).replace("-", WORD_SPACE)})`;
}

function dayPattern(day: number): string {
  const ordinal = ORDINALS[day] ?? "";
  const suffix = ordinal.slice(-2);
  const digits = `${day < 10 ? "0?" : ""}${day}(?:${suffix})?`;
  const dayWords = cardinal(day).replace("-", WORD_SPACE);
  const units = `(?:[1-9]|${DIGITS.slice(1).join("|")})${FIELD_END}`;
  const unitOrdinal = `(?:${ORDINALS.slice(1, 10).join("|")})${FIELD_END}`;
  // "thirty-one" is the 31st even when AM/PM follows immediately. A comma
  // still leaves "thirty, one PM" as the 30th at 1:00.
  const compoundDay = day === 20 || day === 30
    ? `(?!${WORD_SPACE}(?:${unitOrdinal}|${units}))`
    : "";
  return `(?:${digits}|${ordinal.replace("-", WORD_SPACE)}|${dayWords}${compoundDay})${FIELD_END}`;
}

function spokenYear(year: number): string {
  const century = Math.floor(year / 100);
  const remainder = year % 100;
  if (year >= 2000 && year < 2010) {
    return remainder ? `two thousand ${cardinal(remainder)}` : "two thousand";
  }
  if (remainder === 0) return `${cardinal(century)} hundred`;
  if (remainder < 10) return `${cardinal(century)} oh ${cardinal(remainder)}`;
  return `${cardinal(century)} ${cardinal(remainder)}`;
}

function yearPattern(year: number, required: boolean): string {
  const remainder = year % 100;
  const thousand = Math.floor(year / 1000);
  const withinThousand = year % 1000;
  const hundreds = Math.floor(withinThousand / 100);
  const thousandWords = [numberPattern(thousand), "thousand"];
  if (hundreds) thousandWords.push(numberPattern(hundreds), "hundred");
  if (remainder) thousandWords.push(numberPattern(remainder));
  const century = numberPattern(Math.floor(year / 100));
  const centuryWords = remainder === 0 ? "hundred" : remainder < 10
    ? `(?:0${remainder}|(?:oh|zero)${WORD_SPACE}${numberPattern(remainder)})`
    : numberPattern(remainder);
  const expected = `(?:${year}|${century}${WORD_SPACE}${centuryWords}|${thousandWords.join(WORD_SPACE)})${FIELD_END}`;
  const yearPrefix = `${FIELD_SPACE}(?:(?:of|in)${WORD_SPACE})?`;
  if (required) return `${yearPrefix}${expected}`;

  // An omitted year is valid. An explicitly spoken different year is not.
  const teens = SMALL_NUMBERS.slice(10).join("|");
  const pair = `(?:[0-9]{2}|(?:${TENS_WORDS})(?:${WORD_SPACE}(?:${UNIT_WORDS}))?|${teens})`;
  const anyYear = `(?:[0-9]{4}|(?:${DIGITS.slice(1).join("|")}|[1-9])${WORD_SPACE}thousand|${pair}${WORD_SPACE}(?:${pair}|hundred|(?:oh|zero)${WORD_SPACE}(?:${DIGIT_WORDS.join("|")}|[0-9])))${FIELD_END}`;
  // "year 2027" and "and twenty twenty-seven" are still a different year.
  const yearIntro = `${FIELD_SPACE}(?:[A-Za-z]+${WORD_SPACE}){0,4}`;
  return `(?:${yearPrefix}${expected}|(?!${yearIntro}${anyYear}(?!${WORD_SPACE}${meridiemPattern("[ap]")})))`;
}

function meridiemPattern(half: string): string {
  return String.raw`${half}[.\s]*m${FIELD_END}`;
}

function timeReadback(time: string): { spoken: string; pattern: RegExp } {
  const hour24 = Number(time.slice(0, 2));
  const hour = hour24 % 12 || 12;
  const minute = Number(time.slice(3));
  const meridiem = hour24 < 12 ? "AM" : "PM";
  const spoken = `${cardinal(hour)}${minute ? ` ${cardinal(minute)}` : ""} ${meridiem}`;
  const minutes = minute === 0
    ? `(?:${HOUR_MINUTE_SEPARATOR}(?:00|0|zero|${ZERO_MINUTES})|${WORD_SPACE}${OCLOCK})?`
    : `${HOUR_MINUTE_SEPARATOR}${numberPattern(minute)}`;
  const hourDigits = `${hour < 10 ? "0?" : ""}${hour}`;
  const pattern = `(?:${hourDigits}|${cardinal(hour)})${minutes}\\s*${meridiemPattern(meridiem === "AM" ? "a" : "p")}`;
  return { spoken, pattern: new RegExp(`^${pattern}$`, "iu") };
}

function callbackReadback(e164: string) {
  const national = e164.match(/^\+1([0-9]{3})([0-9]{3})([0-9]{4})$/);
  const digits = e164.slice(1);
  const spoken = national ? national.slice(1).join("-") : `plus ${[...digits].map((digit) => DIGITS[Number(digit)]).join(" ")}`;
  return {
    spoken,
    accepts(text: string): boolean {
      const parts = text.toLowerCase().match(/[0-9]+|[a-z]+/g) ?? [];
      const received = parts.filter((part) => part !== "plus").map((part) => {
        const digit = DIGIT_WORDS.indexOf(part);
        return digit === -1 ? part : String(digit % 10);
      }).join("");
      return received === digits || Boolean(national && !/^(?:\+|plus)/i.test(text) && received === digits.slice(1));
    },
  };
}
