// AI Academy Worker. The browser talks only to this Worker; AI keys never leave it.
import type { Env, Task } from "./types";
import { HttpError } from "./security/errors";
import { tokenMatches } from "./security/auth";
import { resolveSession } from "./account/session";
import { allowRequest } from "./security/rateLimit";
import { readJsonBody } from "./security/validate";
import { handleAccountRoute } from "./account/routes";
import { getProvider, modelFor } from "./providers";
import { parseChat, parseCheck, parseLesson, parseOutline } from "./agents/requests";
import { chatMessages, checkMessages, lessonPartMessages, outlineMessages } from "./agents/prompts";
import { assembleLessonParts, extractJson, validateChatReply, validateCheck, validateLessonPart, validateOutline } from "./agents/schemas";

const MAX_BODY_BYTES = 128 * 1024;
// Stay below the default model's completion-token ceiling, including repair attempts.
const MAX_LESSON_OUTPUT_TOKENS = 15_000;
const TASKS: readonly Task[] = ["outline", "lesson", "chat", "check"];
const SETTINGS: Record<Task, { maxTokens: number; temperature: number }> = {
  outline: { maxTokens: 14000, temperature: 0.25 }, lesson: { maxTokens: 6500, temperature: 0.4 },
  chat: { maxTokens: 1200, temperature: 0.6 }, check: { maxTokens: 600, temperature: 0.2 }
};

const baseHeaders = (): Record<string, string> => ({
  "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer"
});

function cors(origin: string | null, env: Env): Record<string, string> {
  if (origin && origin === env.ALLOWED_ORIGIN) { // exact match only, never a wildcard
    return {
      "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Access-Token, Authorization, X-User-OpenRouter-Key", "Access-Control-Max-Age": "600", Vary: "Origin"
    };
  }
  return { Vary: "Origin" };
}

function json(data: unknown, status: number, extra: Record<string, string>): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...baseHeaders(), ...extra } });
}

async function runTask(task: Task, body: unknown, env: Env) {
  const model = modelFor(env, task);
  const outlineRequest = task === "outline" ? parseOutline(body) : null;
  const isLessonTask = task === "lesson";
  // Lesson responses get a larger time budget; quality repairs are handled below.
  const requestEnv: Env = task === "outline"
    ? { ...env, UPSTREAM_TIMEOUT_MS: "45000", UPSTREAM_MAX_ATTEMPTS: "1" }
    : isLessonTask
      ? { ...env, UPSTREAM_TIMEOUT_MS: "65000", UPSTREAM_MAX_ATTEMPTS: "1" }
      : env;
  const provider = getProvider(requestEnv);

  // Build lessons in three smaller completions so no single response has to
  // carry the entire lesson, JSON structure, examples and activities.
  if (task === "lesson") {
    const lesson = parseLesson(body);
    const partBudget = lesson.course.level === "advanced" ? 4200
      : lesson.course.level === "intermediate" ? 3200 : 2200;
    const parts: unknown[] = [];
    const previousParts: string[] = [];
    let lastModel = model;
    let lastFinishReason: string | null = null;
    const usage = { prompt: 0, completion: 0, total: 0 };
    let hasUsage = false;

    for (const part of [1, 2, 3] as const) {
      const messages = lessonPartMessages(
        lesson.course, lesson.chapterTitle, lesson.lessonTitle, lesson.instruction,
        lesson.progression, part, previousParts
      );
      let accepted: Record<string, unknown> | null = null;
      let lastDraft = "";
      for (let attempt = 0; attempt < 2 && !accepted; attempt++) {
        const requestMessages = attempt === 0 ? messages : [
          ...messages,
          { role: "assistant" as const, content: lastDraft.slice(0, 14000) },
          { role: "user" as const, content: `این بخش کامل یا JSON معتبر نبود. فقط بخش شماره ${part} را دوباره بنویس. همه کلیدهای الزامی همین بخش را برگردان، توضیح را روشن و کامل کن و از تکرار بخش‌های قبلی خودداری کن. پاسخ فقط JSON معتبر باشد.` }
        ];
        const maxTokens = attempt === 0 ? partBudget : Math.min(5200, Math.round(partBudget * 1.2));
        const result = await provider.complete({
          model, messages: requestMessages, maxTokens,
          temperature: attempt === 0 ? 0.35 : 0.2
        });
        lastDraft = result.text;
        lastModel = result.model || lastModel;
        lastFinishReason = result.finishReason ?? null;
        if (result.usage) {
          usage.prompt += result.usage.prompt;
          usage.completion += result.usage.completion;
          usage.total += result.usage.total;
          hasUsage = true;
        }
        try {
          if (result.finishReason === "length") throw new Error("truncated");
          accepted = validateLessonPart(extractJson(result.text), part);
        } catch {
          if (attempt === 1) throw new HttpError(502, result.finishReason === "length" ? "ai_output_truncated" : "ai_bad_output");
        }
      }
      if (!accepted) throw new HttpError(502, "ai_bad_output");
      parts.push(accepted);
      const explanation = typeof accepted.explanation === "string" ? accepted.explanation : "";
      previousParts.push(explanation.slice(0, 2400));
    }

    return {
      data: assembleLessonParts(parts, lesson.course.level),
      meta: { model: lastModel, finishReason: lastFinishReason, usage: hasUsage ? usage : null }
    };
  }

  const s = SETTINGS[task];
  let messages;
  let finish: (t: string) => unknown;
  if (task === "outline") {
    const { course, range, previousChapters } = outlineRequest!;
    const total = course.level === "advanced" ? 20 : course.level === "intermediate" ? 10 : 5;
    const batch = range ?? { start: 1, count: total };
    messages = outlineMessages(course, batch, previousChapters);
    finish = t => validateOutline(extractJson(t), course.level, batch.count, previousChapters);
  }
  else if (task === "check") {
    const r = parseCheck(body);
    messages = checkMessages(r.level, r.lessonTitle, r.question, r.learnerAnswer, r.sampleAnswer); finish = t => validateCheck(extractJson(t));
  } else {
    const r = parseChat(body);
    messages = chatMessages(r.level, r.context, r.messages); finish = t => ({ reply: validateChatReply(t) });
  }
  let res;
  if (task === "outline") {
    const { course, range, previousChapters } = outlineRequest!;
    const total = course.level === "advanced" ? 20 : course.level === "intermediate" ? 10 : 5;
    const batch = range ?? { start: 1, count: total };
    const maxTokens = batch.count * 1800;
    let lastResult: Awaited<ReturnType<typeof provider.complete>> | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const requestMessages = attempt === 0 ? messages : [
        ...messages,
        { role: "assistant" as const, content: lastResult?.text.slice(0, 12000) ?? "" },
        { role: "user" as const, content: `اصلاح خروجی: فقط فصل‌های شماره ${batch.start} تا ${batch.start + batch.count - 1} را برگردان. دقیقاً ${batch.count} فصل و برای هر فصل دقیقاً ۵ عنوان درس متمایز ارائه کن. هیچ عنوانی نباید با فصل‌ها یا درس‌های قبلی یکسان یا هم‌معنا باشد. عنوان‌های قبلی در پیام داده‌شده آمده‌اند؛ آن‌ها را تکرار نکن. فقط JSON معتبر.` }
      ];
      lastResult = await provider.complete({ model, messages: requestMessages, maxTokens, temperature: attempt ? 0.15 : 0.25 });
      try {
        if (lastResult.finishReason === "length") throw new HttpError(502, "ai_outline_incomplete");
        const parsed = extractJson(lastResult.text) as any;
        if (!parsed || !Array.isArray(parsed.chapters)) throw new HttpError(502, "ai_outline_incomplete");
        const segment = parsed.chapters.length === total
          ? parsed.chapters.slice(batch.start - 1, batch.start - 1 + batch.count)
          : parsed.chapters;
        const checked = validateOutline({ chapters: segment }, course.level, batch.count, previousChapters);
        return { data: checked, meta: { model: lastResult.model, finishReason: lastResult.finishReason ?? null, usage: lastResult.usage ?? null } };
      } catch (error) {
        if (attempt === 1) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(502, "ai_outline_incomplete");
        }
      }
    }
    throw new HttpError(502, "ai_outline_incomplete");
  }

  res = await provider.complete({ model, messages, maxTokens: s.maxTokens, temperature: s.temperature });
  return { data: finish(res.text), meta: { model: res.model, finishReason: res.finishReason ?? null, usage: res.usage ?? null } };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const headers = cors(request.headers.get("Origin"), env);
    const url = new URL(request.url);
    try {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...baseHeaders(), ...headers } });
      if (url.pathname === "/api/health" && request.method === "GET") return json({ ok: true, service: "ai-academy-api", version: "0.4.0" }, 200, headers);

      // Account registration, email verification, sessions and user-scoped sync use
      // per-user bearer sessions; they do not depend on the legacy shared AI token.
      const accountResponse = await handleAccountRoute(request, env, url.pathname);
      if (accountResponse) {
        const responseHeaders = new Headers(accountResponse.headers);
        for (const [key, value] of Object.entries(baseHeaders())) responseHeaders.set(key, value);
        for (const [key, value] of Object.entries(headers)) responseHeaders.set(key, value);
        return new Response(accountResponse.body, { status: accountResponse.status, statusText: accountResponse.statusText, headers: responseHeaders });
      }

      const limit = Number(env.RATE_LIMIT_PER_MINUTE) || 30;
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      if (!allowRequest("ai:" + ip, limit)) throw new HttpError(429, "rate_limited");

      // Account sessions are preferred; shared-token support remains for older builds.
      const authorization = request.headers.get("Authorization") ?? "";
      if (/^Bearer /i.test(authorization)) {
        if (!env.DB) throw new HttpError(503, "database_not_configured");
        const match = /^Bearer ([a-f0-9]{64})$/i.exec(authorization);
        if (!match || !(await resolveSession(env.DB, match[1]))) throw new HttpError(401, "session_expired");
      } else {
        if (!env.ACCESS_TOKEN) throw new HttpError(503, "not_configured");
        if (!(await tokenMatches(request.headers.get("X-Access-Token"), env.ACCESS_TOKEN))) throw new HttpError(401, "unauthorized");
      }

      if (url.pathname === "/api/status" && request.method === "GET") {
        const personalKey = request.headers.get("X-User-OpenRouter-Key")?.trim() ?? "";
        const personalKeyShapeValid = /^sk-or-v1-[a-f0-9]{20,}$/i.test(personalKey) && personalKey.length <= 300;
        return json({ ok: true, aiConfigured: !!env.OPENROUTER_API_KEY || personalKeyShapeValid }, 200, headers);
      }

      const m = /^\/api\/ai\/([a-z]+)$/.exec(url.pathname);
      if (m && request.method === "POST" && (TASKS as readonly string[]).includes(m[1])) {
        const personalKey = request.headers.get("X-User-OpenRouter-Key")?.trim() ?? "";
        if (personalKey && (!/^sk-or-v1-[a-f0-9]{20,}$/i.test(personalKey) || personalKey.length > 300)) throw new HttpError(400, "invalid_user_api_key");
        const selectedKey = personalKey || env.OPENROUTER_API_KEY;
        if (!selectedKey) throw new HttpError(503, "ai_not_configured");
        const body = await readJsonBody(request, MAX_BODY_BYTES);
        // Request-scoped copy: never persist or log personal credentials.
        return json({ ok: true, ...(await runTask(m[1] as Task, body, { ...env, OPENROUTER_API_KEY: selectedKey })) }, 200, headers);
      }
      throw new HttpError(404, "not_found");
    } catch (e) {
      if (e instanceof HttpError) return json({ ok: false, error: e.code }, e.status, headers);
      console.error("unhandled error"); // never echo internal details to the browser
      return json({ ok: false, error: "internal_error" }, 500, headers);
    }
  }
} satisfies ExportedHandler<Env>;
