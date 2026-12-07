import { useState, useEffect, useMemo, useRef } from "react";

import { db } from "../firebase";

import { doc, runTransaction, updateDoc, serverTimestamp } from "firebase/firestore";

// Fixed assessment schedule: 7 December 2026, Indian Standard Time.
const QUIZ_OPEN_AT = Date.parse("2026-12-07T16:30:00+05:30");
const QUIZ_CLOSE_AT = Date.parse("2026-12-07T18:00:00+05:30");
const QUIZ_WINDOW_LABEL = "07 December 2026 | 04:30 PM – 06:00 PM (IST)";
const TOTAL_DURATION_MIN = 20;
const TOTAL_DURATION_SEC = TOTAL_DURATION_MIN * 60;
const isQuizOpen = (now = Date.now()) => now >= QUIZ_OPEN_AT && now < QUIZ_CLOSE_AT;
const getExamDeadline = (introEnd) => Math.min(introEnd + TOTAL_DURATION_SEC * 1000, QUIZ_CLOSE_AT);
const PRESTART_COUNTDOWN_SECONDS = 10;
const RULE_SLIDE_SECONDS = 4;
const RULE_SLIDES = [
  { icon: "⛔", title: "NO COPYING", detail: "Copying assessment questions is not allowed.", note: "Read carefully and answer independently.", accent: "#fbbf24" },
  { icon: "▣", title: "NO SCREEN SWITCHING", detail: "Do not switch tabs, minimize or leave the exam window.", note: "Detected violations will automatically submit your assessment.", accent: "#fb7185" },
  { icon: "⏱", title: `TIME LIMIT: ${TOTAL_DURATION_MIN} MINUTES`, detail: "Your assessment will automatically submit when your timer ends or at 06:00 PM IST, whichever comes first.", note: "Complete your answers before the timer reaches zero.", accent: "#67e8f9" },
];
const RULES_DURATION = RULE_SLIDES.length * RULE_SLIDE_SECONDS;

const PRIVACY_NOTICE_VERSION = "employee-training-v1";
const PRIVACY_NOTICE = {
  title: "Personal Data Notice & Consent",
  data: "Employee name, employee ID, designation, department, assessment answers, marks, attempt status, start and submission timestamps, submission reason (including detected exam-window violations), and consent record.",
  purpose: "Hero Steels Limited uses this information to administer the employee training assessment, prevent duplicate attempts, evaluate performance and support training and awareness evaluation. Records are stored in Firebase Firestore.",
  rights: "You may decline by leaving this box unchecked and not starting the assessment. For information about retention, access, correction, erasure, withdrawal of consent or grievances, please contact the Hero Steels Limited HR/Training team through your HR department.",
  agreement: "I have read and understood this notice and voluntarily consent to the collection, storage and use of my personal data for the employee training assessment as described above.",
};

// Ignore case and accidental spaces so e.g. "abc 123" and "ABC123" cannot be used twice.
const normalizeEmployeeId = (value) => String(value).normalize("NFKC").replace(/\s+/g, "").toUpperCase();

const getAttemptDocRef = (employeeId) =>
  doc(db, "quizResults", `employee_abb_plc_20261207_${encodeURIComponent(normalizeEmployeeId(employeeId))}`);

export default function QuizPage() {

  const [userData, setUserData] = useState({

    name: "",

    employeeId: "",

    designation: "",

    department: "",

  });

  const [privacyConsent, setPrivacyConsent] = useState(false);

  const quizTitle = "Hero Steels – ABB AC500 PLC & Automation Builder Technical Quiz";

  const [quizStarted, setQuizStarted] = useState(false);

  const [answers, setAnswers] = useState({});
  const answersRef = useRef({});

  const [submitted, setSubmitted] = useState(false);

  const [marks, setMarks] = useState(null);

  const [timeLeft, setTimeLeft] = useState(TOTAL_DURATION_SEC);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const QUIZ_OVER = !isQuizOpen(nowMs);
  const quizNotYetOpen = nowMs < QUIZ_OPEN_AT;
  const [introEndsAt, setIntroEndsAt] = useState(null);
  const examDeadlineRef = useRef(null);
  const secondsUntilStart = introEndsAt === null ? 0 : Math.max(0, Math.ceil((introEndsAt - nowMs) / 1000));
  const showIntro = quizStarted && secondsUntilStart > 0;
  const showFinalTenSeconds = showIntro && secondsUntilStart <= PRESTART_COUNTDOWN_SECONDS;
  const ruleIndex = Math.min(RULE_SLIDES.length - 1, Math.max(0, Math.floor((RULES_DURATION + PRESTART_COUNTDOWN_SECONDS - secondsUntilStart) / RULE_SLIDE_SECONDS)));
  const activeRule = RULE_SLIDES[ruleIndex];
  const introComplete = secondsUntilStart === 0;

  const [loading, setLoading] = useState(false);

  const [isMobile, setIsMobile] = useState(false);

  const isSubmittingRef = useRef(false);

  const [submissionReason, setSubmissionReason] = useState("manual");
  const latestSubmitRef = useRef(null);
  const fullscreenEnforcedRef = useRef(false);
  const [fullscreenNotice, setFullscreenNotice] = useState("");
  const pendingViolationNoticeRef = useRef(false);
  // Keep the reserved Firestore record for this attempt; a new browser cannot reuse it.
  const attemptDocRef = useRef(null);
  const startInProgressRef = useRef(false);
  const submissionPayloadRef = useRef(null);
  const saveInProgressRef = useRef(false);
  const [saveError, setSaveError] = useState("");
  const [resultSaving, setResultSaving] = useState(false);

  useEffect(() => {

    const check = () => setIsMobile(window.innerWidth < 640);

    check();

    window.addEventListener("resize", check);

    return () => window.removeEventListener("resize", check);

  }, []);

  // Refresh availability automatically and keep the entry countdown accurate.
  useEffect(() => {
    const syncClock = () => setNowMs(Date.now());
    if (submitted || (quizStarted && introComplete)) return;
    syncClock();
    const interval = window.setInterval(syncClock, quizStarted ? 100 : 500);
    window.addEventListener("focus", syncClock);
    window.addEventListener("pageshow", syncClock);
    document.addEventListener("visibilitychange", syncClock);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", syncClock);
      window.removeEventListener("pageshow", syncClock);
      document.removeEventListener("visibilitychange", syncClock);
    };
  }, [introComplete, quizStarted, submitted]);

  // Questions and objective answer keys from the supplied ABB PLC quiz PDF.
  // Written questions carry 5 marks each and are reviewed manually.
  const questions = useMemo(
    () => [
      {
        "id": 1,
        "q_en": "In the ABB AC500 PLC system, what is the maximum number of centralized S500 I/O expansion modules that can be directly attached to a single processor module or terminal base?",
        "sourceQuestion": "1",
        "points": 2,
        "manualReview": false,
        "type": "mcq",
        "options": [
          {
            "key": "A",
            "en": "5 modules"
          },
          {
            "key": "B",
            "en": "8 modules"
          },
          {
            "key": "C",
            "en": "10 modules"
          },
          {
            "key": "D",
            "en": "16 modules"
          }
        ],
        "answerKey": "C"
      },
      {
        "id": 2,
        "q_en": "Which signal level and data transmission speed are specified for the synchronized serial I/O bus linking AC500 CPU and attached I/O terminal units?",
        "sourceQuestion": "2",
        "points": 2,
        "manualReview": false,
        "type": "mcq",
        "options": [
          {
            "key": "A",
            "en": "24 V DC signal level at 100 Mb/s"
          },
          {
            "key": "B",
            "en": "3.3 V DC ± 10 % signal level at 1.8 Mb/s"
          },
          {
            "key": "C",
            "en": "5 V DC signal level at 500 kb/s"
          },
          {
            "key": "D",
            "en": "12 V DC signal level at 10 Mb/s"
          }
        ],
        "answerKey": "B"
      },
      {
        "id": 3,
        "q_en": "How can you distinguish between an AC500 V2 processor module and an AC500 V3 processor module from the module type designation?",
        "sourceQuestion": "3",
        "points": 2,
        "manualReview": false,
        "type": "mcq",
        "options": [
          {
            "key": "A",
            "en": "V2 uses type 'PM' followed by 3 digits (e.g. PM595); V3 uses 'PM' followed by 4 digits (e.g. PM5670/PM5675)"
          },
          {
            "key": "B",
            "en": "V2 uses type 'CPU' while V3 uses type 'PM'"
          },
          {
            "key": "C",
            "en": "V2 has integrated Ethernet while V3 only supports serial communication"
          },
          {
            "key": "D",
            "en": "V2 uses yellow housings while V3 uses black housings"
          }
        ],
        "answerKey": "A"
      },
      {
        "id": 4,
        "q_en": "Which option board for the AC500-eCo V3 has the highest power dissipation and MUST always be installed in the lowest option board slot (Slot 3)?",
        "sourceQuestion": "4",
        "points": 2,
        "manualReview": false,
        "type": "mcq",
        "options": [
          {
            "key": "A",
            "en": "TA5142-RS485 serial option board"
          },
          {
            "key": "B",
            "en": "TA5101-4DI digital input board"
          },
          {
            "key": "C",
            "en": "TA5126-2AO-UI analog output board"
          },
          {
            "key": "D",
            "en": "TA5131-RTC real-time clock board"
          }
        ],
        "answerKey": "C"
      },
      {
        "id": 5,
        "q_en": "In Automation Builder, which IEC 61131-3 programming language is best suited for interlocking sequential state machines like motor control and batch sequences?",
        "sourceQuestion": "5",
        "points": 2,
        "manualReview": false,
        "type": "mcq",
        "options": [
          {
            "key": "A",
            "en": "Instruction List (IL)"
          },
          {
            "key": "B",
            "en": "Sequential Function Chart (SFC)"
          },
          {
            "key": "C",
            "en": "Continuous Function Chart (CFC) only"
          },
          {
            "key": "D",
            "en": "Structured Text (ST) only"
          }
        ],
        "answerKey": "B"
      },
      {
        "id": 6,
        "q_en": "Statement: Hot swapping (pulling and plugging modules during system operation) is permitted for processor modules (CPUs) and communication interface modules in the AC500 architecture.",
        "sourceQuestion": "6",
        "points": 1,
        "manualReview": false,
        "type": "truefalse",
        "options": [
          {
            "key": "A",
            "en": "True"
          },
          {
            "key": "B",
            "en": "False"
          }
        ],
        "answerKey": "B"
      },
      {
        "id": 7,
        "q_en": "Statement: The internal logic supply (terminals L+/M) and the process-side supply (terminals UP/ZP) on AC500 PLCs are galvanically isolated.",
        "sourceQuestion": "7",
        "points": 1,
        "manualReview": false,
        "type": "truefalse",
        "options": [
          {
            "key": "A",
            "en": "True"
          },
          {
            "key": "B",
            "en": "False"
          }
        ],
        "answerKey": "A"
      },
      {
        "id": 8,
        "q_en": "Statement: In Automation Builder, offline simulation allows engineers to execute and test IEC 61131-3 PLC code logic without connecting a physical PLC controller.",
        "sourceQuestion": "8",
        "points": 1,
        "manualReview": false,
        "type": "truefalse",
        "options": [
          {
            "key": "A",
            "en": "True"
          },
          {
            "key": "B",
            "en": "False"
          }
        ],
        "answerKey": "A"
      },
      {
        "id": 9,
        "q_en": "Statement: Vertical mounting of AC500 PLC modules is forbidden under all circumstances due to physical DIN rail latching limitations.",
        "sourceQuestion": "9",
        "points": 1,
        "manualReview": false,
        "type": "truefalse",
        "options": [
          {
            "key": "A",
            "en": "True"
          },
          {
            "key": "B",
            "en": "False"
          }
        ],
        "answerKey": "B"
      },
      {
        "id": 10,
        "q_en": "Statement: A 3-wire motor start/stop control program in Ladder Diagram uses a normally closed (NC) Stop contact, a normally open (NO) Start contact, and a latching seal-in contact wired in parallel with the Start button.",
        "sourceQuestion": "10",
        "points": 1,
        "manualReview": false,
        "type": "truefalse",
        "options": [
          {
            "key": "A",
            "en": "True"
          },
          {
            "key": "B",
            "en": "False"
          }
        ],
        "answerKey": "A"
      },
      {
        "id": 11,
        "q_en": "IEC 61131-3 Motor Start/Stop Logic Implementation\nExplain the step-by-step logic execution of a standard motor holding circuit in Structured Text (ST) or Ladder Diagram (LD) created within Automation Builder. Specifically, explain how the seal-in mechanism maintains motor operation after the momentary 'Start' button is released, and why the 'Stop' pushbutton must be configured as a Normally Closed (NC) physical input for fail-safe operation.",
        "sourceQuestion": "11",
        "points": 5,
        "manualReview": true,
        "type": "written",
        "options": []
      },
      {
        "id": 12,
        "q_en": "Centralized vs. Decentralized I/O Architecture Setup\nDescribe the hardware and network architecture required to expand an AC500 PLC station with remote/decentralized I/O across an industrial Ethernet network using Modbus/TCP or PROFINET. Contrast this with a centralized I/O expansion.",
        "sourceQuestion": "12",
        "points": 5,
        "manualReview": true,
        "type": "written",
        "options": []
      },
      {
        "id": 13,
        "q_en": "Power Supply Isolation & Grounding Best Practices\nAccording to the ABB AC500 system manual, what grounding and equipotential bonding guidelines must be followed in control cabinet installation to prevent EMC interference and signal corruption on high-speed communication lines?",
        "sourceQuestion": "13",
        "points": 5,
        "manualReview": true,
        "type": "written",
        "options": []
      }
    ],
    []
  );

  const TOTAL_QUESTIONS_DISPLAY = questions.length;

  const AUTO_GRADED_MARKS = questions.filter(q => !q.manualReview).reduce((sum, q) => sum + q.points, 0);
  const REVIEW_MARKS = questions.filter(q => q.manualReview).reduce((sum, q) => sum + q.points, 0);
  const TOTAL_MARKS_DISPLAY = AUTO_GRADED_MARKS + REVIEW_MARKS;

  const formatTime = (sec) =>

    `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(

      sec % 60

    ).padStart(2, "0")}`;

  const handleChange = (id, val) => {

    if (!quizStarted || isSubmittingRef.current) return;
    if (Date.now() >= examDeadlineRef.current) {
      latestSubmitRef.current?.(Date.now() >= QUIZ_CLOSE_AT ? "window_end" : "time_end");
      return;
    }
    answersRef.current = { ...answersRef.current, [id]: val };
    setAnswers(answersRef.current);

  };

  const isAnswerCorrect = (question, value) => {

    if (question.manualReview) return false;
    if (question.type === "numeric") {

      const numericValue = Number.parseFloat(

        String(value ?? "").replace(/,/g, "").trim()

      );

      return Number.isFinite(numericValue) && numericValue === question.answerValue;

    }

    return value === question.answerKey;

  };

  // Use actual clock time rather than counting ticks: background tabs may throttle timers.
  // Deadline is the earlier of the individual timer and the common closing time.
  useEffect(() => {
    if (!quizStarted || submitted) return;

    const syncRemainingTime = () => {
      const deadline = examDeadlineRef.current;
      if (!deadline) return;
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setTimeLeft(Math.min(TOTAL_DURATION_SEC, remaining));
      if (remaining === 0 && !isSubmittingRef.current) {
        latestSubmitRef.current?.(deadline === QUIZ_CLOSE_AT ? "window_end" : "time_end");
      }
    };

    syncRemainingTime();
    const interval = window.setInterval(syncRemainingTime, 1000);
    window.addEventListener("focus", syncRemainingTime);
    window.addEventListener("pageshow", syncRemainingTime);
    document.addEventListener("visibilitychange", syncRemainingTime);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", syncRemainingTime);
      window.removeEventListener("pageshow", syncRemainingTime);
      document.removeEventListener("visibilitychange", syncRemainingTime);
    };
  }, [quizStarted, submitted]);

  const handleStart = async () => {
    // The introductory countdown is separate from the individual quiz timer.
    if (startInProgressRef.current) return;
    if (quizStarted || submitted) return;
    if (!isQuizOpen()) {
      setNowMs(Date.now());
      window.alert("The assessment is available only on " + QUIZ_WINDOW_LABEL);
      return;
    }

    if (!userData.name.trim() || !userData.employeeId.trim() ||
        !userData.designation.trim() || !userData.department.trim()) {
      window.alert("Please fill Employee Name, Employee ID, Designation, and Department.");
      return;
    }

    if (!privacyConsent) {
      window.alert("Please read the Personal Data Notice and provide your consent before starting the assessment.");
      return;
    }

    const normalizedEmployeeId = normalizeEmployeeId(userData.employeeId);
    if (!normalizedEmployeeId || normalizedEmployeeId.length > 100) {
      window.alert("Please enter a valid Employee ID (up to 100 characters).");
      return;
    }

    startInProgressRef.current = true;
    setLoading(true);
    setSaveError("");
    isSubmittingRef.current = false;
    pendingViolationNoticeRef.current = false;
    fullscreenEnforcedRef.current = false;
    setFullscreenNotice("");

    // Fullscreen must be requested directly from this button click, before
    // awaiting Firebase; browsers otherwise reject fullscreen requests.
    const requestFullscreen = document.documentElement.requestFullscreen ||
      document.documentElement.webkitRequestFullscreen;
    try {
      if (requestFullscreen) {
        try {
          await requestFullscreen.call(document.documentElement);
          fullscreenEnforcedRef.current = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
        } catch (error) {
          console.warn("Fullscreen entry was declined:", error);
          setFullscreenNotice("Fullscreen was not enabled by this browser. Switching tabs or minimizing will still auto-submit the assessment.");
        }
      } else {
        setFullscreenNotice("This mobile browser does not support automatic fullscreen. Leaving the quiz or switching apps will still auto-submit when detected.");
      }

      // Atomic reservation: two concurrent browsers using the same normalized
      // Employee ID cannot BOTH start. Once reserved, the test counts as
      // the same single attempt, even if the employee refreshes/exits early.
      // Firebase must be online, and Firestore rules must permit a read/create
      // on quizResults and an update to save the finished result.
      const resultRef = getAttemptDocRef(userData.employeeId);
      try {
        await runTransaction(db, async (transaction) => {
          if (!isQuizOpen()) {
            const closed = new Error("Assessment window closed.");
            closed.code = "quiz-window-closed";
            throw closed;
          }
          const existing = await transaction.get(resultRef);
          if (!isQuizOpen()) {
            const closed = new Error("Assessment window closed.");
            closed.code = "quiz-window-closed";
            throw closed;
          }
          if (existing.exists()) {
            const duplicate = new Error("This Employee ID has already started or completed the assessment. Only ONE attempt is allowed.");
            duplicate.code = "employee-id-already-used";
            throw duplicate;
          }
          transaction.set(resultRef, {
            name: userData.name.trim(),
            employeeId: normalizedEmployeeId,
            normalizedEmployeeId,
            designation: userData.designation.trim(),
            department: userData.department.trim(),
            quizTitle,
            attemptDate: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()),
            attemptStatus: "started",
            startedAt: serverTimestamp(),
            privacyConsent: true,
            privacyConsentAt: serverTimestamp(),
            privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
            privacyNotice: PRIVACY_NOTICE,
          });
        });
      } catch (error) {
        if (error?.code === "employee-id-already-used") {
          window.alert("Attempt Not Allowed!\n\nThis Employee ID has already attempted the assessment. A second attempt is NOT allowed.");
        } else if (error?.code === "quiz-window-closed") {
          setNowMs(Date.now());
          window.alert("The assessment window has closed. No new attempt is allowed.");
        } else {
          console.error("Could not verify/reserve Employee ID in Firestore:", error);
          window.alert("Unable to verify your Employee ID with the server. Please check your internet connection and Firebase permissions, then try again. The test has NOT started.");
        }
        return;
      }

      attemptDocRef.current = resultRef;
      const committedStartTime = Date.now();
      const introDurationMs = (RULES_DURATION + PRESTART_COUNTDOWN_SECONDS) * 1000;
      // Skip the introduction only if the closing window is too short for it.
      const introEnd = committedStartTime + (committedStartTime + introDurationMs < QUIZ_CLOSE_AT ? introDurationMs : 0);
      setNowMs(committedStartTime);
      setIntroEndsAt(introEnd);
      examDeadlineRef.current = getExamDeadline(introEnd);
      setTimeLeft(Math.max(0, Math.ceil((examDeadlineRef.current - introEnd) / 1000)));
      setQuizStarted(true);
      setSubmitted(false);
      setMarks(null);
      setSubmissionReason("manual");
      answersRef.current = {};
      setAnswers({});
      window.scrollTo({ top: 0, behavior: "smooth" });
    } finally {
      // Leave fullscreen if login/claim failed, rather than trapping a employee
      // on a blocked login screen.
      if (!attemptDocRef.current && (document.fullscreenElement || document.webkitFullscreenElement)) {
        try { await (document.exitFullscreen?.() || document.webkitExitFullscreen?.()); } catch (_) { /* ignore */ }
        fullscreenEnforcedRef.current = false;
      }
      startInProgressRef.current = false;
      setLoading(false);
    }
  };

  const saveSubmittedResult = async () => {
    // Preserve the same one-and-only document created at Start Assessment.
    if (saveInProgressRef.current) return;
    if (!attemptDocRef.current || !submissionPayloadRef.current) {
      setSaveError("Submission could not be linked to the original Employee ID attempt. Please contact the administrator.");
      return;
    }
    saveInProgressRef.current = true;
    setResultSaving(true);
    setSaveError("");
    try {
      await updateDoc(attemptDocRef.current, submissionPayloadRef.current);
    } catch (error) {
      console.error("Error saving quiz result:", error);
      setSaveError("Your quiz has ended, but the result could not be saved to Firebase. Do not close this page; reconnect and select Retry Saving Result, or contact the administrator.");
    } finally {
      saveInProgressRef.current = false;
      setResultSaving(false);
    }
  };

  const handleSubmit = async (reason = "manual") => {
    // React click events may be passed to this handler; only accept a string reason.
    const requestedReason = typeof reason === "string" ? reason : "manual";
    const deadline = examDeadlineRef.current;
    const finalReason = deadline && Date.now() >= deadline
      ? (deadline === QUIZ_CLOSE_AT ? "window_end" : "time_end")
      : requestedReason;
    if (isSubmittingRef.current) return;
    isSubmittingRef.current = true;

    // Remove questions immediately; never allow continuing after submission.
    if (finalReason === "screen_switch" || finalReason === "fullscreen_exit") {
      pendingViolationNoticeRef.current = true;
    }
    setSubmissionReason(finalReason);
    let score = 0;
    const finalAnswers = { ...answersRef.current };
    questions.filter(q => q.manualReview).forEach(q => {
      if (finalAnswers[q.id] === undefined) finalAnswers[q.id] = "";
    });
    questions.forEach((q) => { if (isAnswerCorrect(q, finalAnswers[q.id])) score += q.points; });
    setMarks(score);
    setSubmitted(true);
    setQuizStarted(false);

    if (document.fullscreenElement || document.webkitFullscreenElement) {
      const exitFullscreen = document.exitFullscreen || document.webkitExitFullscreen;
      if (exitFullscreen) {
        try { Promise.resolve(exitFullscreen.call(document)).catch(() => {}); } catch (_) { /* ignore */ }
      }
    }
    fullscreenEnforcedRef.current = false;

    submissionPayloadRef.current = {
      name: userData.name.trim(),
      employeeId: normalizeEmployeeId(userData.employeeId),
      normalizedEmployeeId: normalizeEmployeeId(userData.employeeId),
      designation: userData.designation.trim(),
      department: userData.department.trim(),
      quizTitle,
      answers: finalAnswers,
      marks: score,
      autoMarks: score,
      gradingVersion: 2,
      manualMarks: {},
      passingPercent: 70,
      totalMarks: TOTAL_MARKS_DISPLAY,
      autoMaxMarks: AUTO_GRADED_MARKS,
      overallMaxMarks: TOTAL_MARKS_DISPLAY,
      manualReviewMaxMarks: REVIEW_MARKS,
      manualReviewStatus: "pending",
      totalQuestions: TOTAL_QUESTIONS_DISPLAY,
      durationMinutes: TOTAL_DURATION_MIN,
      questions,
      submissionReason: finalReason,
      attemptStatus: "submitted",
      submittedAt: serverTimestamp(),
    };
    await saveSubmittedResult();
  };

  // When Windows shows the desktop (Win+D), our page is not visible, so an
  // in-page warning can only be shown when the employee returns to the browser.
  useEffect(() => {
    const notifyOnReturn = () => {
      if (!pendingViolationNoticeRef.current) return;
      pendingViolationNoticeRef.current = false;
      window.alert("Quiz submitted: Win + D, minimizing, or switching away from the exam window is not allowed. Your assessment has been closed.");
    };
    window.addEventListener("focus", notifyOnReturn);
    const onVisible = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) notifyOnReturn();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", notifyOnReturn);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // Keep the event handler current without reinstalling monitoring on every answer change.
  latestSubmitRef.current = handleSubmit;

  useEffect(() => {
    if (!quizStarted || submitted) return;

    const autoSubmit = () => {
      if (!isSubmittingRef.current) latestSubmitRef.current("screen_switch");
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") autoSubmit();
    };
    // Windows Win+D / app switching normally blurs the browser. Browsers cannot
    // block OS shortcuts; terminate the attempt as soon as blur is observed.
    const onWindowBlur = () => autoSubmit();
    const onFullscreenChange = () => {
      // Only enforce exit when this browser successfully entered fullscreen at Start.
      if (fullscreenEnforcedRef.current &&
          !document.fullscreenElement && !document.webkitFullscreenElement &&
          !isSubmittingRef.current) {
        latestSubmitRef.current("fullscreen_exit");
      }
    };

    // Stop copying/selecting assessment content. Answer fields remain editable.
    const blockCopy = (event) => event.preventDefault();
    const blockContextMenu = (event) => event.preventDefault();
    const blockSelection = (event) => {
      if (!event.target.closest("input, textarea")) event.preventDefault();
    };
    const blockShortcuts = (event) => {
      if ((event.ctrlKey || event.metaKey) && ["c", "x", "a", "p", "s", "u"].includes(event.key.toLowerCase())) {
        // Keep input editing shortcuts available except copying assessment content.
        if (event.key.toLowerCase() === "c" || !event.target.closest("input, textarea")) event.preventDefault();
      }
      if (event.key === "PrintScreen") event.preventDefault();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("webkitfullscreenchange", onFullscreenChange);
    document.addEventListener("copy", blockCopy);
    document.addEventListener("cut", blockCopy);
    document.addEventListener("contextmenu", blockContextMenu);
    document.addEventListener("selectstart", blockSelection);
    document.addEventListener("keydown", blockShortcuts);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
      document.removeEventListener("copy", blockCopy);
      document.removeEventListener("cut", blockCopy);
      document.removeEventListener("contextmenu", blockContextMenu);
      document.removeEventListener("selectstart", blockSelection);
      document.removeEventListener("keydown", blockShortcuts);
    };
  }, [quizStarted, submitted]);

  const styles = {

    page: {

      minHeight: "100vh",

      background:

        "radial-gradient(circle at 10% 10%, rgba(231,76,60,0.10), transparent 35%), radial-gradient(circle at 90% 20%, rgba(52,152,219,0.12), transparent 40%), linear-gradient(180deg, #fbfbfb, #f2f4f7)",

      padding: isMobile ? "18px 12px" : "28px 14px",

      fontFamily: "'Segoe UI', system-ui, -apple-system, sans-serif",

      WebkitTextSizeAdjust: "100%",

    },

    container: {

      maxWidth: "820px",

      margin: "0 auto",

      padding: isMobile ? "10px" : "18px",

      paddingTop: quizStarted ? (isMobile ? "72px" : "78px") : undefined,

    },

    brand: {

      textAlign: "center",

      fontWeight: 900,

      letterSpacing: "1px",

      color: "#c0392b",

      marginBottom: "8px",

      textTransform: "uppercase",

      fontSize: isMobile ? "14px" : "18px",

    },

    titleWrap: {

      background: "linear-gradient(135deg, #ffffff, #fff7f7)",

      border: "1px solid rgba(192,57,43,0.15)",

      borderRadius: "16px",

      padding: isMobile ? "14px" : "18px",

      boxShadow: "0 10px 30px rgba(0,0,0,0.06)",

      marginBottom: "14px",

    },

    header: {

      textAlign: "center",

      color: "#2c3e50",

      margin: 0,

      fontSize: isMobile ? "20px" : "26px",

      fontWeight: 900,

      lineHeight: 1.2,

    },

    subHeader: {

      textAlign: "center",

      marginTop: "6px",

      color: "#566573",

      fontSize: isMobile ? "12px" : "14px",

      lineHeight: 1.4,

    },

    badgeRow: {

      display: "flex",

      gap: "10px",

      justifyContent: "center",

      flexWrap: "wrap",

      marginTop: "12px",

    },

    badge: {

      background: "rgba(231,76,60,0.10)",

      border: "1px solid rgba(231,76,60,0.20)",

      color: "#c0392b",

      padding: "8px 12px",

      borderRadius: "999px",

      fontSize: isMobile ? "12px" : "13px",

      fontWeight: 700,

    },

    badgeBlue: {

      background: "rgba(52,152,219,0.10)",

      border: "1px solid rgba(52,152,219,0.20)",

      color: "#1f6fb2",

      padding: "8px 12px",

      borderRadius: "999px",

      fontSize: isMobile ? "12px" : "13px",

      fontWeight: 700,

    },

    notice: {

      background: "linear-gradient(135deg, #e8f6ff, #f7fbff)",

      border: "1px solid rgba(52,152,219,0.25)",

      color: "#1f6fb2",

      textAlign: "left",

      padding: isMobile ? "12px" : "14px",

      borderRadius: "14px",

      marginBottom: "14px",

      fontWeight: 600,

      lineHeight: 1.45,

    },

    noticeTitle: {

      fontSize: isMobile ? "13px" : "14px",

      fontWeight: 900,

      marginBottom: "6px",

    },

    rules: {

      margin: 0,

      paddingLeft: "18px",

      fontWeight: 600,

      fontSize: isMobile ? "12px" : "13px",

    },

    card: {

      background: "#fff",

      padding: isMobile ? "14px" : "18px",

      borderRadius: "16px",

      boxShadow: "0 12px 30px rgba(0,0,0,0.08)",

      border: "1px solid rgba(0,0,0,0.06)",

      display: "flex",

      flexDirection: "column",

      gap: "12px",

    },

    row2: {

      display: "grid",

      gridTemplateColumns: "1fr",

      gap: "12px",

    },

    input: {

      padding: "13px 12px",

      fontSize: isMobile ? "16px" : "15px",

      borderRadius: "12px",

      border: "1px solid rgba(0,0,0,0.12)",

      outline: "none",

      width: "100%",

      background: "#fcfcfd",

      boxSizing: "border-box",

    },

    numericAnswer: {

      padding: "12px",

      fontSize: isMobile ? "16px" : "15px",

      borderRadius: "10px",

      border: "1px solid rgba(0,0,0,0.18)",

      outline: "none",

      width: isMobile ? "100%" : "320px",

      maxWidth: "100%",

      background: "#ffffff",

      boxSizing: "border-box",

    },

    helper: {

      fontSize: "12px",

      color: "#6c7a89",

      marginTop: "-6px",

      marginBottom: "2px",

      lineHeight: 1.4,

    },

    button: {

      padding: isMobile ? "14px 12px" : "12px",

      fontSize: "16px",

      border: "none",

      borderRadius: "12px",

      background: "linear-gradient(135deg, #c0392b, #e74c3c)",

      color: "#fff",

      cursor: "pointer",

      fontWeight: 900,

      boxShadow: "0 10px 18px rgba(231,76,60,0.25)",

      width: "100%",

      touchAction: "manipulation",

      opacity: loading ? 0.85 : 1,

    },

    timer: {

      position: "fixed",

      top: 0,

      left: 0,

      width: "100%",

      background: "linear-gradient(90deg, #fff0f0, #ffe3e3)",

      color: "#c0392b",

      padding: "10px",

      textAlign: "center",

      fontWeight: 900,

      zIndex: 1000,

      borderBottom: "1px solid rgba(192,57,43,0.18)",

      paddingTop: "calc(10px + env(safe-area-inset-top))",

    },

    timerLine: {

      fontSize: isMobile ? "13px" : "15px",

      lineHeight: 1.25,

    },

    question: {

      background: "linear-gradient(135deg, #ffffff, #fbfcff)",

      padding: isMobile ? "12px" : "14px",

      borderRadius: "14px",

      border: "1px solid rgba(0,0,0,0.08)",

      marginBottom: "12px",

      boxShadow: "0 6px 16px rgba(0,0,0,0.05)",

    },

    qTitle: {

      margin: 0,

      marginBottom: "10px",

      color: "#2c3e50",

      fontSize: isMobile ? "14px" : "15px",

      lineHeight: 1.35,

    },

    option: {

      display: "flex",

      alignItems: "flex-start",

      gap: "10px",

      padding: isMobile ? "12px 10px" : "10px 10px",

      borderRadius: "12px",

      border: "1px solid rgba(0,0,0,0.08)",

      marginTop: "8px",

      cursor: "pointer",

      background: "#fff",

      lineHeight: 1.3,

      touchAction: "manipulation",

    },

    radio: {

      marginTop: "2px",

      transform: isMobile ? "scale(1.1)" : "scale(1)",

    },

    submitBtn: {

      padding: isMobile ? "14px 12px" : "12px",

      fontSize: "16px",

      border: "none",

      borderRadius: "12px",

      background: "linear-gradient(135deg, #27ae60, #2ecc71)",

      color: "#fff",

      cursor: "pointer",

      fontWeight: 900,

      boxShadow: "0 10px 18px rgba(46,204,113,0.25)",

      width: "100%",

      touchAction: "manipulation",

    },

  };

  if (QUIZ_OVER && !quizStarted && !submitted) {

    return (

      <div style={styles.page}>

        <div style={styles.container}>

          <div style={styles.titleWrap}>

            <div style={styles.brand}>HERO STEELS LIMITED</div>

            <h2 style={{ ...styles.header, fontSize: isMobile ? "18px" : "22px" }}>

              📝 {quizTitle}

            </h2>

            <h3

              style={{

                color: "#c0392b",

                textAlign: "center",

                margin: "12px 0 0",

                fontWeight: 900,

              }}

            >

              {quizNotYetOpen ? "Quiz Not Started" : "Quiz Closed"}

            </h3>

            <p

              style={{

                textAlign: "center",

                marginTop: 10,

                color: "#566573",

                fontWeight: 700,

                lineHeight: 1.4,

              }}

            >

              {quizNotYetOpen ? "The assessment will open automatically at 04:30 PM IST. Please keep this page open or return at the scheduled time." : "The assessment window has ended. New attempts are not allowed."}
              <br />{QUIZ_WINDOW_LABEL}

            </p>

          </div>

        </div>

      </div>

    );

  }

  if (submitted) {

    return (

      <div style={styles.page}>

        <div style={styles.container}>

          <div style={styles.titleWrap}>

            <div style={styles.brand}>HERO STEELS LIMITED</div>

            <h2 style={{ ...styles.header, fontSize: isMobile ? "18px" : "22px" }}>

              📝 {quizTitle}

            </h2>

            <h3

              style={{

                color: saveError ? "#c62828" : ["manual", "time_end", "window_end"].includes(submissionReason) ? "#27ae60" : "#c62828",

                textAlign: "center",

                margin: "10px 0 0",

              }}

            >

              {saveError ? "Assessment Closed – Result Save Pending" : resultSaving ? "Assessment Closed – Saving Result" : submissionReason === "screen_switch" ? "Quiz Submitted – Win + D / Window Switch / Minimize Detected" : submissionReason === "fullscreen_exit" ? "Quiz Submitted – Fullscreen Exit Detected" : submissionReason === "window_end" ? "Quiz Submitted – Assessment Window Closed" : submissionReason === "time_end" ? "Quiz Submitted – Time Limit Reached" : "Submission Successful"}

            </h3>

            <div

              style={{

                marginTop: 16,

                padding: isMobile ? "12px" : "16px",

                borderRadius: "14px",

                background: "#ffffff",

                border: "1px solid rgba(0,0,0,0.08)",

                boxShadow: "0 8px 20px rgba(0,0,0,0.05)",

              }}

            >

              <p style={{ margin: "8px 0", color: "#2c3e50", fontWeight: 700 }}>

                <b>Name:</b> {userData.name}

              </p>

              <p style={{ margin: "8px 0", color: "#2c3e50", fontWeight: 700 }}>

                <b>Employee ID:</b> {userData.employeeId}

              </p>

              <p style={{ margin: "8px 0", color: "#2c3e50", fontWeight: 700 }}>

                <b>Designation:</b> {userData.designation}

              </p>

              <p style={{ margin: "8px 0", color: "#2c3e50", fontWeight: 700 }}>

                <b>Department:</b> {userData.department}

              </p>

            </div>

            {resultSaving && (
              <p role="status" style={{ textAlign: "center", color: "#555", fontWeight: 700 }}>
                Saving result to Firebase...
              </p>
            )}
            {saveError && (
              <div role="alert" style={{ textAlign: "center", color: "#a72c28", marginTop: 14, fontWeight: 700 }}>
                {saveError}
                <div style={{ marginTop: 10 }}>
                  <button type="button" disabled={resultSaving} onClick={saveSubmittedResult} style={styles.button}>
                    Retry Saving Result
                  </button>
                </div>
              </div>
            )}

            <p

              style={{

                textAlign: "center",

                marginTop: 16,

                color: "#2c3e50",

                fontWeight: 900,

                lineHeight: 1.4,

              }}

            >

              Assessment submitted for evaluation.

            </p>
            <p style={{ textAlign: "center" }}>Objective marks: {marks} / {AUTO_GRADED_MARKS}. Written evaluation pending ({REVIEW_MARKS} marks).</p>

          </div>

        </div>

      </div>

    );

  }

  if (quizStarted && showIntro) {
    return (<div style={styles.page}>
        {showIntro && !showFinalTenSeconds && (
          <div role="status" style={{ position: "fixed", inset: 0, zIndex: 1200, background: "radial-gradient(ellipse at 50% 25%, #243b63, #08111f 75%)", color: "white", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "clamp(20px, 5vw, 72px)", textAlign: "center", boxSizing: "border-box", overflow: "auto" }}>
            <style>{`@keyframes heroRuleEnter { from { opacity: 0; transform: translateY(24px) scale(.97); } to { opacity: 1; transform: translateY(0) scale(1); } } @keyframes heroRuleProgress { from { width: 0; } to { width: 100%; } } @media (prefers-reduced-motion: reduce) { .hero-rule-slide { animation: none !important; } }`}</style>
            <div style={{ fontSize: "clamp(12px, 2vw, 20px)", letterSpacing: 3, fontWeight: 800, color: "#cbd5e1", marginBottom: 24 }}>HERO STEELS LIMITED • ASSESSMENT RULES</div>
            <div key={ruleIndex} className="hero-rule-slide" style={{ width: "100%", maxWidth: 1000, animation: "heroRuleEnter .45s ease-out" }}>
              <div aria-hidden="true" style={{ fontSize: "clamp(60px, 12vw, 120px)", color: activeRule.accent, lineHeight: 1.2 }}>{activeRule.icon}</div>
              <h1 style={{ fontSize: "clamp(32px, 6vw, 76px)", lineHeight: 1.08, margin: "20px 0", color: activeRule.accent, fontWeight: 900 }}>{activeRule.title}</h1>
              <p style={{ fontSize: "clamp(19px, 3vw, 38px)", lineHeight: 1.35, fontWeight: 700, margin: "0 auto 18px" }}>{activeRule.detail}</p>
              <p style={{ fontSize: "clamp(15px, 2vw, 24px)", color: "#cbd5e1", lineHeight: 1.5 }}>{activeRule.note}</p>
              <div style={{ height: 6, borderRadius: 8, background: "#334155", overflow: "hidden", maxWidth: 450, margin: "30px auto 16px" }}><div style={{ height: "100%", background: activeRule.accent, animation: `heroRuleProgress ${RULE_SLIDE_SECONDS}s linear forwards` }} /></div>
            </div>
            <div style={{ display: "flex", gap: 10, alignItems: "center" }}>{RULE_SLIDES.map((rule, i) => <span key={rule.title} style={{ width: i === ruleIndex ? 32 : 10, height: 10, borderRadius: 10, background: i === ruleIndex ? activeRule.accent : "#64748b" }} />)}</div>
            <p style={{ color: "#94a3b8", fontWeight: 700 }}>Instruction {ruleIndex + 1} of {RULE_SLIDES.length} · Countdown follows</p>
          </div>
        )}
        {showFinalTenSeconds && (
          <div role="status" aria-live="off" style={{
            position: "fixed", inset: 0, width: "100%", height: "100dvh",
            zIndex: 1200, background: "radial-gradient(circle at center, #d53a31 0%, #681310 95%)",
            display: "flex", flexDirection: "column", alignItems: "center",
            justifyContent: "center", color: "#fff", textAlign: "center", padding: 16,
            boxSizing: "border-box",
          }}>
            <style>{`@keyframes heroQuizPrestartSpin { to { transform: rotate(360deg); } }`}</style>
            <div style={{ fontSize: isMobile ? 19 : 25, fontWeight: 800, marginBottom: 30 }}>
              Get ready! Assessment starts in
            </div>
            <div style={{ position: "relative", width: isMobile ? 195 : 250, height: isMobile ? 195 : 250,
              display: "flex", alignItems: "center", justifyContent: "center" }}>
              <div aria-hidden="true" style={{
                position: "absolute", inset: 0, borderRadius: "50%",
                border: "10px solid rgba(255,255,255,0.2)", borderTopColor: "#fff",
                borderRightColor: "#ffc0a8", animation: "heroQuizPrestartSpin 0.9s linear infinite",
              }} />
              <div style={{ fontSize: isMobile ? 98 : 130, fontWeight: 900, lineHeight: 1,
                fontVariantNumeric: "tabular-nums" }}>
                {secondsUntilStart}
              </div>
            </div>
            <div style={{ marginTop: 32, maxWidth: 400, fontSize: isMobile ? 14 : 17,
              fontWeight: 600, lineHeight: 1.5 }}>
              Your assessment begins when the countdown reaches zero. You have up to {TOTAL_DURATION_MIN} minutes, until 06:00 PM IST at the latest.
            </div>
          </div>
        )}

    </div>);
  }

  if (!quizStarted) {

    return (

      <div style={styles.page}>

        <div style={{ ...styles.container, visibility: showIntro ? "hidden" : "visible" }}>

          <div style={styles.titleWrap}>

            <div style={styles.brand}>HERO STEELS LIMITED</div>

            <h1 style={styles.header}>📝 {quizTitle}</h1>

            <div style={styles.subHeader}>

              Please enter your employee details accurately — your submission will be recorded.

            </div>

            <div
              role="status"
              aria-live="polite"
              style={{
                marginTop: 18,
                border: `1px solid ${introComplete && !QUIZ_OVER ? "#b7dfc2" : "#f0c9c5"}`,
                background: introComplete && !QUIZ_OVER ? "#edf9ef" : "#fff3f0",
                color: introComplete && !QUIZ_OVER ? "#176e39" : "#a72c28",
                padding: "14px 16px",
                borderRadius: 12,
                fontWeight: 700,
                lineHeight: 1.6,
                textAlign: "center",
              }}
            >
              {QUIZ_OVER ? "Assessment is currently unavailable." : "Assessment is available. Please enter your employee details to start."}
              <div style={{ fontSize: 13, fontWeight: 500, marginTop: 4 }}>
                {QUIZ_WINDOW_LABEL}
              </div>
            </div>

            <div style={styles.badgeRow}>

              <div style={styles.badge}>⏱ Total Duration: {TOTAL_DURATION_MIN} Minutes</div>

              <div style={styles.badgeBlue}>✅ Questions: {TOTAL_QUESTIONS_DISPLAY}</div>

              <div style={styles.badge}>📌 Total Marks: {TOTAL_MARKS_DISPLAY}</div>

            </div>

          </div>

          <div style={styles.notice}>

            <div style={styles.noticeTitle}>Important Instructions</div>

            <ul style={styles.rules}>

              <li>

                Select one answer for objective questions. Enter written answers where indicated. Objective answers are scored automatically. Written answers are evaluated by the administrator. Passing marks: 70%.

              </li>

              <li>The assessment is available on {QUIZ_WINDOW_LABEL}. Only one attempt per Employee ID is allowed.</li>
              <li>You get up to {TOTAL_DURATION_MIN} minutes after the introductory countdown. Your assessment auto-submits when your individual time expires or at 06:00 PM IST, whichever is earlier. Late starters have less time.</li>

              <li>On supported browsers, Start Assessment opens fullscreen. Exiting fullscreen, switching tabs, minimizing, or moving to another window will automatically submit the assessment.</li>
              <li>Browsers and operating systems do not permit websites to disable Home, minimize, or app switching. Some mobile browsers cannot enter true fullscreen.</li>

              <li>Copying or selecting assessment questions is disabled.</li>

              <li>Please do not refresh the page during the assessment.</li>

              <li>Ensure a stable internet connection for saving your submission.</li>

            </ul>

          </div>

          <div style={styles.card}>

            <div style={{ textAlign: "center", marginBottom: 20 }}>
              <img
                src="/hero-steels-logo.png"
                alt="Hero Steels Limited"
                style={{ maxWidth: "100%", width: 360, height: "auto", objectFit: "contain" }}
              />
            </div>

            <div style={styles.row2}>

              <input

                style={styles.input}

                placeholder="Employee ID"

                onChange={(e) =>

                  setUserData({ ...userData, employeeId: e.target.value })

                }

                value={userData.employeeId}

                inputMode="text"

              />

              <input

                style={styles.input}

                placeholder="Employee Name"

                onChange={(e) =>

                  setUserData({ ...userData, name: e.target.value })

                }

                value={userData.name}

                inputMode="text"

              />

              <input

                style={styles.input}

                placeholder="Designation"

                onChange={(e) =>

                  setUserData({ ...userData, designation: e.target.value })

                }

                value={userData.designation}

                inputMode="text"

              />

              <input

                style={styles.input}

                placeholder="Department"

                onChange={(e) =>

                  setUserData({ ...userData, department: e.target.value })

                }

                value={userData.department}

                inputMode="text"

              />

            </div>

            <div style={styles.helper}>

              Tip: Please enter correct employee details before starting the assessment.

            </div>

            <section aria-labelledby="privacy-notice-title" style={{ margin: "16px 0", padding: 16, border: "1px solid #cbd5e1", borderRadius: 10, background: "#f8fafc", color: "#1e293b", fontSize: 14, lineHeight: 1.6, textAlign: "left" }}>
              <h3 id="privacy-notice-title" style={{ margin: "0 0 8px", fontSize: 16 }}>{PRIVACY_NOTICE.title}</h3>
              <p style={{ margin: "0 0 8px" }}><b>Data collected and stored:</b> {PRIVACY_NOTICE.data}</p>
              <p style={{ margin: "0 0 8px" }}><b>Purpose:</b> {PRIVACY_NOTICE.purpose}</p>
              <p style={{ margin: "0 0 12px" }}><b>Your choices and rights:</b> {PRIVACY_NOTICE.rights}</p>
              <label style={{ display: "flex", alignItems: "flex-start", gap: 10, cursor: loading ? "not-allowed" : "pointer", fontWeight: 600 }}>
                <input type="checkbox" checked={privacyConsent} onChange={(e) => setPrivacyConsent(e.target.checked)} disabled={loading} required style={{ width: 18, height: 18, flexShrink: 0, marginTop: 3 }} />
                <span>{PRIVACY_NOTICE.agreement} (Required)</span>
              </label>
              {!privacyConsent && <div style={{ marginTop: 8, fontSize: 12, color: "#475569" }}>Please tick the consent checkbox to enable Start Assessment.</div>}
            </section>

            <button
              style={{ ...styles.button, opacity: !introComplete || QUIZ_OVER || !privacyConsent || loading ? 0.55 : 1, cursor: !introComplete || QUIZ_OVER || !privacyConsent || loading ? "not-allowed" : "pointer" }}
              onClick={handleStart}
              disabled={loading || !introComplete || QUIZ_OVER || !privacyConsent}
            >

              {loading ? "Starting..." : introComplete && !QUIZ_OVER ? "🚀 Start Assessment" : "🔒 Please wait – Preparing Assessment"}

            </button>

          </div>

        </div>

      </div>

    );

  }

  return (

    <div style={{ ...styles.page, userSelect: "none", WebkitUserSelect: "none" }}>

      {fullscreenNotice && (
        <div role="alert" style={{ margin: "12px auto", padding: 12, maxWidth: 900, background: "#fff5df", color: "#704800", borderRadius: 8 }}>
          {fullscreenNotice}
        </div>
      )}

      {/* Always-visible manual submit button on both desktop and mobile. */}
      <div style={{
        position: "fixed", bottom: 0, left: 0, right: 0, zIndex: 1000,
        padding: isMobile ? "10px 12px calc(10px + env(safe-area-inset-bottom, 0px))" : "12px 20px",
        background: "rgba(255,255,255,0.98)", borderTop: "1px solid #dce2e9",
        boxShadow: "0 -5px 20px rgba(0,0,0,0.12)", display: "flex", justifyContent: "center",
      }}>
        <button type="button" onClick={() => handleSubmit("manual")}
          disabled={isSubmittingRef.current}
          style={{ ...styles.submitBtn, margin: 0, width: isMobile ? "100%" : "min(100%, 360px)",
            minHeight: 46, cursor: "pointer" }}>
          ✅ Submit Quiz
        </button>
      </div>

      <div style={styles.timer}>

        <div style={styles.timerLine}>

          ⏳ Time Remaining: {formatTime(timeLeft)}

        </div>

      </div>

      <div style={styles.container}>

        <div style={styles.titleWrap}>

          <div style={styles.brand}>HERO STEELS LIMITED</div>

          <h2 style={{ ...styles.header, fontSize: isMobile ? "18px" : "22px" }}>

            📝 {quizTitle}

          </h2>

          <div style={styles.subHeader}>

            <b>Name:</b> {userData.name} &nbsp; | &nbsp;

            <b>Employee ID:</b> {userData.employeeId} &nbsp; | &nbsp;

            <b>Designation:</b> {userData.designation} &nbsp; | &nbsp;

            <b>Department:</b> {userData.department}

          </div>

          <div style={styles.badgeRow}>

            <div style={styles.badgeBlue}>📄 Total Marks: {TOTAL_MARKS_DISPLAY}</div>

            <div style={styles.badge}>⏱ Total: {TOTAL_DURATION_MIN} Minutes</div>

            <div style={styles.badgeBlue}>✅ Questions: {TOTAL_QUESTIONS_DISPLAY}</div>

          </div>

        </div>

        {questions.map((q) => (
          <div key={q.id}>
          {[1, 6, 11].includes(q.id) && (
            <h3 style={{ color: "#2c3e50", fontSize: isMobile ? 15 : 17, margin: "20px 0 10px" }}>
              {q.id === 1 ? "Section 1: Multiple Choice Questions" : q.id === 6 ? "Section 2: Technical True/False Questions" : "Section 3: Programming Logic & Engineering Short Answer"}
            </h3>
          )}
          <div style={styles.question}>

            <p style={styles.qTitle}>

              <b>

                {q.sourceQuestion}. <span style={{ whiteSpace: "pre-line" }}>{q.q_en}</span> <span>({q.points} {q.points === 1 ? "mark" : "marks"})</span>
                <span style={{ display: "block", fontSize: 12, color: "#64748b", marginTop: 5 }}>{q.manualReview ? "Written answer" : q.type === "truefalse" ? "True / False" : "Multiple choice"}</span>

              </b>

            </p>

            {q.type === "written" ? (
              <textarea rows={q.id === 11 ? 9 : 7} placeholder={q.id === 11 ? "Enter your explanation and ST code or LD representation, if needed" : "Enter your solution / explanation"} value={answers[q.id] || ""} onChange={(e) => handleChange(q.id, e.target.value)} spellCheck={false} style={{ ...styles.input, width: "100%", boxSizing: "border-box", resize: "vertical", userSelect: "text", WebkitUserSelect: "text", fontFamily: q.id === 11 ? "Consolas, monospace" : "inherit", lineHeight: 1.5 }} />
            ) : q.type === "numeric" ? (

              <input

                type="text"

                inputMode="decimal"

                placeholder="Enter your answer"

                value={answers[q.id] || ""}

                onChange={(e) => handleChange(q.id, e.target.value)}

                style={styles.numericAnswer}

              />

            ) : (

              q.options.map((opt) => (

                <label key={opt.key} style={styles.option}>

                  <input

                    type="radio"

                    name={String(q.id)}

                    value={opt.key}

                    checked={answers[q.id] === opt.key}

                    onChange={() => handleChange(q.id, opt.key)}

                    style={styles.radio}

                  />

                  <span style={{ fontSize: isMobile ? "14px" : "15px" }}>

                    <b>{opt.key}.</b> {opt.en}

                  </span>

                </label>

              ))

            )}

          </div>

          </div>
        ))}

        <div style={{ height: isMobile ? 105 : 90 }} aria-hidden="true" />

      </div>

    </div>

  );

}