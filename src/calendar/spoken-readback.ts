import type { AppointmentProposal } from "./booking-proposal.js";
import { SCHEDULING_TIMEZONE } from "./policy.js";

export type ReadbackField = keyof Omit<AppointmentProposal, "proposalId" | "callId">;

interface FieldPattern {
  readonly field: ReadbackField;
  readonly pattern: RegExp;
  readonly accepts?: (text: string) => boolean;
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
const PHONE_PATTERN = String.raw`(?:\+\s*|plus[\s\p{Pd}]+)?${PHONE_PART}(?:[\s,.()\p{Pd}]+${PHONE_PART})*`;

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
  const timezone = "Eastern Time";
  const sentence = `${proposal.callerName}, ${callback.spoken}, ${date}, ${start.spoken} to ${end.spoken} ${timezone}`;
  const fields: FieldPattern[] = [
    fieldPattern("callerName", textPattern(proposal.callerName)),
    fieldPattern("callbackNumber", PHONE_PATTERN, callback.accepts),
    fieldPattern("date", `${weekday}${FIELD_SPACE}${month}${WORD_SPACE}${dayPattern(day)}${yearPattern(year, includeYear)}`),
    fieldPattern("startTime", start.pattern),
    fieldPattern("endTime", end.pattern),
    fieldPattern("timezone", `Eastern(?:${WORD_SPACE}Time)?`),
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
  const parts = text.split(/[\s\p{P}]+/u).filter(Boolean);
  return parts.length ? parts.map(escapePattern).join(FIELD_SPACE) : "(?!)";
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
  const nextTime = `\\s*${meridiemPattern("[ap]")}`;
  const compoundDay = day === 20 || day === 30
    ? `(?!${WORD_SPACE}(?:${unitOrdinal}|${units}(?!${nextTime})))`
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
  if (required) return `${FIELD_SPACE}${expected}`;

  // An omitted year is valid. An explicitly spoken different year is not.
  const decades = TENS.filter(Boolean).join("|");
  const decadesOrTeens = [...SMALL_NUMBERS.slice(10), ...TENS.filter(Boolean)].join("|");
  const pair = `(?:[0-9]{2}|(?:${decades})(?:${WORD_SPACE}(?:${DIGITS.slice(1).join("|")}))?|${decadesOrTeens})`;
  const anyYear = `(?:[0-9]{4}|(?:${DIGITS.slice(1).join("|")}|[1-9])${WORD_SPACE}thousand|${pair}${WORD_SPACE}(?:${pair}|hundred|(?:oh|zero)${WORD_SPACE}(?:${DIGIT_WORDS.join("|")}|[0-9])))${FIELD_END}`;
  return `(?:${FIELD_SPACE}${expected}|(?!${FIELD_SPACE}${anyYear}(?!${WORD_SPACE}${meridiemPattern("[ap]")})))`;
}

function meridiemPattern(half: string): string {
  return String.raw`${half}[.\s]*m${FIELD_END}`;
}

function timeReadback(time: string): { spoken: string; pattern: string } {
  const hour24 = Number(time.slice(0, 2));
  const hour = hour24 % 12 || 12;
  const minute = Number(time.slice(3));
  const meridiem = hour24 < 12 ? "AM" : "PM";
  const spoken = `${cardinal(hour)}${minute ? ` ${cardinal(minute)}` : ""} ${meridiem}`;
  const separator = `(?:\\s*:\\s*|${WORD_SPACE})`;
  const minutes = minute === 0
    ? `(?:${separator}(?:00|0|zero(?:${WORD_SPACE}zero)?)|${WORD_SPACE}o[’'\\s]*clock)?`
    : `${separator}${numberPattern(minute)}`;
  const hourDigits = `${hour < 10 ? "0?" : ""}${hour}`;
  const pattern = `(?:${hourDigits}|${cardinal(hour)})${minutes}\\s*${meridiemPattern(meridiem === "AM" ? "a" : "p")}`;
  return { spoken, pattern };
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
