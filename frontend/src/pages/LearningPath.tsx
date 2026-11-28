import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import Icon from "../components/Icon";
import ProgressBar from "../components/ProgressBar";
import { useCourseList } from "../hooks/useCourses";
import { courseProgress, nextLesson } from "../services/courseService";
import { fa } from "../lib/format";

export default function LearningPath() {
  const { courses, error } = useCourseList();
  const available = courses ?? [];
  const [selectedId, setSelectedId] = useState("");
  const selected = available.find(course => course.id === selectedId) ?? available[0];
  const progress = selected ? courseProgress(selected) : { done: 0, total: 0, percent: 0 };
  const next = selected ? nextLesson(selected) : null;
  const chapters = useMemo(() => selected?.chapters.map((chapter, index) => {
    const total = chapter.lessons.length;
    const done = chapter.lessons.filter(lesson => lesson.completed).length;
    const firstUnfinished = chapter.lessons.find(lesson => !lesson.completed);
    return { ...chapter, index, total, done, complete: total > 0 && done === total, firstUnfinished };
  }) ?? [], [selected]);

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <header className="learning-path-hero">
        <span className="hero-kicker"><Icon name="target" className="h-4 w-4" /> مسیر شخصی یادگیری</span>
        <h1 className="mt-3 text-2xl font-black md:text-3xl">قدم‌به‌قدم تا تسلط</h1>
        <p className="mt-2 max-w-2xl text-sm leading-7 text-indigo-100">مسیر با پیشرفت واقعی شما به‌روز می‌شود؛ درس‌های انجام‌شده مشخص‌اند و قدم بعدی همیشه در دسترس است.</p>
      </header>

      {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-800">{error}</p>}
      {courses === null ? <p role="status" className="muted">در حال بارگذاری دوره‌ها…</p> : available.length === 0 ? (
        <section className="card text-center">
          <h2 className="font-bold">برای ساخت مسیر، اول یک دوره بسازید</h2>
          <p className="muted mt-2 text-sm">بعد از ساخت دوره، فصل‌ها و درس‌ها به شکل یک نقشه مرحله‌ای نمایش داده می‌شوند.</p>
          <Link to="/create" className="btn btn-primary mt-4">ساخت اولین دوره</Link>
        </section>
      ) : selected ? (
        <>
          <section className="card space-y-3">
            <label htmlFor="path-course" className="block text-sm font-bold">انتخاب دوره</label>
            <select id="path-course" className="input" value={selected.id} onChange={event => setSelectedId(event.target.value)}>
              {available.map(course => <option key={course.id} value={course.id}>{course.title}</option>)}
            </select>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div><p className="muted text-xs">پیشرفت مسیر</p><p className="mt-1 text-2xl font-black">{fa(progress.percent)}٪</p></div>
              <p className="muted text-sm">{fa(progress.done)} از {fa(progress.total)} درس تکمیل شده</p>
            </div>
            <ProgressBar value={progress.done} max={progress.total || 1} label="پیشرفت مسیر یادگیری" />
            {next && <Link to={`/courses/${selected.id}/lessons/${next.lessonId}`} className="btn btn-primary w-full sm:w-auto"><Icon name="play" className="h-4 w-4" />رفتن به قدم بعدی: {next.title}</Link>}
            {progress.total > 0 && !next && <p className="font-bold text-emerald-700 dark:text-emerald-300">تبریک! تمام درس‌های این مسیر تکمیل شده‌اند.</p>}
          </section>

          <section className="space-y-3">
            <h2 className="font-extrabold">نقشه راه دوره</h2>
            <ol className="learning-roadmap">
              {chapters.map(chapter => (
                <li key={chapter.id} className={chapter.complete ? "roadmap-step is-complete" : chapter.firstUnfinished ? "roadmap-step is-current" : "roadmap-step"}>
                  <div className="roadmap-marker">{chapter.complete ? <Icon name="check" className="h-4 w-4" /> : fa(chapter.index + 1)}</div>
                  <div className="card min-w-0 flex-1 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="font-bold">{chapter.title}</h3>
                      <span className="badge">{fa(chapter.done)} / {fa(chapter.total)} درس</span>
                    </div>
                    <ProgressBar value={chapter.done} max={chapter.total || 1} label={`پیشرفت فصل ${chapter.title}`} />
                    <div className="space-y-1">
                      {chapter.lessons.map((lesson, lessonIndex) => (
                        <Link key={lesson.id} to={`/courses/${selected.id}/lessons/${lesson.id}`} className="roadmap-lesson">
                          <span className={lesson.completed ? "text-emerald-600" : "muted"}><Icon name={lesson.completed ? "check" : "play"} className="h-4 w-4" /></span>
                          <span className="min-w-0 flex-1">{fa(lessonIndex + 1)}. {lesson.title}</span>
                          <span className="muted text-xs">{lesson.completed ? "تکمیل‌شده" : "مشاهده درس"}</span>
                        </Link>
                      ))}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        </>
      ) : null}
    </div>
  );
}
