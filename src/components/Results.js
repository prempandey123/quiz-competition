import { useState } from "react";

import { db } from "../firebase";

import {

  collection,

  getDocs,

  query,

  where,

  deleteDoc,

  doc,

  writeBatch,
  runTransaction,
  serverTimestamp,

} from "firebase/firestore";

import * as XLSX from "xlsx";

import { saveAs } from "file-saver";

export default function ResultsPCM_Aptitude() {

  const [results, setResults] = useState([]);

  const [quizTitles, setQuizTitles] = useState([]);

  const [selectedQuizTitle, setSelectedQuizTitle] = useState("");

  const [loading, setLoading] = useState(false);

  const [selectedAnswers, setSelectedAnswers] = useState(null);

  const [evaluationMode, setEvaluationMode] = useState(false);
  const [gradeDraft, setGradeDraft] = useState({});
  const [grading, setGrading] = useState(false);
  const [showQuestions, setShowQuestions] = useState(false);

  const [isAuthenticated, setIsAuthenticated] = useState(false);

  const [passwordInput, setPasswordInput] = useState("");

  const [passwordError, setPasswordError] = useState("");

  const [deletingId, setDeletingId] = useState(null);

  const [deletingQuiz, setDeletingQuiz] = useState(false);

  const allowedPasswords = ["admin123", "secret456"];

  const cleanText = (t) => (t || "").replace(/\s+/g, " ").trim();

  const getTotalQuestions = (u) => {

    if (Array.isArray(u.questions) && u.questions.length > 0) return u.questions.length;

    // fallback: max question id from answers (not perfect but OK for very old records)

    const keys = Object.keys(u.answers || {});

    return keys.length ? keys.length : 0;

  };

  const getAttempted = (u) => Object.keys(u.answers || {}).length;

  const formatMarks = (u) => {
    if (u.gradingVersion === 2) return u.manualReviewStatus === "completed" ? `${u.marks} / ${u.overallMaxMarks} (${u.passStatus})` : `Objective: ${u.autoMarks} / ${u.autoMaxMarks} | Written pending`;
    if (u.attemptStatus === "started") return "Not submitted";
    if (u.manualReviewStatus === "pending" && u.totalMarks === 0) return `Pending review / ${u.overallMaxMarks || u.manualReviewMaxMarks}`;
    return `${u.marks ?? "—"} / ${getAttempted(u)} / ${getTotalQuestions(u) || "—"}`;
  };

  const openReview = (record, show = true, evaluate = false) => {
    setEvaluationMode(evaluate);
    setGradeDraft(record.manualMarks || {});
    setSelectedAnswers(record);
    setShowQuestions(show || record.gradingVersion === 2);
  };
  const saveReview = async () => {
    if (!isAuthenticated || grading || selectedAnswers?.gradingVersion !== 2) return;
    const record = selectedAnswers;
    const written = record.questions.filter(q => q.manualReview);
    const manualMarks = {};
    for (const q of written) {
      const raw = gradeDraft[q.id];
      const n = Number(raw);
      if (raw === undefined || String(raw).trim() === "" || !Number.isFinite(n) || n < 0 || n > q.points) {
        alert(`Enter marks between 0 and ${q.points} for Q${q.sourceQuestion}.`); return;
      }
      manualMarks[q.id] = n;
    }
    setGrading(true);
    try {
      const patch = await runTransaction(db, async tx => {
        const ref = doc(db, "quizResults", record.id);
        const snap = await tx.get(ref);
        if (!snap.exists() || snap.data().attemptStatus !== "submitted" || snap.data().gradingVersion !== 2) throw new Error("Invalid attempt");
        const current = snap.data();
        const autoMarks = current.questions.reduce((sum, q) => sum + (!q.manualReview && current.answers?.[q.id] === q.answerKey ? q.points : 0), 0);
        const writtenMarks = Object.values(manualMarks).reduce((sum, n) => sum + n, 0);
        const marks = autoMarks + writtenMarks;
        const patch = { autoMarks, manualMarks, writtenMarks, marks, manualReviewStatus: "completed", passStatus: marks / current.overallMaxMarks >= 0.7 ? "Pass" : "Fail" };
        tx.update(ref, {...patch, reviewedAt: serverTimestamp()});
        return patch;
      });
      setResults(prev => prev.map(r => r.id === record.id ? {...r, ...patch} : r));
      setSelectedAnswers(prev => prev?.id === record.id ? {...prev, ...patch} : prev);
      alert("Marks saved successfully.");
    } catch (err) { console.error(err); alert("Unable to save marks. Check Firestore permissions and connection."); }
    finally { setGrading(false); }
  };

  // ---------------- LOGIN ----------------

  const handleLogin = async () => {

    if (allowedPasswords.includes(passwordInput.trim())) {

      setIsAuthenticated(true);

      await fetchQuizTitles();

    } else {

      setPasswordError("Invalid password!");

    }

  };

  // ---------------- FETCH QUIZ TITLES ----------------

  const fetchQuizTitles = async () => {

    setLoading(true);

    try {

      const snapshot = await getDocs(collection(db, "quizResults"));

      const titles = new Set();

      snapshot.docs.forEach((d) => {

        const data = d.data();

        if (data.quizTitle) titles.add(cleanText(data.quizTitle));

      });

      setQuizTitles([...titles].sort((a, b) => a.localeCompare(b)));

    } catch (err) {

      console.error("Error fetching titles:", err);

    }

    setLoading(false);

  };

  // ---------------- FETCH RESULTS ----------------

  const fetchResultsByTitle = async () => {

    if (!selectedQuizTitle) return alert("Please select a quiz title.");

    setLoading(true);

    try {

      const cleanedTitle = cleanText(selectedQuizTitle);

      const qRef = query(

        collection(db, "quizResults"),

        where("quizTitle", "==", cleanedTitle)

      );

      const snapshot = await getDocs(qRef);

      const list = snapshot.docs.map((d) => ({

        id: d.id,

        ...d.data(),

      }));

      list.sort((a, b) => {

        if (!a.submittedAt || !b.submittedAt) return 0;

        return b.submittedAt.seconds - a.submittedAt.seconds;

      });

      setResults(list);

    } catch (err) {

      console.error("Error:", err);

      alert("Failed to fetch results. Check console.");

    }

    setLoading(false);

  };

  // ---------------- EXPORT EXCEL ----------------

  const exportToExcel = () => {

    if (!results.length) return alert("No data to export!");

    const rows = results.map((u) => {

      const attempted = getAttempted(u);

      const total = getTotalQuestions(u);

      return {

        QuizTitle: cleanText(u.quizTitle),

        Name: u.name,

        EmployeeID: u.employeeId || "",
        Designation: u.designation || "",
        Department: u.department || "",
        ...(results.some(x => x.rollNumber) ? { LegacyRollNumber: u.rollNumber || "", LegacyCollege: u.college || "", LegacyBranch: u.branch || "" } : {}),

        Marks: formatMarks(u),
        ObjectiveMarks: u.autoMarks ?? "",
        WrittenMarks: u.writtenMarks ?? "",
        FinalMarks: u.manualReviewStatus === "completed" ? u.marks : "",
        EvaluationStatus: u.manualReviewStatus === "completed" ? "Evaluated" : u.manualReviewStatus === "pending" ? "Pending evaluation" : u.manualReviewStatus || "",
        PassFail: u.passStatus || "",

        SubmittedAt: u.submittedAt?.toDate ? u.submittedAt.toDate().toLocaleString() : "N/A",

      };

    });

    const ws = XLSX.utils.json_to_sheet(rows);

    const wb = XLSX.utils.book_new();

    XLSX.utils.book_append_sheet(wb, ws, "Results");

    const buf = XLSX.write(wb, { bookType: "xlsx", type: "array" });

    saveAs(

      new Blob([buf], { type: "application/octet-stream" }),

      `${selectedQuizTitle}_Results.xlsx`

    );

  };

  // ---------------- PRINT SINGLE ----------------

  const handlePrintSingle = (user) => {
    const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

    const win = window.open("", "_blank");

    const date = user.submittedAt?.toDate ? user.submittedAt.toDate().toLocaleString() : "N/A";

    const attempted = getAttempted(user);

    const total = getTotalQuestions(user);

    const hasQuestions = Array.isArray(user.questions) && user.questions.length > 0;

    const questionsHtml = hasQuestions

      ? user.questions

          .map((q) => {

            const chosen = user.answers?.[q.id];

            const isNewFormat =

              Array.isArray(q.options) && typeof q.options?.[0] === "object";

            const correctKey = q.answerKey || null;

            const renderOptText = (opt) => {

              if (typeof opt === "string") return opt; // old

              return `${opt.key}. ${opt.en || ""}`; // new (english only)

            };

            const optKey = (opt) => {

              if (typeof opt === "string") return opt;

              return opt.key;

            };

            const opts = (q.options || [])

              .map((opt) => {

                const key = optKey(opt);

                const isCorrect = isNewFormat ? correctKey === key : q.answer === opt;

                const isChosen = chosen === key;

                return `<li style="margin:6px 0;">

                  ${esc(renderOptText(opt))}

                  ${isCorrect ? " ✅ <b>(Correct)</b>" : ""}

                  ${isChosen ? " <b>(Your Answer)</b>" : ""}

                </li>`;

              })

              .join("");

            const questionText = q.q || q.q_en || "";

            return `

              <div style="border:1px solid #ddd; padding:12px; border-radius:10px; margin:10px 0;">

                <p style="margin:0 0 8px 0;"><b>Q${q.sourceQuestion || q.id}:</b> ${esc(questionText)}</p>

                <ol style="margin:0 0 8px 18px; padding:0;">

                  ${opts}

                </ol>

                <p style="margin:0;"><b>Your Answer:</b> ${esc(chosen || "Not Answered")}</p>
                ${user.gradingVersion === 2 ? `<p>Marks: ${q.manualReview ? (user.manualMarks?.[q.id] ?? "Pending") : (chosen === q.answerKey ? q.points : 0)} / ${q.points}</p>` : ""}

              </div>

            `;

          })

          .join("")

      : `

        <h3 style="margin-top:16px;">Answers:</h3>

        <ul>

          ${Object.entries(user.answers || {})

            .map(([id, ans]) => `<li><b>Q${id}:</b> ${esc(ans)}</li>`)

            .join("")}

        </ul>

      `;

    win.document.write(`

      <html>

      <head>

        <title>Print Quiz Submission</title>

        <style>

          body { font-family: Arial; padding: 20px; line-height: 1.6; }

          h2 { margin-bottom: 10px; }

          .box { border: 1px solid #ddd; padding: 14px; border-radius: 10px; }

        </style>

      </head>

      <body>

        <h2>Quiz Submission Details</h2>

        <div class="box">

          <p><b>Quiz Title:</b> ${esc(cleanText(user.quizTitle))}</p>

          <p><b>Name:</b> ${esc(user.name || "")}</p>

          <p><b>Designation:</b> ${esc(user.designation || "")}</p>
          <p><b>Employee ID:</b> ${esc(user.employeeId || "")}</p>

          <p><b>Department:</b> ${esc(user.department || "")}</p>
          ${user.rollNumber ? `<p><b>Legacy Roll Number:</b> ${esc(user.rollNumber)}</p><p><b>Legacy College:</b> ${esc(user.college || "")}</p><p><b>Legacy Branch:</b> ${esc(user.branch || "")}</p>` : ""}

          <p><b>Marks:</b> ${formatMarks(user)}</p>

          <p><b>Submitted At:</b> ${date}</p>

        </div>

        <h3 style="margin-top:16px;">${hasQuestions ? "Questions & Answers" : ""}</h3>

        ${questionsHtml}

      </body>

      </html>

    `);

    win.document.close();

    win.print();

  };

  // ---------------- DELETE SINGLE ----------------

  const handleDeleteSingle = async (user) => {

    const ok = window.confirm(

      `Delete this result?\n\nName: ${user.name}\nQuiz: ${cleanText(user.quizTitle)}`

    );

    if (!ok) return;

    try {

      setDeletingId(user.id);

      await deleteDoc(doc(db, "quizResults", user.id));

      setResults((prev) => prev.filter((r) => r.id !== user.id));

      if (selectedAnswers?.id === user.id) setSelectedAnswers(null);

    } catch (err) {

      console.error("Delete single error:", err);

      alert("Failed to delete. Check console.");

    } finally {

      setDeletingId(null);

    }

  };

  // ---------------- DELETE QUIZ WISE ----------------

  const handleDeleteQuizWise = async () => {

    if (!selectedQuizTitle) return alert("Select a quiz title first!");

    const ok = window.confirm(

      `⚠️ This will delete ALL results for:\n\n"${cleanText(

        selectedQuizTitle

      )}"\n\nThis action cannot be undone. Continue?`

    );

    if (!ok) return;

    setDeletingQuiz(true);

    try {

      const cleanedTitle = cleanText(selectedQuizTitle);

      const qRef = query(

        collection(db, "quizResults"),

        where("quizTitle", "==", cleanedTitle)

      );

      const snap = await getDocs(qRef);

      if (snap.empty) {

        alert("No results found to delete for this quiz.");

        setDeletingQuiz(false);

        return;

      }

      let batch = writeBatch(db);

      let opCount = 0;

      let totalDeleted = 0;

      for (const d of snap.docs) {

        batch.delete(d.ref);

        opCount += 1;

        totalDeleted += 1;

        if (opCount === 500) {

          await batch.commit();

          batch = writeBatch(db);

          opCount = 0;

        }

      }

      if (opCount > 0) await batch.commit();

      setResults([]);

      setSelectedAnswers(null);

      await fetchQuizTitles();

      alert(`Deleted ${totalDeleted} results for "${cleanedTitle}".`);

    } catch (err) {

      console.error("Delete quiz wise error:", err);

      alert("Failed to delete quiz results. Check console.");

    }

    setDeletingQuiz(false);

  };

  // ---------------- UI ----------------

  if (!isAuthenticated)

    return (

      <div style={styles.loginContainer}>

        <div style={styles.loginCard}>

          <div style={styles.brandRow}>

            <div style={styles.brandLogo}>QZ</div>

            <div>

              <h2 style={{ margin: 0 }}>Admin Login</h2>

              <p style={styles.subText}>Secure access for the results dashboard</p>

            </div>

          </div>

          <input

            type="password"

            placeholder="Enter password"

            value={passwordInput}

            onChange={(e) => {

              setPasswordInput(e.target.value);

              setPasswordError("");

            }}

            style={styles.passwordInput}

          />

          <button onClick={handleLogin} style={styles.primaryBtn}>

            Login

          </button>

          {passwordError && <p style={styles.errorText}>{passwordError}</p>}

        </div>

      </div>

    );

  return (

    <div style={styles.page}>

      <div style={styles.topBar}>

        <div>

          <div style={styles.titleRow}>

            <h1 style={styles.pageTitle}>📊 Results Dashboard (Employee Training Assessment)</h1>

            <span style={styles.badge}>

              {selectedQuizTitle ? cleanText(selectedQuizTitle) : "No Quiz Selected"}

            </span>

          </div>

          <p style={styles.subText2}>

            Load results, view answers, print, export, and delete securely.

          </p>

        </div>

        <div style={styles.actionsRight}>

          <button

            style={{

              ...styles.dangerBtn,

              opacity: deletingQuiz || loading ? 0.6 : 1,

              cursor: deletingQuiz || loading ? "not-allowed" : "pointer",

            }}

            onClick={handleDeleteQuizWise}

            disabled={deletingQuiz || loading}

            title="Delete all results for selected quiz"

          >

            {deletingQuiz ? "Deleting..." : "🗑 Delete Quiz Results"}

          </button>

        </div>

      </div>

      <div style={styles.card}>

        {/* QUIZ SELECTOR */}

        <div style={styles.filters}>

          <div style={styles.selectWrap}>

            <span style={styles.label}>Quiz Title</span>

            <select

              value={selectedQuizTitle}

              onChange={(e) => setSelectedQuizTitle(e.target.value)}

              style={styles.dropdown}

            >

              <option value="">-- Select Quiz Title --</option>

              {quizTitles.map((title) => (

                <option key={title} value={title}>

                  {cleanText(title)}

                </option>

              ))}

            </select>

          </div>

          <button

            style={{

              ...styles.primaryBtn,

              opacity: loading ? 0.6 : 1,

              cursor: loading ? "not-allowed" : "pointer",

            }}

            onClick={fetchResultsByTitle}

            disabled={loading}

          >

            {loading ? "Loading..." : "Load Results"}

          </button>

          <button

            style={{

              ...styles.secondaryBtn,

              opacity: results.length === 0 ? 0.5 : 1,

              cursor: results.length === 0 ? "not-allowed" : "pointer",

            }}

            onClick={exportToExcel}

            disabled={results.length === 0}

          >

            ⬇ Export Excel

          </button>

        </div>

        {/* CONTENT */}

        {loading ? (

          <p style={styles.infoText}>Loading...</p>

        ) : results.length === 0 ? (

          <div style={styles.emptyState}>

            <div style={styles.emptyIcon}>📄</div>

            <h3 style={{ margin: "6px 0" }}>No results found</h3>

            <p style={styles.muted}>

              Select a quiz title and click <b>Load Results</b>.

            </p>

          </div>

        ) : (

          <div style={styles.tableWrap}>

            <table style={styles.table}>

              <thead>

                <tr>

                  <th style={styles.th}>Name</th>

                  <th style={styles.th}>Employee ID</th>

                  <th style={styles.th}>Designation</th>
                  <th style={styles.th}>Department</th>

                  <th style={styles.th}>Marks</th>

                  <th style={styles.th}>Submitted At</th>

                  <th style={styles.th}>Actions</th>

                </tr>

              </thead>

              <tbody>

                {results.map((r) => {

                  const attempted = getAttempted(r);

                  const total = getTotalQuestions(r);

                  return (

                    <tr key={r.id} style={styles.tr}>

                      <td style={styles.tdStrong}>

                        <div style={styles.nameCell}>

                          <div style={styles.avatar}>

                            {(r.name || "U").trim().charAt(0).toUpperCase()}

                          </div>

                          <div>

                            <div style={styles.nameText}>{r.name}</div>

                            <div style={styles.smallText}>{cleanText(r.quizTitle)}</div>

                          </div>

                        </div>

                      </td>

                      <td style={styles.td}>{r.employeeId || "—"}</td>

                      <td style={styles.td}>{r.designation || "—"}</td>
                      <td style={styles.td}>{r.department || "—"}</td>

                      <td style={styles.td}>

                        <span style={styles.marksPill}>

                          {formatMarks(r)}

                        </span>

                      </td>

                      <td style={styles.td}>

                        {r.submittedAt?.toDate ? r.submittedAt.toDate().toLocaleString() : "N/A"}

                      </td>

                      <td style={styles.td}>

                        <div style={styles.btnRow}>

                          <button

                            style={styles.viewBtn}

                            onClick={() => {

                              openReview(r, false);

                            }}

                          >

                            View

                          </button>

                          {r.gradingVersion === 2 && r.attemptStatus === "submitted" && (
                            <button style={r.manualReviewStatus === "completed" ? styles.evaluatedBtn : styles.evaluateBtn} onClick={() => openReview(r, true, true)} title={r.manualReviewStatus === "completed" ? "Evaluation saved. Click to review or edit marks." : "Evaluate written answers"}>
                              {r.manualReviewStatus === "completed" ? "✓ Evaluated" : "Evaluate"}
                            </button>
                          )}

                          <button

                            style={styles.questionsBtn}

                            onClick={() => {

                              openReview(r);

                            }}

                          >

                            ❓ Questions

                          </button>

                          <button style={styles.printBtn} onClick={() => handlePrintSingle(r)}>

                            🖨 Print

                          </button>

                          <button

                            style={{

                              ...styles.deleteBtn,

                              opacity: deletingId === r.id ? 0.6 : 1,

                              cursor: deletingId === r.id ? "not-allowed" : "pointer",

                            }}

                            onClick={() => handleDeleteSingle(r)}

                            disabled={deletingId === r.id}

                          >

                            {deletingId === r.id ? "Deleting..." : "🗑 Delete"}

                          </button>

                        </div>

                      </td>

                    </tr>

                  );

                })}

              </tbody>

            </table>

          </div>

        )}

        {/* MODAL */}

        {selectedAnswers && (

          <div style={styles.modalOverlay} onClick={() => setSelectedAnswers(null)}>

            <div role="dialog" aria-modal="true" aria-label={evaluationMode ? "Evaluate written answers" : "User answers"} style={styles.modal} onClick={(e) => e.stopPropagation()}>

              <div style={styles.modalHeader}>

                <div>

                  <h2 style={{ margin: 0 }}>

                    {evaluationMode ? "Evaluate Written Answers" : showQuestions ? "Questions & Answers" : "User Answers"}

                  </h2>

                  <p style={styles.muted}>

                    {selectedAnswers.name} • {selectedAnswers.employeeId || "—"} • {selectedAnswers.designation || "—"} •{" "}

                    {selectedAnswers.department || "—"}

                  </p>

                </div>

                <button style={styles.xBtn} onClick={() => setSelectedAnswers(null)}>

                  ✕

                </button>

              </div>

              <div style={styles.modalBody}>

                <div style={styles.metaGrid}>

                  <div style={styles.metaCard}>

                    <div style={styles.metaLabel}>Designation</div>

                    <div style={styles.metaValue}>{selectedAnswers.designation || "—"}</div>

                  </div>

                  <div style={styles.metaCard}>

                    <div style={styles.metaLabel}>Department</div>

                    <div style={styles.metaValue}>{selectedAnswers.department || "—"}</div>

                  </div>

                  <div style={styles.metaCard}>

                    <div style={styles.metaLabel}>Employee ID</div>
                    <div style={styles.metaValue}>{selectedAnswers.employeeId || "—"}</div>
                  </div>
                  <div style={styles.metaCard}>
                    <div style={styles.metaLabel}>Marks</div>

                    <div style={styles.metaValue}>

                      {formatMarks(selectedAnswers)}

                    </div>

                  </div>

                </div>

                {evaluationMode && (
                  <div style={styles.reviewSummary}>
                    <div><div style={styles.metaLabel}>Objective marks · auto calculated</div><strong style={styles.score}>{selectedAnswers.autoMarks} / {selectedAnswers.autoMaxMarks}</strong></div>
                    <div><div style={styles.metaLabel}>Written marks · saved</div><strong style={styles.score}>{selectedAnswers.writtenMarks ?? "—"} / {selectedAnswers.manualReviewMaxMarks ?? (selectedAnswers.overallMaxMarks - selectedAnswers.autoMaxMarks)}</strong></div>
                    <div><div style={styles.metaLabel}>Evaluation status</div><strong style={{color: selectedAnswers.manualReviewStatus === "completed" ? "#86efac" : "#fcd34d"}}>{selectedAnswers.manualReviewStatus === "completed" ? "Evaluated" : "Pending evaluation"}</strong></div>
                  </div>
                )}
                {selectedAnswers.rollNumber && <p style={styles.muted}>Legacy record: {selectedAnswers.rollNumber} • {selectedAnswers.college || "—"} • {selectedAnswers.branch || "—"}</p>}
                {!showQuestions && (

                  <div style={styles.answersBox}>

                    <h3 style={{ marginTop: 0 }}>Answers</h3>

                    <ul style={styles.answerList}>

                      {Object.entries(selectedAnswers.answers || {}).map(([q, ans]) => (

                        <li key={q} style={styles.answerItem}>

                          <span style={styles.qBadge}>Q{q}</span>

                          <span>{ans}</span>

                        </li>

                      ))}

                    </ul>

                  </div>

                )}

                {showQuestions && (

                  <div style={{ ...styles.answersBox, marginTop: "0px" }}>

                    <h3 style={{ marginTop: 0 }}>{evaluationMode ? "Written responses" : "Questions & Answers"}</h3>
                    {evaluationMode && <p style={{...styles.muted, marginBottom: 16}}>Review each employee response and enter the awarded marks. Objective marks are calculated automatically.</p>}

                    {Array.isArray(selectedAnswers.questions) ? (

                      selectedAnswers.questions.filter(q => !evaluationMode || q.manualReview).map((q) => {

                        const chosen = selectedAnswers.answers?.[q.id];

                        const isNewFormat =

                          Array.isArray(q.options) && typeof q.options?.[0] === "object";

                        const correctKey = q.answerKey || null;

                        const renderOptText = (opt) => {

                          if (typeof opt === "string") return opt;

                          return `${opt.key}. ${opt.en || ""}`;

                        };

                        const optKey = (opt) => {

                          if (typeof opt === "string") return opt;

                          return opt.key;

                        };

                        const questionText = q.q || q.q_en || "";

                        return (

                          <div key={q.id} style={styles.qBlock}>

                            <div style={styles.qLine}>

                              <span style={styles.qBadge}>Q{q.sourceQuestion || q.id}</span>

                              <span style={{ fontWeight: 700, lineHeight: 1.6, flex: 1 }}>{questionText}</span>
                              {q.manualReview && <span style={styles.pointBadge}>{q.points} mark{q.points !== 1 ? "s" : ""}</span>}

                            </div>

                            <div style={{ marginTop: 8 }}>

                              {(q.options || []).map((opt) => {

                                const key = optKey(opt);

                                const isChosen = chosen === key;

                                const isCorrect = isNewFormat

                                  ? correctKey === key

                                  : q.answer === opt;

                                return (

                                  <div

                                    key={key}

                                    style={{

                                      ...styles.optLine,

                                      ...(isCorrect ? styles.optCorrect : {}),

                                      ...(isChosen ? styles.optChosen : {}),

                                    }}

                                  >

                                    {renderOptText(opt)}

                                    {isCorrect ? " ✅" : ""}

                                    {isChosen ? " (Your answer)" : ""}

                                  </div>

                                );

                              })}

                            </div>

                            <div style={styles.answerMeta}>

                              <div style={styles.responseLabel}>Employee Answer</div><div style={styles.responseText}>{chosen || "Not Answered"}</div>
                              {selectedAnswers.gradingVersion === 2 && (q.manualReview ? <div style={styles.markRow}><label style={styles.markLabel}>Award marks <input type="number" min="0" max={q.points} step="any" disabled={grading} value={gradeDraft[q.id] ?? ""} onChange={e => setGradeDraft(prev => ({...prev, [q.id]: e.target.value}))} style={styles.markInput} /> <span style={styles.muted}>/ {q.points}</span></label></div> : <div>Auto marks: {chosen === q.answerKey ? q.points : 0} / {q.points}</div>)}

                            </div>

                          </div>

                        );

                      })

                    ) : (

                      <p style={styles.muted}>Questions are not available for this attempt.</p>

                    )}

                  </div>

                )}

              </div>
                <div style={styles.modalFooter}>
                  {selectedAnswers.gradingVersion === 2 && selectedAnswers.attemptStatus === "submitted" && <button style={styles.saveReviewBtn} disabled={grading} onClick={saveReview}>{grading ? "Saving..." : "Save Written Marks & Final Result"}</button>}

                  {!evaluationMode && <button style={styles.secondaryBtn} onClick={() => setShowQuestions((s) => !s)}>

                    {showQuestions ? "Hide Questions" : "Show Questions"}

                  </button>}

                  <button style={styles.printBtn} onClick={() => handlePrintSingle(selectedAnswers)}>

                    🖨 Print

                  </button>

                  <button

                    style={{

                      ...styles.deleteBtn,

                      opacity: deletingId === selectedAnswers.id ? 0.6 : 1,

                      cursor: deletingId === selectedAnswers.id ? "not-allowed" : "pointer",

                    }}

                    onClick={() => handleDeleteSingle(selectedAnswers)}

                    disabled={deletingId === selectedAnswers.id}

                  >

                    {deletingId === selectedAnswers.id ? "Deleting..." : "🗑 Delete Result"}

                  </button>

                  <button style={styles.secondaryBtn} onClick={() => setSelectedAnswers(null)}>

                    Close

                  </button>

                </div>

            </div>

          </div>

        )}

      </div>

      <div style={styles.footerNote}>

        Tip: Quiz-wise delete is powerful — use it only when necessary.

      </div>

    </div>

  );

}

// -------------------- STYLES (same look & feel) ------------------------

const styles = {
  evaluatedBtn: { padding: "8px 12px", borderRadius: 10, border: "1px solid #86efac", background: "#dcfce7", color: "#166534", cursor: "pointer", fontWeight: 800 },
  evaluateBtn: { padding: "8px 12px", borderRadius: 10, border: "1px solid #34d399", background: "#047857", color: "#fff", cursor: "pointer", fontWeight: 800 },
  saveReviewBtn: { padding: "12px 18px", borderRadius: 10, border: "1px solid #34d399", background: "#047857", color: "#fff", cursor: "pointer", fontWeight: 800 },
  reviewSummary: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 18, background: "#162c3b", border: "1px solid #31516a", borderRadius: 14, padding: 20, marginBottom: 20 },
  score: { display: "block", fontSize: 25, marginTop: 6, fontVariantNumeric: "tabular-nums" },
  pointBadge: { flexShrink: 0, padding: "4px 9px", background: "#293b50", color: "#dbeafe", borderRadius: 7, fontSize: 12, fontWeight: 700 },
  responseLabel: { fontSize: 11, textTransform: "uppercase", letterSpacing: 1, color: "#93c5fd", fontWeight: 800, marginBottom: 8 },
  responseText: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.7, color: "#f1f5f9" },
  markRow: { display: "flex", justifyContent: "flex-end", borderTop: "1px solid #334155", paddingTop: 14, marginTop: 14 },
  markLabel: { display: "flex", alignItems: "center", gap: 10, fontWeight: 700 },
  markInput: { width: 86, padding: "10px 12px", borderRadius: 8, border: "1px solid #60a5fa", background: "#0f172a", color: "#fff", fontSize: 17, fontWeight: 700 },

  loginContainer: {

    minHeight: "100vh",

    background:

      "radial-gradient(circle at 10% 10%, #0f172a 0%, #111827 35%, #0b1220 100%)",

    display: "flex",

    alignItems: "center",

    justifyContent: "center",

    padding: "24px",

    color: "#e5e7eb",

  },

  loginCard: {

    width: "min(520px, 100%)",

    background: "rgba(255,255,255,0.06)",

    border: "1px solid rgba(255,255,255,0.10)",

    borderRadius: "18px",

    padding: "18px",

    boxShadow: "0 20px 60px rgba(0,0,0,0.35)",

    backdropFilter: "blur(10px)",

  },

  brandRow: { display: "flex", alignItems: "center", gap: "12px", marginBottom: "12px" },

  brandLogo: {

    width: "44px",

    height: "44px",

    borderRadius: "14px",

    display: "grid",

    placeItems: "center",

    fontWeight: 900,

    color: "#fff",

    background: "linear-gradient(135deg, rgba(16,185,129,0.9), rgba(59,130,246,0.8))",

    border: "1px solid rgba(255,255,255,0.20)",

  },

  subText: { margin: "4px 0 0 0", color: "rgba(229,231,235,0.75)", fontSize: "13px" },

  passwordInput: {

    width: "100%",

    padding: "12px 12px",

    borderRadius: "12px",

    border: "1px solid rgba(255,255,255,0.12)",

    outline: "none",

    background: "rgba(17,24,39,0.55)",

    color: "#e5e7eb",

    marginTop: "10px",

    marginBottom: "10px",

  },

  errorText: { color: "#fecaca", marginTop: "10px", fontWeight: 800 },

  page: {

    minHeight: "100vh",

    background:

      "radial-gradient(circle at 10% 10%, #0f172a 0%, #111827 35%, #0b1220 100%)",

    padding: "26px",

    color: "#e5e7eb",

  },

  topBar: {

    maxWidth: "1250px",

    margin: "0 auto 16px auto",

    display: "flex",

    justifyContent: "space-between",

    alignItems: "flex-start",

    gap: "14px",

  },

  titleRow: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" },

  pageTitle: { margin: 0, fontSize: "28px", letterSpacing: "0.2px" },

  badge: {

    padding: "6px 10px",

    borderRadius: "999px",

    background: "rgba(255,255,255,0.08)",

    border: "1px solid rgba(255,255,255,0.12)",

    fontSize: "12px",

  },

  subText2: { margin: "6px 0 0 0", color: "rgba(229,231,235,0.75)", fontSize: "13px" },

  actionsRight: { display: "flex", gap: "10px", alignItems: "center" },

  card: {

    maxWidth: "1250px",

    margin: "0 auto",

    background: "rgba(255,255,255,0.06)",

    border: "1px solid rgba(255,255,255,0.10)",

    borderRadius: "18px",

    padding: "18px",

    boxShadow: "0 20px 60px rgba(0,0,0,0.35)",

    backdropFilter: "blur(10px)",

  },

  filters: {

    display: "flex",

    gap: "12px",

    alignItems: "flex-end",

    flexWrap: "wrap",

    paddingBottom: "14px",

    borderBottom: "1px solid rgba(255,255,255,0.10)",

    marginBottom: "14px",

  },

  selectWrap: { display: "flex", flexDirection: "column", gap: "6px" },

  label: { fontSize: "12px", color: "rgba(229,231,235,0.7)" },

  dropdown: {

    padding: "12px 12px",

    width: "320px",

    borderRadius: "12px",

    border: "1px solid rgba(255,255,255,0.12)",

    outline: "none",

    background: "rgba(17,24,39,0.55)",

    color: "#e5e7eb",

  },

  primaryBtn: {

    padding: "12px 14px",

    borderRadius: "12px",

    border: "1px solid rgba(59,130,246,0.35)",

    background: "linear-gradient(135deg, rgba(59,130,246,0.95), rgba(37,99,235,0.85))",

    color: "#fff",

    cursor: "pointer",

    fontWeight: 700,

  },

  secondaryBtn: {

    padding: "12px 14px",

    borderRadius: "12px",

    border: "1px solid rgba(255,255,255,0.14)",

    background: "rgba(255,255,255,0.06)",

    color: "#fff",

    cursor: "pointer",

    fontWeight: 700,

  },

  dangerBtn: {

    padding: "12px 14px",

    borderRadius: "12px",

    border: "1px solid rgba(239,68,68,0.35)",

    background: "linear-gradient(135deg, rgba(239,68,68,0.95), rgba(220,38,38,0.85))",

    color: "#fff",

    cursor: "pointer",

    fontWeight: 800,

  },

  tableWrap: { width: "100%", overflowX: "auto" },

  table: {

    width: "100%",

    borderCollapse: "separate",

    borderSpacing: "0",

    overflow: "hidden",

    borderRadius: "14px",

  },

  th: {

    textAlign: "left",

    padding: "14px 12px",

    fontWeight: 800,

    fontSize: "13px",

    background: "rgba(255,255,255,0.08)",

    borderBottom: "1px solid rgba(255,255,255,0.10)",

    position: "sticky",

    top: 0,

    backdropFilter: "blur(10px)",

    color: "rgba(255,255,255,0.92)",

  },

  tr: { background: "rgba(255,255,255,0.03)" },

  td: {

    padding: "12px",

    borderBottom: "1px solid rgba(255,255,255,0.08)",

    color: "rgba(229,231,235,0.92)",

    fontSize: "13px",

    verticalAlign: "middle",

  },

  tdStrong: {

    padding: "12px",

    borderBottom: "1px solid rgba(255,255,255,0.08)",

    color: "#fff",

    fontSize: "13px",

    verticalAlign: "middle",

    fontWeight: 700,

  },

  nameCell: { display: "flex", alignItems: "center", gap: "10px" },

  avatar: {

    height: "36px",

    width: "36px",

    borderRadius: "12px",

    display: "grid",

    placeItems: "center",

    background: "linear-gradient(135deg, rgba(16,185,129,0.9), rgba(59,130,246,0.8))",

    color: "#fff",

    fontWeight: 900,

    border: "1px solid rgba(255,255,255,0.20)",

  },

  nameText: { fontWeight: 800, lineHeight: 1.1 },

  smallText: { fontSize: "12px", color: "rgba(229,231,235,0.65)", marginTop: "2px" },

  marksPill: {

    display: "inline-block",

    padding: "6px 10px",

    borderRadius: "999px",

    background: "rgba(59,130,246,0.16)",

    border: "1px solid rgba(59,130,246,0.25)",

    fontWeight: 800,

    color: "#dbeafe",

    fontSize: "12px",

  },

  btnRow: { display: "flex", gap: "8px", flexWrap: "wrap" },

  viewBtn: {

    padding: "8px 10px",

    borderRadius: "10px",

    border: "1px solid rgba(255,255,255,0.14)",

    background: "rgba(255,255,255,0.06)",

    color: "#fff",

    cursor: "pointer",

    fontWeight: 800,

  },

  questionsBtn: {

    padding: "8px 10px",

    borderRadius: "10px",

    border: "1px solid rgba(59,130,246,0.35)",

    background: "rgba(59,130,246,0.18)",

    color: "#dbeafe",

    cursor: "pointer",

    fontWeight: 900,

  },

  printBtn: {

    padding: "8px 10px",

    borderRadius: "10px",

    border: "1px solid rgba(255,255,255,0.14)",

    background: "rgba(17,24,39,0.55)",

    color: "#fff",

    cursor: "pointer",

    fontWeight: 800,

  },

  deleteBtn: {

    padding: "8px 10px",

    borderRadius: "10px",

    border: "1px solid rgba(239,68,68,0.35)",

    background: "rgba(239,68,68,0.18)",

    color: "#fecaca",

    cursor: "pointer",

    fontWeight: 900,

  },

  emptyState: { padding: "34px 10px", textAlign: "center" },

  emptyIcon: {

    fontSize: "34px",

    width: "60px",

    height: "60px",

    borderRadius: "18px",

    margin: "0 auto 10px auto",

    display: "grid",

    placeItems: "center",

    background: "rgba(255,255,255,0.06)",

    border: "1px solid rgba(255,255,255,0.10)",

  },

  muted: { color: "rgba(229,231,235,0.65)", margin: 0 },

  infoText: { color: "rgba(229,231,235,0.75)" },

  modalOverlay: {
    boxSizing: "border-box",

    position: "fixed",

    top: 0,

    left: 0,

    width: "100%",

    height: "100%",

    background: "rgba(0,0,0,0.6)",

    display: "flex",

    justifyContent: "center",

    alignItems: "center",

    padding: "16px",

    zIndex: 50,

  },

  modal: {

    width: "min(1050px, 100%)",
    maxHeight: "92vh",
    display: "flex",
    flexDirection: "column",
    boxSizing: "border-box",

    background: "#111c2e",

    border: "1px solid rgba(255,255,255,0.12)",

    borderRadius: "18px",

    boxShadow: "0 25px 80px rgba(0,0,0,0.55)",

    overflow: "hidden",

    color: "#e5e7eb",

  },

  modalHeader: {

    padding: "14px 16px",

    borderBottom: "1px solid rgba(255,255,255,0.10)",

    display: "flex",

    alignItems: "center",

    justifyContent: "space-between",

    gap: "12px",

  },

  xBtn: {

    width: "40px",

    height: "40px",

    borderRadius: "12px",

    border: "1px solid rgba(255,255,255,0.12)",

    background: "rgba(255,255,255,0.06)",

    color: "#fff",

    cursor: "pointer",

    fontWeight: 900,

  },

  modalBody: { padding: "22px", overflowY: "auto", minHeight: 0, flex: 1 },

  metaGrid: {

    display: "grid",

    gridTemplateColumns: "repeat(auto-fit, minmax(155px, 1fr))",

    gap: "10px",

    marginBottom: "14px",

  },

  metaCard: {

    padding: "12px",

    borderRadius: "14px",

    background: "rgba(255,255,255,0.05)",

    border: "1px solid rgba(255,255,255,0.10)",

  },

  metaLabel: { fontSize: "12px", color: "rgba(229,231,235,0.65)" },

  metaValue: { fontSize: "13px", fontWeight: 900, marginTop: "4px" },

  answersBox: {

    padding: "12px",

    borderRadius: "14px",

    background: "rgba(255,255,255,0.05)",

    border: "1px solid rgba(255,255,255,0.10)",

  },

  answerList: { margin: 0, paddingLeft: "0", listStyle: "none" },

  answerItem: {

    display: "flex",

    gap: "10px",

    padding: "10px",

    borderRadius: "12px",

    border: "1px solid rgba(255,255,255,0.08)",

    background: "rgba(0,0,0,0.12)",

    marginBottom: "8px",

    alignItems: "flex-start",

  },

  qBadge: {

    padding: "4px 10px",

    borderRadius: "999px",

    background: "rgba(16,185,129,0.18)",

    border: "1px solid rgba(16,185,129,0.28)",

    color: "#bbf7d0",

    fontWeight: 900,

    fontSize: "12px",

    whiteSpace: "nowrap",

    marginTop: "1px",

  },

  modalFooter: {
    padding: "14px 22px",
    borderTop: "1px solid #334155",
    background: "#111c2e",
    flexShrink: 0,
    display: "flex",

    gap: "10px",

    justifyContent: "flex-end",

    flexWrap: "wrap",

    marginTop: "14px",

  },

  qBlock: {

    padding: "20px",

    borderRadius: "14px",

    border: "1px solid rgba(255,255,255,0.10)",

    background: "rgba(0,0,0,0.10)",

    marginBottom: "10px",

  },

  qLine: { display: "flex", gap: "10px", alignItems: "flex-start" },

  optLine: {

    padding: "8px 10px",

    borderRadius: "12px",

    border: "1px solid rgba(255,255,255,0.08)",

    background: "rgba(255,255,255,0.04)",

    marginBottom: "8px",

    fontSize: "13px",

  },

  optCorrect: {

    border: "1px solid rgba(34,197,94,0.35)",

    background: "rgba(34,197,94,0.12)",

  },

  optChosen: {

    border: "1px solid rgba(251,191,36,0.35)",

    background: "rgba(251,191,36,0.10)",

  },

  answerMeta: {

    marginTop: 8,

    fontSize: "13px",

    color: "rgba(229,231,235,0.92)",

  },

  footerNote: {

    maxWidth: "1250px",

    margin: "14px auto 0 auto",

    color: "rgba(229,231,235,0.65)",

    fontSize: "12px",

    textAlign: "center",

  },

};