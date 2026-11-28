import { HttpError } from "../security/errors";
import { clean } from "../security/validate";
import type { OutlinePreviousChapter } from "./requests";

export interface Exercise { question: string; hint: string; sampleAnswer: string }
export interface QuizItem { question: string; options: string[]; correctIndex: number; explanation: string }
export interface LessonContent {
  intro: string; objectives: string[]; explanation: string; examples: string[]; notes: string[];
  exercises: Exercise[]; quiz: QuizItem[]; summary: string;
}
export interface Outline { chapters: { title: string; lessons: string[] }[] }
export interface CheckResult { verdict: "correct" | "partial" | "incorrect"; feedback: string }

const bad = () => new HttpError(502, "ai_bad_output");

/** AI output is untrusted: pull out one JSON object, then validate every field below. */
export function extractJson(text: string): unknown {
  const t = text.replace(/```(?:json)?/gi, "");
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) throw bad();
  try { return JSON.parse(t.slice(a, b + 1)); } catch { throw bad(); }
}

const text = (v: unknown, max: number): string => {
  const s = Array.isArray(v) ? v.filter(x => typeof x === "string").join("\n\n") : v;
  return typeof s === "string" ? clean(s).slice(0, max) : "";
};
const list = (v: unknown, maxItems: number, maxLen: number): string[] =>
  Array.isArray(v) ? v.map(x => text(x, maxLen)).filter(Boolean).slice(0, maxItems) : [];
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function validateOutline(raw: unknown, level: "beginner" | "intermediate" | "advanced" = "beginner", chapterCount?: number, previousChapters: OutlinePreviousChapter[] = []): Outline {
  const expected = {
    beginner: { chapters: 5, lessons: 25 },
    intermediate: { chapters: 10, lessons: 50 },
    advanced: { chapters: 20, lessons: 100 }
  }[level];
  const expectedChapters = chapterCount ?? expected.chapters;
  if (!Number.isInteger(expectedChapters) || expectedChapters < 1 || expectedChapters > expected.chapters || !isObj(raw) || !Array.isArray(raw.chapters) || raw.chapters.length !== expectedChapters) {
    throw new HttpError(502, "ai_outline_incomplete");
  }
  const normalizeTitle = (value: string) => value
    .normalize("NFKC")
    .toLocaleLowerCase("fa")
    .replace(/[\u200c\u200d\s\u0640]/g, "")
    .replace(/[\p{P}\p{S}]/gu, "");
  const chapterTitles = new Set<string>(previousChapters.map(chapter => normalizeTitle(chapter.title)));
  const chapters = raw.chapters.map(c => {
    if (!isObj(c)) throw new HttpError(502, "ai_outline_incomplete");
    const title = text(c.title, 150);
    const lessons = list(c.lessons, 5, 150);
    if (!title || !Array.isArray(c.lessons) || c.lessons.length !== 5 || lessons.length !== 5) {
      throw new HttpError(502, "ai_outline_incomplete");
    }
    const chapterKey = normalizeTitle(title);
    if (!chapterKey || chapterTitles.has(chapterKey)) throw new HttpError(502, "ai_outline_incomplete");
    chapterTitles.add(chapterKey);
    return { title, lessons };
  });
  const totalLessons = chapters.reduce((sum, chapter) => sum + chapter.lessons.length, 0);
  if (totalLessons !== expectedChapters * 5) throw new HttpError(502, "ai_outline_incomplete");
  return { chapters };
}

const LESSON_QUALITY = {
  // Keep a meaningful quality floor without rejecting useful lessons because one
  // generated section is slightly shorter than a model-specific target.
  beginner: { explanation: 900, intro: 25, summary: 40, objectives: 2, examples: 1, notes: 1, exercises: 1, quiz: 2 },
  intermediate: { explanation: 1600, intro: 35, summary: 55, objectives: 2, examples: 1, notes: 1, exercises: 1, quiz: 2 },
  advanced: { explanation: 1200, intro: 25, summary: 40, objectives: 2, examples: 1, notes: 1, exercises: 1, quiz: 2 }
} as const;

function normalizeLesson(raw: Record<string, unknown>): LessonContent {
  const exercises = (Array.isArray(raw.exercises) ? raw.exercises : []).slice(0, 6).map(e => isObj(e)
    ? { question: text(e.question, 1600), hint: text(e.hint, 1000), sampleAnswer: text(e.sampleAnswer, 5000) } : null)
    .filter((e): e is Exercise => !!e && !!e.question && !!e.sampleAnswer);
  const quiz = (Array.isArray(raw.quiz) ? raw.quiz : []).slice(0, 8).map(q => {
    if (!isObj(q)) return null;
    const options = list(q.options, 4, 500);
    const idx = Number(q.correctIndex);
    if (!Array.isArray(q.options) || q.options.length !== 4 || options.length !== 4 || !Number.isInteger(idx) || idx < 0 || idx >= options.length) return null;
    return { question: text(q.question, 900), options, correctIndex: idx, explanation: text(q.explanation, 1400) };
  }).filter((q): q is QuizItem => !!q && !!q.question && !!q.explanation);

  return {
    intro: text(raw.intro, 5000), objectives: list(raw.objectives, 8, 500), explanation: text(raw.explanation, 50000),
    examples: list(raw.examples, 6, 3500), notes: list(raw.notes, 8, 1200), exercises, quiz, summary: text(raw.summary, 3000)
  };
}

function qualityIssuesForLesson(lesson: LessonContent, level: "beginner" | "intermediate" | "advanced"): string[] {
  const q = LESSON_QUALITY[level];
  const issues: string[] = [];
  if (lesson.explanation.length < q.explanation) issues.push(`توضیح اصلی ${lesson.explanation.length} حرف است و حداقل ${q.explanation} حرف لازم دارد`);
  if (lesson.intro.length < q.intro) issues.push("مقدمه کوتاه یا خالی است");
  if (lesson.summary.length < q.summary) issues.push("جمع‌بندی کوتاه یا خالی است");
  if (lesson.objectives.length < q.objectives) issues.push(`تعداد هدف‌ها ${lesson.objectives.length} است؛ حداقل ${q.objectives} هدف لازم است`);
  if (lesson.examples.length < q.examples) issues.push(`تعداد مثال‌ها ${lesson.examples.length} است؛ حداقل ${q.examples} مثال لازم است`);
  if (lesson.notes.length < q.notes) issues.push(`تعداد نکته‌ها ${lesson.notes.length} است؛ حداقل ${q.notes} نکته لازم است`);
  if (lesson.exercises.length < q.exercises) issues.push(`تعداد تمرین‌ها ${lesson.exercises.length} است؛ حداقل ${q.exercises} تمرین لازم است`);
  if (lesson.quiz.length < q.quiz) issues.push(`تعداد پرسش‌های آزمون ${lesson.quiz.length} است؛ حداقل ${q.quiz} پرسش لازم است`);
  return issues;
}

/** Describes the exact missing quality elements so a repair request can target them. */
export function lessonQualityIssues(raw: unknown, level: "beginner" | "intermediate" | "advanced" = "beginner"): string[] {
  if (!isObj(raw)) return ["خروجی باید یک شیء JSON معتبر باشد"];
  return qualityIssuesForLesson(normalizeLesson(raw), level);
}

export function validateLesson(raw: unknown, _level: "beginner" | "intermediate" | "advanced" = "beginner"): LessonContent {
  if (!isObj(raw)) throw bad();
  const lesson = normalizeLesson(raw);
  // Do not reject a useful lesson for being shorter than a level-specific quota.
  // Structural safety and a non-empty teaching section are the only hard floor.
  if (!lesson.explanation.trim()) throw bad();
  return lesson;
}

export type LessonPartNumber = 1 | 2 | 3;

export function validateLessonPart(raw: unknown, part: LessonPartNumber): Record<string, unknown> {
  if (!isObj(raw)) throw bad();
  if (!text(raw.explanation, 50000).trim()) throw bad();
  if (part === 1 && (!text(raw.intro, 5000).trim() || list(raw.objectives, 8, 500).length === 0)) throw bad();
  if (part === 2 && list(raw.examples, 6, 3500).length === 0) throw bad();
  if (part === 3 && !text(raw.summary, 3000).trim()) throw bad();
  return raw;
}

export function assembleLessonParts(
  parts: unknown[],
  level: "beginner" | "intermediate" | "advanced"
): LessonContent {
  if (!Array.isArray(parts) || parts.length !== 3) throw bad();
  const first = validateLessonPart(parts[0], 1);
  const second = validateLessonPart(parts[1], 2);
  const third = validateLessonPart(parts[2], 3);
  const explanations = [
    ["بخش اول ـ مبانی و سازوکار", text(first.explanation, 50000)],
    ["بخش دوم ـ کاربردها و مثال‌ها", text(second.explanation, 50000)],
    ["بخش سوم ـ تحلیل و جمع‌بندی", text(third.explanation, 50000)]
  ].filter(([, value]) => !!value);
  const combined = {
    intro: first.intro,
    objectives: first.objectives,
    explanation: explanations.map(([heading, value]) => `${heading}\n\n${value}`).join("\n\n"),
    examples: second.examples,
    notes: second.notes,
    exercises: third.exercises,
    quiz: third.quiz,
    summary: third.summary
  };
  return validateLesson(combined, level);
}

export function validateCheck(raw: unknown): CheckResult {
  if (!isObj(raw)) throw bad();
  const v = raw.verdict;
  if (v !== "correct" && v !== "partial" && v !== "incorrect") throw bad();
  const feedback = text(raw.feedback, 2000);
  if (!feedback) throw bad();
  return { verdict: v, feedback };
}

export const validateChatReply = (t: string): string => {
  const s = clean(t).slice(0, 8000);
  if (!s) throw bad();
  return s;
};
