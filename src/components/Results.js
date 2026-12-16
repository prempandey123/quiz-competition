import { useState, useRef } from "react";
import { db } from "../firebase";
import { collection, getDocs, query, where, deleteDoc, doc, writeBatch, runTransaction, serverTimestamp } from "firebase/firestore";
import * as XLSX from "xlsx";
import { saveAs } from "file-saver";

const ABB_TITLE = "Hero Steels – ABB AC500 PLC & Automation Builder Technical Quiz";
const STUDENT_ABB_TITLE = `${ABB_TITLE} (Student Assessment)`;
// Existing login retained for drop-in compatibility. This is not server-side authentication.
const allowedPasswords = ["admin123", "secret456"];
const cleanText = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
const isABBTitle = title => [ABB_TITLE, STUDENT_ABB_TITLE].includes(cleanText(title));
const participantTypeOf = r => r.participantType === "student" || r.participantType === "employee" ? r.participantType : r.employeeId ? "employee" : (r.rollNumber || r.college || r.branch) ? "student" : "unknown";
const isStudent = r => participantTypeOf(r) === "student";
const matchesType = (r,type) => type === "all" || participantTypeOf(r) === type;
const participantLabel = r => ({student:"Student",employee:"Employee",unknown:"Unknown"}[participantTypeOf(r)]);
const identityFields = r => isStudent(r) ? [["Roll Number",r.rollNumber],["College",r.college],["Branch",r.branch]] : [["Employee ID",r.employeeId],["Designation",r.designation],["Department",r.department]];
const hasAnswer = (v) => v != null && String(v).trim() !== "";
const questionsOf = (r) => Array.isArray(r.questions) ? r.questions : [];
const writtenOf = (r) => questionsOf(r).filter(q => q.manualReview);
const qNumber = q => q.sourceQuestion || q.id;
const getTotalQuestions = r => questionsOf(r).length || r.totalQuestions || Object.keys(r.answers || {}).length;
const getAttempted = r => Object.values(r.answers || {}).filter(hasAnswer).length;
const isStarted = r => r.attemptStatus === "started";
const isV2 = r => r.gradingVersion === 2;
const isReviewed = r => r.manualReviewStatus === "completed";
const canReview = r => isV2(r) && r.attemptStatus === "submitted" && writtenOf(r).length > 0;
const displayDate = v => v?.toDate ? v.toDate().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "N/A";
const getPassPercent = r => Number.isFinite(Number(r.passingPercent)) && r.passingPercent != null && Number(r.passingPercent) > 0 && Number(r.passingPercent) <= 100 ? Number(r.passingPercent) : 70;
const optionKey = opt => typeof opt === "string" ? opt : opt.key;
const optionText = opt => typeof opt === "string" ? opt : `${opt.key}. ${opt.en || ""}`;
const correct = (q, value) => {
  if (q.manualReview || !hasAnswer(value)) return false;
  if (q.type === "numeric") {
    const n = Number.parseFloat(String(value).replace(/,/g, "").trim());
    return Number.isFinite(n) && n === q.answerValue;
  }
  return value === (q.answerKey ?? q.answer);
};
const objectiveMarks = (r) => questionsOf(r).reduce((sum, q) => sum + (!q.manualReview && correct(q, r.answers?.[q.id]) ? Number(q.points || 0) : 0), 0);
const objectiveMax = r => r.autoMaxMarks ?? questionsOf(r).filter(q => !q.manualReview).reduce((s,q) => s + Number(q.points || 0), 0);
const writtenMax = r => r.manualReviewMaxMarks ?? writtenOf(r).reduce((s,q) => s + Number(q.points || 0), 0);
const overallMax = r => r.overallMaxMarks ?? (objectiveMax(r) + writtenMax(r));
const statusText = r => isStarted(r) ? "Not submitted" : isReviewed(r) ? "Evaluated" : r.manualReviewStatus === "pending" ? "Pending evaluation" : r.manualReviewStatus || "Submitted";
const formatMarks = r => {
  if (isStarted(r)) return "Not submitted";
  if (isV2(r)) return isReviewed(r) ? `${r.marks} / ${overallMax(r)} (${r.passStatus || "Evaluated"})` : `Objective: ${r.autoMarks ?? objectiveMarks(r)} / ${objectiveMax(r)} | Written pending`;
  if (r.manualReviewStatus === "pending" && r.totalMarks === 0) return `Pending review / ${r.overallMaxMarks || r.manualReviewMaxMarks}`;
  return `${r.marks ?? "—"} / ${r.totalMarks || getTotalQuestions(r) || "—"}`;
};
const submissionText = r => ({ manual: "Manual submission", time_end: "Individual time ended", window_end: "Quiz window closed", screen_switch: "Window switch / minimize", fullscreen_exit: "Fullscreen exit" }[r.submissionReason] || r.submissionReason || "—");
const roundMarks = n => Math.round((n + Number.EPSILON) * 1e8) / 1e8;

// Instructor reference ONLY for the ABB quiz, based on the supplied PDF, pages 4–5.
// Suggested mark allocation (PDF does not prescribe individual point weights).
const ABB_RUBRIC = {
  11: [
    [2, "Correct motor holding circuit in ST or LD. ST example: bMotor := (bMotor OR bStart) AND bStop;"],
    [1, "Momentary NO Start energizes the motor and the parallel Motor contact seals in the output after Start is released."],
    [2, "Physical NC Stop is TRUE when healthy; pressing Stop or losing input power / breaking the wire drops the signal and stops the motor in the described control logic."],
  ],
  12: [
    [2, "Centralized: up to 10 S500/S500-eCo I/O modules beside the CPU on the same DIN rail using the internal 3.3 V serial I/O bus."],
    [2, "Decentralized: remote I/O stations linked via industrial Ethernet using Modbus/TCP or PROFINET and appropriate communication interface / remote bus head."],
    [1, "Shielded Cat 5e/6 cabling and expansion of up to 10 additional I/O modules per remote node, as described in the supplied answer key."],
  ],
  13: [
    [2, "Star grounding: earthed 0 V rail and PE mounting plate; avoid ground loops."],
    [2, "Equipotential bonding between cabinets: minimum 16 mm² conductor and impedance ≤ 10% of shield impedance, as stated in the supplied answer key."],
    [1, "Separate fusing of 24 V DC logic L+/M and field I/O UP/ZP supplies (8 A maximum per terminal unit block per the supplied answer key)."],
  ],
};
const rubricFor = (r,q) => isABBTitle(r.quizTitle) && q.manualReview ? ABB_RUBRIC[qNumber(q)] : null;

// Pure grading logic shared by the transactional write and verification tests.
function buildReviewPatch(current, draft) {
  if (!canReview(current)) throw new Error("This attempt cannot be evaluated.");
  const manualMarks = {};
  for (const q of writtenOf(current)) {
    const max = Number(q.points);
    const raw = draft[q.id];
    const n = Number(raw);
    if (!Number.isFinite(max) || max < 0 || !hasAnswer(raw) || !Number.isFinite(n) || n < 0 || n > max) {
      throw new Error(`Enter marks between 0 and ${q.points} for Q${qNumber(q)}.`);
    }
    if (!hasAnswer(current.answers?.[q.id]) && n !== 0) throw new Error(`Q${qNumber(q)} was not answered; award 0 marks.`);
    manualMarks[q.id] = n;
  }
  const autoMarks = objectiveMarks(current);
  const writtenMarks = roundMarks(Object.values(manualMarks).reduce((s,n) => s+n, 0));
  const marks = roundMarks(autoMarks + writtenMarks);
  const max = Number(overallMax(current));
  if (!Number.isFinite(max) || max <= 0 || marks > max) throw new Error("Invalid total marks in this record.");
  const passingPercent = getPassPercent(current);
  return { autoMarks, manualMarks, writtenMarks, marks, manualReviewStatus: "completed", passStatus: marks >= max * passingPercent / 100 ? "Pass" : "Fail" };
}

export default function ResultsPCM_Aptitude() {
  const [results, setResults] = useState([]);
  const [quizTitles, setQuizTitles] = useState([]);
  const [selectedQuizTitle, setSelectedQuizTitle] = useState("");
  const [participantFilter, setParticipantFilter] = useState("all");
  const [loading, setLoading] = useState(false);
  const [selectedAnswers, setSelectedAnswers] = useState(null);
  const [evaluationMode, setEvaluationMode] = useState(false);
  const [gradeDraft, setGradeDraft] = useState({});
  const [grading, setGrading] = useState(false);
  const [showQuestions, setShowQuestions] = useState(false);
  const [showRubric, setShowRubric] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [deletingId, setDeletingId] = useState(null);
  const [deletingQuiz, setDeletingQuiz] = useState(false);
  const gradeLock = useRef(false);

  const fetchQuizTitles = async () => {
    setLoading(true);
    try {
      const snapshot = await getDocs(collection(db, "quizResults"));
      // Preserve exact stored titles for Firestore equality queries.
      const titles = [...new Set(snapshot.docs.map(d => d.data().quizTitle).filter(t => typeof t === "string" && t.trim()))].sort((a,b) => a.localeCompare(b));
      setQuizTitles(titles);
    } catch (err) { console.error(err); alert("Unable to load quiz titles. Check Firestore permissions and connection."); }
    finally { setLoading(false); }
  };
  const handleLogin = async () => {
    if (!allowedPasswords.includes(passwordInput.trim())) { setPasswordError("Invalid password!"); return; }
    setPasswordInput(""); setPasswordError(""); setIsAuthenticated(true);
    await fetchQuizTitles();
  };
  const fetchResultsByTitle = async () => {
    if (!selectedQuizTitle) return alert("Please select a quiz title.");
    setLoading(true); setResults([]); setSelectedAnswers(null);
    try {
      const snap = await getDocs(query(collection(db,"quizResults"), where("quizTitle","==",selectedQuizTitle)));
      const list = snap.docs.map(d => ({ ...d.data(), id: d.id }));
      list.sort((a,b) => (b.submittedAt?.seconds ?? b.startedAt?.seconds ?? 0) - (a.submittedAt?.seconds ?? a.startedAt?.seconds ?? 0));
      setResults(list.filter(r => matchesType(r, participantFilter)));
    } catch (err) { console.error(err); alert("Failed to fetch results. Check console."); }
    finally { setLoading(false); }
  };
  const openReview = (record, show = true, evaluate = false) => {
    if (gradeLock.current) return;
    setEvaluationMode(evaluate && canReview(record));
    setGradeDraft(Object.fromEntries(writtenOf(record).map(q => [q.id, record.manualMarks?.[q.id] ?? (hasAnswer(record.answers?.[q.id]) ? "" : 0)])));
    setSelectedAnswers(record); setShowQuestions(show || isV2(record)); setShowRubric(true);
  };
  const closeReview = () => { if (!gradeLock.current) setSelectedAnswers(null); };
  const saveReview = async () => {
    if (!isAuthenticated || gradeLock.current || !evaluationMode || !selectedAnswers || !canReview(selectedAnswers)) return;
    const record = selectedAnswers;
    const draft = { ...gradeDraft };
    try { buildReviewPatch(record,draft); } catch (err) { alert(err.message); return; }
    gradeLock.current = true; setGrading(true);
    try {
      const patch = await runTransaction(db, async tx => {
        const ref = doc(db,"quizResults",record.id);
        const snap = await tx.get(ref);
        if (!snap.exists()) throw new Error("Result no longer exists.");
        const current = snap.data();
        if (JSON.stringify(current.manualMarks || {}) !== JSON.stringify(record.manualMarks || {}) || current.manualReviewStatus !== record.manualReviewStatus) throw new Error("This result was changed by another reviewer. Reload results before saving.");
        const next = buildReviewPatch(current,draft);
        tx.update(ref,{...next,reviewedAt:serverTimestamp()});
        return next;
      });
      setResults(prev => prev.map(r => r.id === record.id ? {...r,...patch} : r));
      setSelectedAnswers(prev => prev?.id === record.id ? {...prev,...patch} : prev);
      setGradeDraft(patch.manualMarks);
      alert("Written marks and final result saved successfully.");
    } catch (err) { console.error(err); alert(`Unable to save marks: ${err.message || "Check Firestore permissions and connection."}`); }
    finally { gradeLock.current = false; setGrading(false); }
  };

  const exportToExcel = () => {
    if (!results.length) return alert("No data to export!");
    const hasStudents = results.some(isStudent);
    const hasEmployees = results.some(r => !isStudent(r));
    const exportIdentity = r => ({...(hasStudents ? {RollNumber:r.rollNumber || "",College:r.college || "",Branch:r.branch || ""} : {}), ...(hasEmployees ? {EmployeeID:r.employeeId || "",Designation:r.designation || "",Department:r.department || ""} : {})});
    const isABB = isABBTitle(selectedQuizTitle);
    const rows = results.map(r => ({
      QuizTitle: cleanText(r.quizTitle), ParticipantType: participantLabel(r), Name: r.name || "", ...exportIdentity(r),
      TotalQuestions: isStarted(r) && !getTotalQuestions(r) ? "" : getTotalQuestions(r), Attempted: isStarted(r) ? "" : getAttempted(r),
      Marks: formatMarks(r), ObjectiveMarks: !isStarted(r) ? r.autoMarks ?? "" : "", ObjectiveMax: !isStarted(r) && isV2(r) ? objectiveMax(r) : "",
      ...(isABB ? Object.fromEntries([11,12,13].map(id => [`Q${id}Marks`,isReviewed(r) ? r.manualMarks?.[id] ?? "" : ""])) : {}),
      WrittenMarks: isReviewed(r) ? r.writtenMarks ?? "" : "", WrittenMax: !isStarted(r) && isV2(r) ? writtenMax(r) : "",
      FinalMarks: isReviewed(r) ? r.marks : (!isV2(r) && !isStarted(r) && r.manualReviewStatus !== "pending" ? r.marks ?? "" : ""),
      TotalMarks: !isStarted(r) && isV2(r) ? overallMax(r) : r.totalMarks ?? "", Percentage: !isStarted(r) && (isReviewed(r) || (!isV2(r) && r.manualReviewStatus !== "pending")) && Number.isFinite(r.marks) && (isV2(r) ? overallMax(r) : (r.totalMarks || getTotalQuestions(r))) > 0 ? roundMarks(r.marks/(isV2(r) ? overallMax(r) : (r.totalMarks || getTotalQuestions(r)))*100) : "",
      PassingPercent: isV2(r) ? getPassPercent(r) : "", EvaluationStatus: statusText(r), PassFail: isReviewed(r) || !isV2(r) ? r.passStatus || "" : "",
      AttemptStatus: r.attemptStatus || "", SubmissionReason: submissionText(r), SubmittedAt: displayDate(r.submittedAt),
    }));
    const writtenRows = results.flatMap(r => writtenOf(r).map(q => ({
      ParticipantType:participantLabel(r),Name:r.name || "",...exportIdentity(r),Question:`Q${qNumber(q)}`,QuestionText:q.q_en || q.q || "",
      ParticipantAnswer:r.answers?.[q.id] ?? "",AwardedMarks:r.manualMarks?.[q.id] ?? "",MaximumMarks:q.points,EvaluationStatus:statusText(r),
    })));
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = Object.keys(rows[0]).map(k => ({wch:k === "QuizTitle" ? 54 : k === "Marks" ? 38 : k === "Name" || k === "Department" ? 24 : 18}));
    XLSX.utils.book_append_sheet(wb,ws,"Results");
    if (writtenRows.length) {
      const w = XLSX.utils.json_to_sheet(writtenRows);
      w["!cols"] = Object.keys(writtenRows[0]).map(k => ({wch:k === "QuestionText" ? 65 : k === "ParticipantAnswer" ? 75 : k === "College" || k === "Name" ? 28 : 18}));
      XLSX.utils.book_append_sheet(wb,w,"Written Answers");
    }
    const buf = XLSX.write(wb,{bookType:"xlsx",type:"array"});
    saveAs(new Blob([buf],{type:"application/octet-stream"}),`${cleanText(selectedQuizTitle).replace(/[\\/:*?"<>|]/g,"_")}_${participantFilter}_Results.xlsx`);
  };

  const handlePrintSingle = r => {
    const esc = v => String(v ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
    const win = window.open("","_blank");
    if (!win) return alert("Please allow pop-ups to print this result.");
    const qs = questionsOf(r);
    const qHtml = qs.length ? qs.map(q => {
      const chosen = r.answers?.[q.id];
      const options = (q.options || []).map(opt=>`<li>${esc(optionText(opt))}${correct(q,optionKey(opt)) ? " <b>(Correct)</b>" : ""}${chosen === optionKey(opt) ? " <b>(Participant answer)</b>" : ""}</li>`).join("");
      const awarded = q.manualReview ? r.manualMarks?.[q.id] ?? "Pending" : correct(q,chosen) ? (q.points ?? 1) : 0;
      return `<section><b>Q${esc(qNumber(q))}. ${esc(q.q_en || q.q || "")}</b>${options ? `<ul>${options}</ul>` : ""}<p><b>Participant answer:</b></p><div class="response">${esc(hasAnswer(chosen) ? chosen : "Not Answered")}</div>${!isStarted(r) ? `<p><b>Marks:</b> ${esc(awarded)} / ${esc(q.points ?? 1)}</p>` : ""}</section>`;
    }).join("") : Object.entries(r.answers || {}).map(([k,v])=>`<section>Q${esc(k)}: ${esc(v)}</section>`).join("");
    win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Quiz Submission</title><style>body{font-family:Arial,sans-serif;font-size:12px;line-height:1.5;color:#111;padding:16px}h2{margin:0 0 10px}section,.meta{border:1px solid #ccc;border-radius:6px;padding:12px;margin:10px 0}section{break-inside:avoid}p{margin:5px 0}.response{white-space:pre-wrap;overflow-wrap:anywhere;font-family:monospace}section>b{white-space:pre-wrap}@page{size:A4;margin:12mm}</style></head><body><h2>HERO STEELS LIMITED</h2><h3>Quiz Submission Details</h3><div class="meta"><p><b>Quiz:</b> ${esc(r.quizTitle)}</p><p><b>Name:</b> ${esc(r.name)}</p><p><b>Participant Type:</b> ${esc(participantLabel(r))}</p>${identityFields(r).map(([label,value]) => `<p><b>${esc(label)}:</b> ${esc(value)}</p>`).join("")}<p><b>Marks:</b> ${esc(formatMarks(r))}</p>${isV2(r) && !isStarted(r) ? `<p>Objective: ${esc(r.autoMarks ?? objectiveMarks(r))} / ${esc(objectiveMax(r))} | Written: ${esc(isReviewed(r) ? r.writtenMarks : "Pending")} / ${esc(writtenMax(r))} | Total possible: ${esc(overallMax(r))}</p>` : ""}<p><b>Status:</b> ${esc(statusText(r))} | <b>Submitted:</b> ${esc(displayDate(r.submittedAt))}</p><p><b>Submission reason:</b> ${esc(submissionText(r))}</p></div>${qHtml}</body></html>`);
    win.document.close(); win.focus(); win.print();
  };
  const handleDeleteSingle = async r => {
    if (gradeLock.current || deletingQuiz || deletingId) return;
    if (!window.confirm(`Delete this result?\n\nName: ${r.name}\nQuiz: ${cleanText(r.quizTitle)}\n\nDeleting an attempt also removes its one-attempt reservation.`)) return;
    setDeletingId(r.id);
    try { await deleteDoc(doc(db,"quizResults",r.id)); setResults(prev=>prev.filter(x=>x.id!==r.id)); setSelectedAnswers(prev=>prev?.id===r.id?null:prev); }
    catch(err){console.error(err);alert("Failed to delete. Check Firestore permissions.");}
    finally{setDeletingId(null);}
  };
  const handleDeleteQuizWise = async () => {
    if (!selectedQuizTitle) return alert("Select a quiz title first!");
    if (gradeLock.current || deletingId || deletingQuiz) return;
    if (!window.confirm(`Delete results for:\n${cleanText(selectedQuizTitle)}\nParticipant type: ${participantFilter === "all" ? "ALL" : participantFilter}\nThis cannot be undone and removes attempt reservations. Continue?`)) return;
    setDeletingQuiz(true);
    try {
      const snap = await getDocs(query(collection(db,"quizResults"),where("quizTitle","==",selectedQuizTitle)));
      const targets = snap.docs.filter(d => matchesType(d.data(), participantFilter));
      for(let i=0;i<targets.length;i+=500){const batch=writeBatch(db);targets.slice(i,i+500).forEach(d=>batch.delete(d.ref));await batch.commit();}
      setResults([]);setSelectedAnswers(null);setSelectedQuizTitle("");await fetchQuizTitles();alert(`Deleted ${targets.length} results.`);
    } catch(err){console.error(err);alert("Delete failed or was partially completed. Reload results before retrying.");}
    finally{setDeletingQuiz(false);}
  };

  if (!isAuthenticated) return <div style={styles.loginContainer}><form style={styles.loginCard} onSubmit={e=>{e.preventDefault();handleLogin();}}><h2 style={{margin:0}}>Admin Login</h2><p style={styles.muted}>Results dashboard access</p><input type="password" placeholder="Enter password" value={passwordInput} onChange={e=>{setPasswordInput(e.target.value);setPasswordError("");}} style={styles.input} /><button style={styles.primaryBtn} type="submit">Login</button>{passwordError && <p style={{color:"#fecaca"}}>{passwordError}</p>}</form></div>;
  const busy = loading || deletingQuiz || Boolean(deletingId) || grading;
  const selectedIsABB = isABBTitle(selectedQuizTitle);
  const studentRows = results.some(isStudent);
  const employeeRows = results.some(r => !isStudent(r));
  const identityHeaders = studentRows && employeeRows ? ["Roll Number / Employee ID","College / Designation","Branch / Department"] : studentRows ? ["Roll Number","College","Branch"] : ["Employee ID","Designation","Department"];
  return <div style={styles.page}>
    <div style={styles.topBar}><div><h1 style={{margin:0,fontSize:26}}>📊 Results Dashboard (Student & Employee Assessments)</h1><p style={styles.muted}>{selectedQuizTitle ? cleanText(selectedQuizTitle) : "No Quiz Selected"}</p></div><button style={styles.dangerBtn} disabled={busy || !selectedQuizTitle} onClick={handleDeleteQuizWise}>{deletingQuiz?"Deleting...":"🗑 Delete Selected Type Results"}</button></div>
    <div style={styles.card}>
      <div style={styles.filters}><label style={styles.filterLabel}>Participant Type<select style={styles.dropdown} disabled={busy} value={participantFilter} onChange={e=>{setParticipantFilter(e.target.value);setResults([]);setSelectedAnswers(null);}}><option value="all">All Participants</option><option value="employee">Employee</option><option value="student">Student</option><option value="unknown">Unknown / Legacy</option></select></label><label style={styles.filterLabel}>Quiz Title<select style={styles.dropdown} disabled={busy} value={selectedQuizTitle} onChange={e=>{setSelectedQuizTitle(e.target.value);setResults([]);setSelectedAnswers(null);}}><option value="">-- Select Quiz Title --</option>{quizTitles.map(t=><option key={t} value={t}>{cleanText(t)}</option>)}</select></label><button style={styles.primaryBtn} disabled={busy || !selectedQuizTitle} onClick={fetchResultsByTitle}>{loading?"Loading...":"Load Results"}</button><button style={styles.secondaryBtn} disabled={busy || !results.length} onClick={exportToExcel}>⬇ Export Excel</button></div>
      {selectedIsABB && <div style={styles.banner}>ABB PLC • 13 questions • Objective: 15 marks • Written Q11–13: 15 marks • Total: 30 marks • Passing: 21/30</div>}
      {!!results.length && <div style={styles.metaGrid}>{[["Total attempts",results.length],["Submitted",results.filter(r=>!isStarted(r)).length],["Pending evaluation",results.filter(r=>canReview(r)&&!isReviewed(r)).length],["Evaluated",results.filter(isReviewed).length]].map(([label,value])=><div style={styles.metaCard} key={label}><div style={styles.muted}>{label}</div><strong style={{fontSize:23}}>{value}</strong></div>)}</div>}
      {loading ? <p>Loading...</p> : !results.length ? <div style={styles.emptyState}><h3>No results found</h3><p style={styles.muted}>Select participant type and quiz title, then click Load Results.</p></div> : <div style={{overflowX:"auto"}}><table style={styles.table}><thead><tr>{["Name","Participant Type",...identityHeaders,"Marks","Status","Submitted At (IST)","Actions"].map(h=><th key={h} style={styles.th}>{h}</th>)}</tr></thead><tbody>{results.map(r=><tr key={r.id}>
        <td style={styles.td}><strong>{r.name}</strong></td><td style={styles.td}>{participantLabel(r)}</td>{identityFields(r).map(([label,value])=><td key={label} style={styles.td}>{value || "—"}</td>)}<td style={styles.td}><span style={styles.marksPill}>{formatMarks(r)}</span></td><td style={styles.td}>{statusText(r)}</td><td style={styles.td}>{displayDate(r.submittedAt)}</td>
        <td style={styles.td}><div style={styles.btnRow}><button style={styles.secondaryBtn} disabled={busy} onClick={()=>openReview(r,false)}>View</button>{canReview(r)&&<button style={isReviewed(r)?styles.evaluatedBtn:styles.evaluateBtn} disabled={busy} onClick={()=>openReview(r,true,true)}>{isReviewed(r)?"✓ Evaluated":"Evaluate"}</button>}<button style={styles.questionsBtn} disabled={busy} onClick={()=>openReview(r)}>❓ Questions</button><button style={styles.secondaryBtn} disabled={busy} onClick={()=>handlePrintSingle(r)}>🖨 Print</button><button style={styles.dangerBtn} disabled={busy} onClick={()=>handleDeleteSingle(r)}>{deletingId===r.id?"Deleting...":"Delete"}</button></div></td></tr>)}</tbody></table></div>}
    </div>
    {selectedAnswers && <div style={styles.modalOverlay} onClick={closeReview}><div role="dialog" aria-modal="true" aria-label={evaluationMode?"Evaluate written answers":"User answers"} style={styles.modal} onClick={e=>e.stopPropagation()}>
      <div style={styles.modalHeader}><div><h2 style={{margin:0}}>{evaluationMode?"Evaluate Written Answers":showQuestions?"Questions & Answers":"User Answers"}</h2><p style={styles.muted}>{selectedAnswers.name} • {identityFields(selectedAnswers).map(([,value])=>value || "—").join(" • ")}</p></div><button style={styles.secondaryBtn} disabled={grading} onClick={closeReview}>✕</button></div>
      <div style={styles.modalBody}>
        <div style={styles.metaGrid}>{[["Participant Type",participantLabel(selectedAnswers)],...identityFields(selectedAnswers),["Marks",formatMarks(selectedAnswers)],["Attempted",isStarted(selectedAnswers)?"—":`${getAttempted(selectedAnswers)} / ${getTotalQuestions(selectedAnswers)}`],["Submission reason",submissionText(selectedAnswers)]].map(([label,value])=><div key={label} style={styles.metaCard}><div style={styles.muted}>{label}</div><strong>{value || "—"}</strong></div>)}</div>
        {isV2(selectedAnswers)&&!isStarted(selectedAnswers)&&<div style={styles.reviewSummary}><div><div style={styles.muted}>Objective marks (auto)</div><strong style={styles.score}>{selectedAnswers.autoMarks ?? objectiveMarks(selectedAnswers)} / {objectiveMax(selectedAnswers)}</strong></div><div><div style={styles.muted}>{evaluationMode?"Written marks (draft)":"Written marks"}</div><strong style={styles.score}>{evaluationMode?roundMarks(writtenOf(selectedAnswers).reduce((s,q)=>s+(Number.isFinite(Number(gradeDraft[q.id]))?Number(gradeDraft[q.id]):0),0)):selectedAnswers.writtenMarks ?? "Pending"} / {writtenMax(selectedAnswers)}</strong></div><div><div style={styles.muted}>Final result (saved)</div><strong style={styles.score}>{isReviewed(selectedAnswers)?`${selectedAnswers.marks} / ${overallMax(selectedAnswers)} • ${selectedAnswers.passStatus}`:"Pending"}</strong></div></div>}
        {evaluationMode&&<div style={styles.banner}>Award marks for each written response. Blank responses receive 0. Review and save to calculate the final result.{isABBTitle(selectedAnswers.quizTitle)&&<label style={{display:"block",marginTop:8}}><input type="checkbox" checked={showRubric} onChange={e=>setShowRubric(e.target.checked)}/> Show PDF reference answers and suggested marking guide</label>}</div>}
        {!showQuestions ? <div>{Object.entries(selectedAnswers.answers||{}).map(([id,ans])=><div style={styles.qBlock} key={id}><strong>Q{id}</strong><div style={styles.responseText}>{hasAnswer(ans)?String(ans):"Not Answered"}</div></div>)}</div> : questionsOf(selectedAnswers).length ? questionsOf(selectedAnswers).filter(q=>!evaluationMode||q.manualReview).map(q=>{
          const chosen=selectedAnswers.answers?.[q.id];const guide=rubricFor(selectedAnswers,q);
          return <div key={q.id} style={styles.qBlock}><div style={styles.qLine}><span style={styles.qBadge}>Q{qNumber(q)}</span><strong style={{whiteSpace:"pre-wrap",flex:1}}>{q.q_en || q.q || ""}</strong>{q.points!=null&&<span style={styles.pointBadge}>{q.points} mark(s)</span>}</div>
            {(q.options||[]).map(opt=>{const key=optionKey(opt);return <div key={key} style={{...styles.optLine,...(correct(q,key)?styles.optCorrect:{}),...(chosen===key?styles.optChosen:{})}}>{optionText(opt)}{correct(q,key)?" ✓ Correct":""}{chosen===key?" (Participant answer)":""}</div>;})}
            <div style={styles.responseLabel}>{participantLabel(selectedAnswers)} Answer</div><div style={styles.responseText}>{hasAnswer(chosen)?String(chosen):"Not Answered"}</div>
            {evaluationMode&&showRubric&&guide&&<div style={styles.rubric}><strong>Reference answer / suggested marking guide (PDF pp. 4–5)</strong>{guide.map(([marks,detail],i)=><p key={i} style={{margin:"7px 0"}}>{marks} mark(s) — {detail}</p>)}<small>Accept equivalent technically correct explanations; this is an assessment reference, not a cabinet installation specification.</small></div>}
            {isV2(selectedAnswers)&&<div style={styles.markRow}>{q.manualReview?(evaluationMode?<label style={styles.markLabel}>Award marks <input style={styles.markInput} aria-label={`Marks for Q${qNumber(q)}`} type="number" min="0" max={q.points} step="any" value={gradeDraft[q.id]??""} disabled={grading||!hasAnswer(chosen)} onChange={e=>setGradeDraft(prev=>({...prev,[q.id]:e.target.value}))}/> / {q.points}</label>:<span>Written marks: {selectedAnswers.manualMarks?.[q.id] ?? "Pending"} / {q.points}</span>):<span>Auto marks: {correct(q,chosen)?q.points:0} / {q.points}</span>}</div>}
          </div>;
        }):<p style={styles.muted}>Questions are not available for this attempt.</p>}
      </div>
      <div style={styles.modalFooter}>{evaluationMode&&canReview(selectedAnswers)&&<button style={styles.evaluateBtn} disabled={grading} onClick={saveReview}>{grading?"Saving...":"Save Written Marks & Final Result"}</button>}{!evaluationMode&&canReview(selectedAnswers)&&<button style={styles.evaluateBtn} disabled={grading} onClick={()=>openReview(selectedAnswers,true,true)}>Evaluate Written Answers</button>}{!evaluationMode&&<button style={styles.secondaryBtn} onClick={()=>setShowQuestions(v=>!v)}>{showQuestions?"Hide Questions":"Show Questions"}</button>}<button style={styles.secondaryBtn} disabled={grading} onClick={()=>handlePrintSingle(selectedAnswers)}>🖨 Print</button><button style={styles.dangerBtn} disabled={busy} onClick={()=>handleDeleteSingle(selectedAnswers)}>Delete Result</button><button style={styles.secondaryBtn} disabled={grading} onClick={closeReview}>Close</button></div>
    </div></div>}
    <div style={styles.footerNote}>Tip: Quiz-wise delete is powerful — use it only when necessary.</div>
  </div>;
}

const btn={padding:"10px 12px",borderRadius:10,border:"1px solid rgba(255,255,255,.14)",cursor:"pointer",fontWeight:800,color:"#fff",background:"#233247"};
const styles={
  loginContainer:{minHeight:"100vh",display:"grid",placeItems:"center",background:"radial-gradient(circle at 10% 10%,#0f172a,#111827,#0b1220)",color:"#e5e7eb",padding:24},
  loginCard:{width:"min(520px,100%)",boxSizing:"border-box",padding:22,borderRadius:18,background:"rgba(255,255,255,.06)",border:"1px solid rgba(255,255,255,.10)",boxShadow:"0 20px 60px #0005"},
  input:{width:"100%",boxSizing:"border-box",padding:12,borderRadius:10,background:"#0f172a",color:"white",border:"1px solid #475569",margin:"12px 0"},
  page:{minHeight:"100vh",padding:"26px",background:"radial-gradient(circle at 10% 10%,#0f172a,#111827,#0b1220)",color:"#e5e7eb",fontFamily:"system-ui,sans-serif"},
  topBar:{maxWidth:1250,margin:"0 auto 16px",display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:14,flexWrap:"wrap"},
  card:{maxWidth:1250,margin:"0 auto",padding:18,borderRadius:18,background:"rgba(255,255,255,.06)",border:"1px solid rgba(255,255,255,.10)",boxShadow:"0 20px 60px #0005"},
  filters:{display:"flex",alignItems:"flex-end",flexWrap:"wrap",gap:12,paddingBottom:14,borderBottom:"1px solid #334155",marginBottom:14},
  filterLabel:{display:"flex",flexDirection:"column",gap:6,fontSize:13},dropdown:{maxWidth:"100%",width:340,padding:12,borderRadius:12,background:"#111827",color:"#e5e7eb",border:"1px solid #475569"},
  primaryBtn:{...btn,background:"#2563eb"},secondaryBtn:btn,dangerBtn:{...btn,background:"#7f1d1d",color:"#fecaca"},questionsBtn:{...btn,background:"#1e3a5f",color:"#dbeafe"},evaluateBtn:{...btn,background:"#047857",border:"1px solid #34d399"},evaluatedBtn:{...btn,background:"#dcfce7",color:"#166534"},
  banner:{padding:14,borderRadius:12,background:"#162c3b",border:"1px solid #31516a",marginBottom:16,lineHeight:1.6,fontSize:13},
  muted:{color:"#aab7c8",fontSize:13,margin:"4px 0"},table:{width:"100%",borderCollapse:"collapse",minWidth:900},th:{textAlign:"left",padding:"14px 12px",fontSize:13,background:"#263447"},td:{padding:12,borderBottom:"1px solid #334155",fontSize:13,verticalAlign:"middle"},btnRow:{display:"flex",gap:7,flexWrap:"wrap"},marksPill:{display:"inline-block",padding:"6px 10px",borderRadius:10,background:"#1e3a5f",color:"#dbeafe",fontWeight:800,fontSize:12},emptyState:{textAlign:"center",padding:35},
  modalOverlay:{position:"fixed",inset:0,display:"flex",alignItems:"center",justifyContent:"center",padding:16,background:"#0009",zIndex:50,boxSizing:"border-box"},modal:{width:"min(1050px,100%)",maxHeight:"92vh",display:"flex",flexDirection:"column",overflow:"hidden",background:"#111c2e",borderRadius:18,border:"1px solid #334155",boxShadow:"0 25px 80px #0008"},modalHeader:{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"14px 16px",borderBottom:"1px solid #334155",gap:12},modalBody:{padding:22,overflowY:"auto",minHeight:0,flex:1},modalFooter:{display:"flex",justifyContent:"flex-end",flexWrap:"wrap",gap:10,padding:"14px 22px",borderTop:"1px solid #334155",flexShrink:0},
  metaGrid:{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(155px,1fr))",gap:10,marginBottom:14},metaCard:{padding:12,background:"#1a293b",border:"1px solid #334155",borderRadius:14},reviewSummary:{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(160px,1fr))",gap:18,padding:20,marginBottom:16,background:"#162c3b",border:"1px solid #31516a",borderRadius:14},score:{display:"block",fontSize:22,marginTop:6},
  qBlock:{padding:20,borderRadius:14,border:"1px solid #334155",background:"#0f1929",marginBottom:12},qLine:{display:"flex",alignItems:"flex-start",gap:10,lineHeight:1.6,marginBottom:10},qBadge:{padding:"4px 10px",borderRadius:99,background:"#134e4a",color:"#bbf7d0",fontWeight:900,whiteSpace:"nowrap"},pointBadge:{padding:"4px 9px",background:"#293b50",color:"#dbeafe",borderRadius:7,fontSize:12,flexShrink:0},optLine:{padding:"8px 10px",borderRadius:10,border:"1px solid #334155",background:"#1a293b",marginBottom:8},optCorrect:{background:"#164638",borderColor:"#22c55e"},optChosen:{outline:"2px solid #fbbf24"},responseLabel:{fontSize:11,textTransform:"uppercase",letterSpacing:1,color:"#93c5fd",fontWeight:800,margin:"14px 0 8px"},responseText:{whiteSpace:"pre-wrap",overflowWrap:"anywhere",fontFamily:"ui-monospace,monospace",lineHeight:1.7,color:"#f1f5f9",background:"#0b1321",padding:12,borderRadius:8},rubric:{marginTop:14,padding:14,borderRadius:10,background:"#182e3d",border:"1px solid #31516a",fontSize:13,lineHeight:1.6},markRow:{display:"flex",justifyContent:"flex-end",borderTop:"1px solid #334155",marginTop:14,paddingTop:14},markLabel:{display:"flex",alignItems:"center",gap:10,fontWeight:700},markInput:{width:80,padding:10,borderRadius:8,border:"1px solid #60a5fa",background:"#0f172a",color:"white",fontSize:17,fontWeight:700},footerNote:{textAlign:"center",fontSize:12,color:"#94a3b8",marginTop:14},
};
import { useState, useRef } from "react";
import { db } from "../firebase";
import { collection, getDocs, query, where, deleteDoc, doc, writeBatch, runTransaction, serverTimestamp } from "firebase/firestore";
import * as XLSX from "xlsx";
import { saveAs } from "file-saver";

const ABB_TITLE = "Hero Steels – ABB AC500 PLC & Automation Builder Technical Quiz";
const STUDENT_ABB_TITLE = `${ABB_TITLE} (Student Assessment)`;
// Existing login retained for drop-in compatibility. This is not server-side authentication.
const allowedPasswords = ["admin123", "secret456"];
const cleanText = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
const isABBTitle = title => [ABB_TITLE, STUDENT_ABB_TITLE].includes(cleanText(title));
const participantTypeOf = r => r.participantType === "student" || r.participantType === "employee" ? r.participantType : r.employeeId ? "employee" : (r.rollNumber || r.college || r.branch) ? "student" : "unknown";
const isStudent = r => participantTypeOf(r) === "student";
const matchesType = (r,type) => type === "all" || participantTypeOf(r) === type;
const participantLabel = r => ({student:"Student",employee:"Employee",unknown:"Unknown"}[participantTypeOf(r)]);
const identityFields = r => isStudent(r) ? [["Roll Number",r.rollNumber],["College",r.college],["Branch",r.branch]] : [["Employee ID",r.employeeId],["Designation",r.designation],["Department",r.department]];
const hasAnswer = (v) => v != null && String(v).trim() !== "";
const questionsOf = (r) => Array.isArray(r.questions) ? r.questions : [];
const writtenOf = (r) => questionsOf(r).filter(q => q.manualReview);
const qNumber = q => q.sourceQuestion || q.id;
const getTotalQuestions = r => questionsOf(r).length || r.totalQuestions || Object.keys(r.answers || {}).length;
const getAttempted = r => Object.values(r.answers || {}).filter(hasAnswer).length;
const isStarted = r => r.attemptStatus === "started";
const isV2 = r => r.gradingVersion === 2;
const isReviewed = r => r.manualReviewStatus === "completed";
const canReview = r => isV2(r) && r.attemptStatus === "submitted" && writtenOf(r).length > 0;
const displayDate = v => v?.toDate ? v.toDate().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "N/A";
const getPassPercent = r => Number.isFinite(Number(r.passingPercent)) && r.passingPercent != null && Number(r.passingPercent) > 0 && Number(r.passingPercent) <= 100 ? Number(r.passingPercent) : 70;
const optionKey = opt => typeof opt === "string" ? opt : opt.key;
const optionText = opt => typeof opt === "string" ? opt : `${opt.key}. ${opt.en || ""}`;
const correct = (q, value) => {
  if (q.manualReview || !hasAnswer(value)) return false;
  if (q.type === "numeric") {
    const n = Number.parseFloat(String(value).replace(/,/g, "").trim());
    return Number.isFinite(n) && n === q.answerValue;
  }
  return value === (q.answerKey ?? q.answer);
};
const objectiveMarks = (r) => questionsOf(r).reduce((sum, q) => sum + (!q.manualReview && correct(q, r.answers?.[q.id]) ? Number(q.points || 0) : 0), 0);
const objectiveMax = r => r.autoMaxMarks ?? questionsOf(r).filter(q => !q.manualReview).reduce((s,q) => s + Number(q.points || 0), 0);
const writtenMax = r => r.manualReviewMaxMarks ?? writtenOf(r).reduce((s,q) => s + Number(q.points || 0), 0);
const overallMax = r => r.overallMaxMarks ?? (objectiveMax(r) + writtenMax(r));
const statusText = r => isStarted(r) ? "Not submitted" : isReviewed(r) ? "Evaluated" : r.manualReviewStatus === "pending" ? "Pending evaluation" : r.manualReviewStatus || "Submitted";
const formatMarks = r => {
  if (isStarted(r)) return "Not submitted";
  if (isV2(r)) return isReviewed(r) ? `${r.marks} / ${overallMax(r)} (${r.passStatus || "Evaluated"})` : `Objective: ${r.autoMarks ?? objectiveMarks(r)} / ${objectiveMax(r)} | Written pending`;
  if (r.manualReviewStatus === "pending" && r.totalMarks === 0) return `Pending review / ${r.overallMaxMarks || r.manualReviewMaxMarks}`;
  return `${r.marks ?? "—"} / ${r.totalMarks || getTotalQuestions(r) || "—"}`;
};
const submissionText = r => ({ manual: "Manual submission", time_end: "Individual time ended", window_end: "Quiz window closed", screen_switch: "Window switch / minimize", fullscreen_exit: "Fullscreen exit" }[r.submissionReason] || r.submissionReason || "—");
const roundMarks = n => Math.round((n + Number.EPSILON) * 1e8) / 1e8;

// Instructor reference ONLY for the ABB quiz, based on the supplied PDF, pages 4–5.
// Suggested mark allocation (PDF does not prescribe individual point weights).
const ABB_RUBRIC = {
  11: [
    [2, "Correct motor holding circuit in ST or LD. ST example: bMotor := (bMotor OR bStart) AND bStop;"],
    [1, "Momentary NO Start energizes the motor and the parallel Motor contact seals in the output after Start is released."],
    [2, "Physical NC Stop is TRUE when healthy; pressing Stop or losing input power / breaking the wire drops the signal and stops the motor in the described control logic."],
  ],
  12: [
    [2, "Centralized: up to 10 S500/S500-eCo I/O modules beside the CPU on the same DIN rail using the internal 3.3 V serial I/O bus."],
    [2, "Decentralized: remote I/O stations linked via industrial Ethernet using Modbus/TCP or PROFINET and appropriate communication interface / remote bus head."],
    [1, "Shielded Cat 5e/6 cabling and expansion of up to 10 additional I/O modules per remote node, as described in the supplied answer key."],
  ],
  13: [
    [2, "Star grounding: earthed 0 V rail and PE mounting plate; avoid ground loops."],
    [2, "Equipotential bonding between cabinets: minimum 16 mm² conductor and impedance ≤ 10% of shield impedance, as stated in the supplied answer key."],
    [1, "Separate fusing of 24 V DC logic L+/M and field I/O UP/ZP supplies (8 A maximum per terminal unit block per the supplied answer key)."],
  ],
};
const rubricFor = (r,q) => isABBTitle(r.quizTitle) && q.manualReview ? ABB_RUBRIC[qNumber(q)] : null;

// Pure grading logic shared by the transactional write and verification tests.
function buildReviewPatch(current, draft) {
  if (!canReview(current)) throw new Error("This attempt cannot be evaluated.");
  const manualMarks = {};
  for (const q of writtenOf(current)) {
    const max = Number(q.points);
    const raw = draft[q.id];
    const n = Number(raw);
    if (!Number.isFinite(max) || max < 0 || !hasAnswer(raw) || !Number.isFinite(n) || n < 0 || n > max) {
      throw new Error(`Enter marks between 0 and ${q.points} for Q${qNumber(q)}.`);
    }
    if (!hasAnswer(current.answers?.[q.id]) && n !== 0) throw new Error(`Q${qNumber(q)} was not answered; award 0 marks.`);
    manualMarks[q.id] = n;
  }
  const autoMarks = objectiveMarks(current);
  const writtenMarks = roundMarks(Object.values(manualMarks).reduce((s,n) => s+n, 0));
  const marks = roundMarks(autoMarks + writtenMarks);
  const max = Number(overallMax(current));
  if (!Number.isFinite(max) || max <= 0 || marks > max) throw new Error("Invalid total marks in this record.");
  const passingPercent = getPassPercent(current);
  return { autoMarks, manualMarks, writtenMarks, marks, manualReviewStatus: "completed", passStatus: marks >= max * passingPercent / 100 ? "Pass" : "Fail" };
}

export default function ResultsPCM_Aptitude() {
  const [results, setResults] = useState([]);
  const [quizTitles, setQuizTitles] = useState([]);
  const [selectedQuizTitle, setSelectedQuizTitle] = useState("");
  const [participantFilter, setParticipantFilter] = useState("all");
  const [loading, setLoading] = useState(false);
  const [selectedAnswers, setSelectedAnswers] = useState(null);
  const [evaluationMode, setEvaluationMode] = useState(false);
  const [gradeDraft, setGradeDraft] = useState({});
  const [grading, setGrading] = useState(false);
  const [showQuestions, setShowQuestions] = useState(false);
  const [showRubric, setShowRubric] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [deletingId, setDeletingId] = useState(null);
  const [deletingQuiz, setDeletingQuiz] = useState(false);
  const gradeLock = useRef(false);

  const fetchQuizTitles = async () => {
    setLoading(true);
    try {
      const snapshot = await getDocs(collection(db, "quizResults"));
      // Preserve exact stored titles for Firestore equality queries.
      const titles = [...new Set(snapshot.docs.map(d => d.data().quizTitle).filter(t => typeof t === "string" && t.trim()))].sort((a,b) => a.localeCompare(b));
      setQuizTitles(titles);
    } catch (err) { console.error(err); alert("Unable to load quiz titles. Check Firestore permissions and connection."); }
    finally { setLoading(false); }
  };
  const handleLogin = async () => {
    if (!allowedPasswords.includes(passwordInput.trim())) { setPasswordError("Invalid password!"); return; }
    setPasswordInput(""); setPasswordError(""); setIsAuthenticated(true);
    await fetchQuizTitles();
  };
  const fetchResultsByTitle = async () => {
    if (!selectedQuizTitle) return alert("Please select a quiz title.");
    setLoading(true); setResults([]); setSelectedAnswers(null);
    try {
      const snap = await getDocs(query(collection(db,"quizResults"), where("quizTitle","==",selectedQuizTitle)));
      const list = snap.docs.map(d => ({ ...d.data(), id: d.id }));
      list.sort((a,b) => (b.submittedAt?.seconds ?? b.startedAt?.seconds ?? 0) - (a.submittedAt?.seconds ?? a.startedAt?.seconds ?? 0));
      setResults(list.filter(r => matchesType(r, participantFilter)));
    } catch (err) { console.error(err); alert("Failed to fetch results. Check console."); }
    finally { setLoading(false); }
  };
  const openReview = (record, show = true, evaluate = false) => {
    if (gradeLock.current) return;
    setEvaluationMode(evaluate && canReview(record));
    setGradeDraft(Object.fromEntries(writtenOf(record).map(q => [q.id, record.manualMarks?.[q.id] ?? (hasAnswer(record.answers?.[q.id]) ? "" : 0)])));
    setSelectedAnswers(record); setShowQuestions(show || isV2(record)); setShowRubric(true);
  };
  const closeReview = () => { if (!gradeLock.current) setSelectedAnswers(null); };
  const saveReview = async () => {
    if (!isAuthenticated || gradeLock.current || !evaluationMode || !selectedAnswers || !canReview(selectedAnswers)) return;
    const record = selectedAnswers;
    const draft = { ...gradeDraft };
    try { buildReviewPatch(record,draft); } catch (err) { alert(err.message); return; }
    gradeLock.current = true; setGrading(true);
    try {
      const patch = await runTransaction(db, async tx => {
        const ref = doc(db,"quizResults",record.id);
        const snap = await tx.get(ref);
        if (!snap.exists()) throw new Error("Result no longer exists.");
        const current = snap.data();
        if (JSON.stringify(current.manualMarks || {}) !== JSON.stringify(record.manualMarks || {}) || current.manualReviewStatus !== record.manualReviewStatus) throw new Error("This result was changed by another reviewer. Reload results before saving.");
        const next = buildReviewPatch(current,draft);
        tx.update(ref,{...next,reviewedAt:serverTimestamp()});
        return next;
      });
      setResults(prev => prev.map(r => r.id === record.id ? {...r,...patch} : r));
      setSelectedAnswers(prev => prev?.id === record.id ? {...prev,...patch} : prev);
      setGradeDraft(patch.manualMarks);
      alert("Written marks and final result saved successfully.");
    } catch (err) { console.error(err); alert(`Unable to save marks: ${err.message || "Check Firestore permissions and connection."}`); }
    finally { gradeLock.current = false; setGrading(false); }
  };

  const exportToExcel = () => {
    if (!results.length) return alert("No data to export!");
    const hasStudents = results.some(isStudent);
    const hasEmployees = results.some(r => !isStudent(r));
    const exportIdentity = r => ({...(hasStudents ? {RollNumber:r.rollNumber || "",College:r.college || "",Branch:r.branch || ""} : {}), ...(hasEmployees ? {EmployeeID:r.employeeId || "",Designation:r.designation || "",Department:r.department || ""} : {})});
    const isABB = isABBTitle(selectedQuizTitle);
    const rows = results.map(r => ({
      QuizTitle: cleanText(r.quizTitle), ParticipantType: participantLabel(r), Name: r.name || "", ...exportIdentity(r),
      TotalQuestions: isStarted(r) && !getTotalQuestions(r) ? "" : getTotalQuestions(r), Attempted: isStarted(r) ? "" : getAttempted(r),
      Marks: formatMarks(r), ObjectiveMarks: !isStarted(r) ? r.autoMarks ?? "" : "", ObjectiveMax: !isStarted(r) && isV2(r) ? objectiveMax(r) : "",
      ...(isABB ? Object.fromEntries([11,12,13].map(id => [`Q${id}Marks`,isReviewed(r) ? r.manualMarks?.[id] ?? "" : ""])) : {}),
      WrittenMarks: isReviewed(r) ? r.writtenMarks ?? "" : "", WrittenMax: !isStarted(r) && isV2(r) ? writtenMax(r) : "",
      FinalMarks: isReviewed(r) ? r.marks : (!isV2(r) && !isStarted(r) && r.manualReviewStatus !== "pending" ? r.marks ?? "" : ""),
      TotalMarks: !isStarted(r) && isV2(r) ? overallMax(r) : r.totalMarks ?? "", Percentage: !isStarted(r) && (isReviewed(r) || (!isV2(r) && r.manualReviewStatus !== "pending")) && Number.isFinite(r.marks) && (isV2(r) ? overallMax(r) : (r.totalMarks || getTotalQuestions(r))) > 0 ? roundMarks(r.marks/(isV2(r) ? overallMax(r) : (r.totalMarks || getTotalQuestions(r)))*100) : "",
      PassingPercent: isV2(r) ? getPassPercent(r) : "", EvaluationStatus: statusText(r), PassFail: isReviewed(r) || !isV2(r) ? r.passStatus || "" : "",
      AttemptStatus: r.attemptStatus || "", SubmissionReason: submissionText(r), SubmittedAt: displayDate(r.submittedAt),
    }));
    const writtenRows = results.flatMap(r => writtenOf(r).map(q => ({
      ParticipantType:participantLabel(r),Name:r.name || "",...exportIdentity(r),Question:`Q${qNumber(q)}`,QuestionText:q.q_en || q.q || "",
      ParticipantAnswer:r.answers?.[q.id] ?? "",AwardedMarks:r.manualMarks?.[q.id] ?? "",MaximumMarks:q.points,EvaluationStatus:statusText(r),
    })));
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = Object.keys(rows[0]).map(k => ({wch:k === "QuizTitle" ? 54 : k === "Marks" ? 38 : k === "Name" || k === "Department" ? 24 : 18}));
    XLSX.utils.book_append_sheet(wb,ws,"Results");
    if (writtenRows.length) {
      const w = XLSX.utils.json_to_sheet(writtenRows);
      w["!cols"] = Object.keys(writtenRows[0]).map(k => ({wch:k === "QuestionText" ? 65 : k === "ParticipantAnswer" ? 75 : k === "College" || k === "Name" ? 28 : 18}));
      XLSX.utils.book_append_sheet(wb,w,"Written Answers");
    }
    const buf = XLSX.write(wb,{bookType:"xlsx",type:"array"});
    saveAs(new Blob([buf],{type:"application/octet-stream"}),`${cleanText(selectedQuizTitle).replace(/[\\/:*?"<>|]/g,"_")}_${participantFilter}_Results.xlsx`);
  };

  const handlePrintSingle = r => {
    const esc = v => String(v ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
    const win = window.open("","_blank");
    if (!win) return alert("Please allow pop-ups to print this result.");
    const qs = questionsOf(r);
    const qHtml = qs.length ? qs.map(q => {
      const chosen = r.answers?.[q.id];
      const options = (q.options || []).map(opt=>`<li>${esc(optionText(opt))}${correct(q,optionKey(opt)) ? " <b>(Correct)</b>" : ""}${chosen === optionKey(opt) ? " <b>(Participant answer)</b>" : ""}</li>`).join("");
      const awarded = q.manualReview ? r.manualMarks?.[q.id] ?? "Pending" : correct(q,chosen) ? (q.points ?? 1) : 0;
      return `<section><b>Q${esc(qNumber(q))}. ${esc(q.q_en || q.q || "")}</b>${options ? `<ul>${options}</ul>` : ""}<p><b>Participant answer:</b></p><div class="response">${esc(hasAnswer(chosen) ? chosen : "Not Answered")}</div>${!isStarted(r) ? `<p><b>Marks:</b> ${esc(awarded)} / ${esc(q.points ?? 1)}</p>` : ""}</section>`;
    }).join("") : Object.entries(r.answers || {}).map(([k,v])=>`<section>Q${esc(k)}: ${esc(v)}</section>`).join("");
    win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Quiz Submission</title><style>body{font-family:Arial,sans-serif;font-size:12px;line-height:1.5;color:#111;padding:16px}h2{margin:0 0 10px}section,.meta{border:1px solid #ccc;border-radius:6px;padding:12px;margin:10px 0}section{break-inside:avoid}p{margin:5px 0}.response{white-space:pre-wrap;overflow-wrap:anywhere;font-family:monospace}section>b{white-space:pre-wrap}@page{size:A4;margin:12mm}</style></head><body><h2>HERO STEELS LIMITED</h2><h3>Quiz Submission Details</h3><div class="meta"><p><b>Quiz:</b> ${esc(r.quizTitle)}</p><p><b>Name:</b> ${esc(r.name)}</p><p><b>Participant Type:</b> ${esc(participantLabel(r))}</p>${identityFields(r).map(([label,value]) => `<p><b>${esc(label)}:</b> ${esc(value)}</p>`).join("")}<p><b>Marks:</b> ${esc(formatMarks(r))}</p>${isV2(r) && !isStarted(r) ? `<p>Objective: ${esc(r.autoMarks ?? objectiveMarks(r))} / ${esc(objectiveMax(r))} | Written: ${esc(isReviewed(r) ? r.writtenMarks : "Pending")} / ${esc(writtenMax(r))} | Total possible: ${esc(overallMax(r))}</p>` : ""}<p><b>Status:</b> ${esc(statusText(r))} | <b>Submitted:</b> ${esc(displayDate(r.submittedAt))}</p><p><b>Submission reason:</b> ${esc(submissionText(r))}</p></div>${qHtml}</body></html>`);
    win.document.close(); win.focus(); win.print();
  };
  const handleDeleteSingle = async r => {
    if (gradeLock.current || deletingQuiz || deletingId) return;
    if (!window.confirm(`Delete this result?\n\nName: ${r.name}\nQuiz: ${cleanText(r.quizTitle)}\n\nDeleting an attempt also removes its one-attempt reservation.`)) return;
    setDeletingId(r.id);
    try { await deleteDoc(doc(db,"quizResults",r.id)); setResults(prev=>prev.filter(x=>x.id!==r.id)); setSelectedAnswers(prev=>prev?.id===r.id?null:prev); }
    catch(err){console.error(err);alert("Failed to delete. Check Firestore permissions.");}
    finally{setDeletingId(null);}
  };
  const handleDeleteQuizWise = async () => {
    if (!selectedQuizTitle) return alert("Select a quiz title first!");
    if (gradeLock.current || deletingId || deletingQuiz) return;
    if (!window.confirm(`Delete results for:\n${cleanText(selectedQuizTitle)}\nParticipant type: ${participantFilter === "all" ? "ALL" : participantFilter}\nThis cannot be undone and removes attempt reservations. Continue?`)) return;
    setDeletingQuiz(true);
    try {
      const snap = await getDocs(query(collection(db,"quizResults"),where("quizTitle","==",selectedQuizTitle)));
      const targets = snap.docs.filter(d => matchesType(d.data(), participantFilter));
      for(let i=0;i<targets.length;i+=500){const batch=writeBatch(db);targets.slice(i,i+500).forEach(d=>batch.delete(d.ref));await batch.commit();}
      setResults([]);setSelectedAnswers(null);setSelectedQuizTitle("");await fetchQuizTitles();alert(`Deleted ${targets.length} results.`);
    } catch(err){console.error(err);alert("Delete failed or was partially completed. Reload results before retrying.");}
    finally{setDeletingQuiz(false);}
  };

  if (!isAuthenticated) return <div style={styles.loginContainer}><form style={styles.loginCard} onSubmit={e=>{e.preventDefault();handleLogin();}}><h2 style={{margin:0}}>Admin Login</h2><p style={styles.muted}>Results dashboard access</p><input type="password" placeholder="Enter password" value={passwordInput} onChange={e=>{setPasswordInput(e.target.value);setPasswordError("");}} style={styles.input} /><button style={styles.primaryBtn} type="submit">Login</button>{passwordError && <p style={{color:"#fecaca"}}>{passwordError}</p>}</form></div>;
  const busy = loading || deletingQuiz || Boolean(deletingId) || grading;
  const selectedIsABB = isABBTitle(selectedQuizTitle);
  const studentRows = results.some(isStudent);
  const employeeRows = results.some(r => !isStudent(r));
  const identityHeaders = studentRows && employeeRows ? ["Roll Number / Employee ID","College / Designation","Branch / Department"] : studentRows ? ["Roll Number","College","Branch"] : ["Employee ID","Designation","Department"];
  return <div style={styles.page}>
    <div style={styles.topBar}><div><h1 style={{margin:0,fontSize:26}}>📊 Results Dashboard (Student & Employee Assessments)</h1><p style={styles.muted}>{selectedQuizTitle ? cleanText(selectedQuizTitle) : "No Quiz Selected"}</p></div><button style={styles.dangerBtn} disabled={busy || !selectedQuizTitle} onClick={handleDeleteQuizWise}>{deletingQuiz?"Deleting...":"🗑 Delete Selected Type Results"}</button></div>
    <div style={styles.card}>
      <div style={styles.filters}><label style={styles.filterLabel}>Participant Type<select style={styles.dropdown} disabled={busy} value={participantFilter} onChange={e=>{setParticipantFilter(e.target.value);setResults([]);setSelectedAnswers(null);}}><option value="all">All Participants</option><option value="employee">Employee</option><option value="student">Student</option><option value="unknown">Unknown / Legacy</option></select></label><label style={styles.filterLabel}>Quiz Title<select style={styles.dropdown} disabled={busy} value={selectedQuizTitle} onChange={e=>{setSelectedQuizTitle(e.target.value);setResults([]);setSelectedAnswers(null);}}><option value="">-- Select Quiz Title --</option>{quizTitles.map(t=><option key={t} value={t}>{cleanText(t)}</option>)}</select></label><button style={styles.primaryBtn} disabled={busy || !selectedQuizTitle} onClick={fetchResultsByTitle}>{loading?"Loading...":"Load Results"}</button><button style={styles.secondaryBtn} disabled={busy || !results.length} onClick={exportToExcel}>⬇ Export Excel</button></div>
      {selectedIsABB && <div style={styles.banner}>ABB PLC • 13 questions • Objective: 15 marks • Written Q11–13: 15 marks • Total: 30 marks • Passing: 21/30</div>}
      {!!results.length && <div style={styles.metaGrid}>{[["Total attempts",results.length],["Submitted",results.filter(r=>!isStarted(r)).length],["Pending evaluation",results.filter(r=>canReview(r)&&!isReviewed(r)).length],["Evaluated",results.filter(isReviewed).length]].map(([label,value])=><div style={styles.metaCard} key={label}><div style={styles.muted}>{label}</div><strong style={{fontSize:23}}>{value}</strong></div>)}</div>}
      {loading ? <p>Loading...</p> : !results.length ? <div style={styles.emptyState}><h3>No results found</h3><p style={styles.muted}>Select participant type and quiz title, then click Load Results.</p></div> : <div style={{overflowX:"auto"}}><table style={styles.table}><thead><tr>{["Name","Participant Type",...identityHeaders,"Marks","Status","Submitted At (IST)","Actions"].map(h=><th key={h} style={styles.th}>{h}</th>)}</tr></thead><tbody>{results.map(r=><tr key={r.id}>
        <td style={styles.td}><strong>{r.name}</strong></td><td style={styles.td}>{participantLabel(r)}</td>{identityFields(r).map(([label,value])=><td key={label} style={styles.td}>{value || "—"}</td>)}<td style={styles.td}><span style={styles.marksPill}>{formatMarks(r)}</span></td><td style={styles.td}>{statusText(r)}</td><td style={styles.td}>{displayDate(r.submittedAt)}</td>
        <td style={styles.td}><div style={styles.btnRow}><button style={styles.secondaryBtn} disabled={busy} onClick={()=>openReview(r,false)}>View</button>{canReview(r)&&<button style={isReviewed(r)?styles.evaluatedBtn:styles.evaluateBtn} disabled={busy} onClick={()=>openReview(r,true,true)}>{isReviewed(r)?"✓ Evaluated":"Evaluate"}</button>}<button style={styles.questionsBtn} disabled={busy} onClick={()=>openReview(r)}>❓ Questions</button><button style={styles.secondaryBtn} disabled={busy} onClick={()=>handlePrintSingle(r)}>🖨 Print</button><button style={styles.dangerBtn} disabled={busy} onClick={()=>handleDeleteSingle(r)}>{deletingId===r.id?"Deleting...":"Delete"}</button></div></td></tr>)}</tbody></table></div>}
    </div>
    {selectedAnswers && <div style={styles.modalOverlay} onClick={closeReview}><div role="dialog" aria-modal="true" aria-label={evaluationMode?"Evaluate written answers":"User answers"} style={styles.modal} onClick={e=>e.stopPropagation()}>
      <div style={styles.modalHeader}><div><h2 style={{margin:0}}>{evaluationMode?"Evaluate Written Answers":showQuestions?"Questions & Answers":"User Answers"}</h2><p style={styles.muted}>{selectedAnswers.name} • {identityFields(selectedAnswers).map(([,value])=>value || "—").join(" • ")}</p></div><button style={styles.secondaryBtn} disabled={grading} onClick={closeReview}>✕</button></div>
      <div style={styles.modalBody}>
        <div style={styles.metaGrid}>{[["Participant Type",participantLabel(selectedAnswers)],...identityFields(selectedAnswers),["Marks",formatMarks(selectedAnswers)],["Attempted",isStarted(selectedAnswers)?"—":`${getAttempted(selectedAnswers)} / ${getTotalQuestions(selectedAnswers)}`],["Submission reason",submissionText(selectedAnswers)]].map(([label,value])=><div key={label} style={styles.metaCard}><div style={styles.muted}>{label}</div><strong>{value || "—"}</strong></div>)}</div>
        {isV2(selectedAnswers)&&!isStarted(selectedAnswers)&&<div style={styles.reviewSummary}><div><div style={styles.muted}>Objective marks (auto)</div><strong style={styles.score}>{selectedAnswers.autoMarks ?? objectiveMarks(selectedAnswers)} / {objectiveMax(selectedAnswers)}</strong></div><div><div style={styles.muted}>{evaluationMode?"Written marks (draft)":"Written marks"}</div><strong style={styles.score}>{evaluationMode?roundMarks(writtenOf(selectedAnswers).reduce((s,q)=>s+(Number.isFinite(Number(gradeDraft[q.id]))?Number(gradeDraft[q.id]):0),0)):selectedAnswers.writtenMarks ?? "Pending"} / {writtenMax(selectedAnswers)}</strong></div><div><div style={styles.muted}>Final result (saved)</div><strong style={styles.score}>{isReviewed(selectedAnswers)?`${selectedAnswers.marks} / ${overallMax(selectedAnswers)} • ${selectedAnswers.passStatus}`:"Pending"}</strong></div></div>}
        {evaluationMode&&<div style={styles.banner}>Award marks for each written response. Blank responses receive 0. Review and save to calculate the final result.{isABBTitle(selectedAnswers.quizTitle)&&<label style={{display:"block",marginTop:8}}><input type="checkbox" checked={showRubric} onChange={e=>setShowRubric(e.target.checked)}/> Show PDF reference answers and suggested marking guide</label>}</div>}
        {!showQuestions ? <div>{Object.entries(selectedAnswers.answers||{}).map(([id,ans])=><div style={styles.qBlock} key={id}><strong>Q{id}</strong><div style={styles.responseText}>{hasAnswer(ans)?String(ans):"Not Answered"}</div></div>)}</div> : questionsOf(selectedAnswers).length ? questionsOf(selectedAnswers).filter(q=>!evaluationMode||q.manualReview).map(q=>{
          const chosen=selectedAnswers.answers?.[q.id];const guide=rubricFor(selectedAnswers,q);
          return <div key={q.id} style={styles.qBlock}><div style={styles.qLine}><span style={styles.qBadge}>Q{qNumber(q)}</span><strong style={{whiteSpace:"pre-wrap",flex:1}}>{q.q_en || q.q || ""}</strong>{q.points!=null&&<span style={styles.pointBadge}>{q.points} mark(s)</span>}</div>
            {(q.options||[]).map(opt=>{const key=optionKey(opt);return <div key={key} style={{...styles.optLine,...(correct(q,key)?styles.optCorrect:{}),...(chosen===key?styles.optChosen:{})}}>{optionText(opt)}{correct(q,key)?" ✓ Correct":""}{chosen===key?" (Participant answer)":""}</div>;})}
            <div style={styles.responseLabel}>{participantLabel(selectedAnswers)} Answer</div><div style={styles.responseText}>{hasAnswer(chosen)?String(chosen):"Not Answered"}</div>
            {evaluationMode&&showRubric&&guide&&<div style={styles.rubric}><strong>Reference answer / suggested marking guide (PDF pp. 4–5)</strong>{guide.map(([marks,detail],i)=><p key={i} style={{margin:"7px 0"}}>{marks} mark(s) — {detail}</p>)}<small>Accept equivalent technically correct explanations; this is an assessment reference, not a cabinet installation specification.</small></div>}
            {isV2(selectedAnswers)&&<div style={styles.markRow}>{q.manualReview?(evaluationMode?<label style={styles.markLabel}>Award marks <input style={styles.markInput} aria-label={`Marks for Q${qNumber(q)}`} type="number" min="0" max={q.points} step="any" value={gradeDraft[q.id]??""} disabled={grading||!hasAnswer(chosen)} onChange={e=>setGradeDraft(prev=>({...prev,[q.id]:e.target.value}))}/> / {q.points}</label>:<span>Written marks: {selectedAnswers.manualMarks?.[q.id] ?? "Pending"} / {q.points}</span>):<span>Auto marks: {correct(q,chosen)?q.points:0} / {q.points}</span>}</div>}
          </div>;
        }):<p style={styles.muted}>Questions are not available for this attempt.</p>}
      </div>
      <div style={styles.modalFooter}>{evaluationMode&&canReview(selectedAnswers)&&<button style={styles.evaluateBtn} disabled={grading} onClick={saveReview}>{grading?"Saving...":"Save Written Marks & Final Result"}</button>}{!evaluationMode&&canReview(selectedAnswers)&&<button style={styles.evaluateBtn} disabled={grading} onClick={()=>openReview(selectedAnswers,true,true)}>Evaluate Written Answers</button>}{!evaluationMode&&<button style={styles.secondaryBtn} onClick={()=>setShowQuestions(v=>!v)}>{showQuestions?"Hide Questions":"Show Questions"}</button>}<button style={styles.secondaryBtn} disabled={grading} onClick={()=>handlePrintSingle(selectedAnswers)}>🖨 Print</button><button style={styles.dangerBtn} disabled={busy} onClick={()=>handleDeleteSingle(selectedAnswers)}>Delete Result</button><button style={styles.secondaryBtn} disabled={grading} onClick={closeReview}>Close</button></div>
    </div></div>}
    <div style={styles.footerNote}>Tip: Quiz-wise delete is powerful — use it only when necessary.</div>
  </div>;
}

const btn={padding:"10px 12px",borderRadius:10,border:"1px solid rgba(255,255,255,.14)",cursor:"pointer",fontWeight:800,color:"#fff",background:"#233247"};
const styles={
  loginContainer:{minHeight:"100vh",display:"grid",placeItems:"center",background:"radial-gradient(circle at 10% 10%,#0f172a,#111827,#0b1220)",color:"#e5e7eb",padding:24},
  loginCard:{width:"min(520px,100%)",boxSizing:"border-box",padding:22,borderRadius:18,background:"rgba(255,255,255,.06)",border:"1px solid rgba(255,255,255,.10)",boxShadow:"0 20px 60px #0005"},
  input:{width:"100%",boxSizing:"border-box",padding:12,borderRadius:10,background:"#0f172a",color:"white",border:"1px solid #475569",margin:"12px 0"},
  page:{minHeight:"100vh",padding:"26px",background:"radial-gradient(circle at 10% 10%,#0f172a,#111827,#0b1220)",color:"#e5e7eb",fontFamily:"system-ui,sans-serif"},
  topBar:{maxWidth:1250,margin:"0 auto 16px",display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:14,flexWrap:"wrap"},
  card:{maxWidth:1250,margin:"0 auto",padding:18,borderRadius:18,background:"rgba(255,255,255,.06)",border:"1px solid rgba(255,255,255,.10)",boxShadow:"0 20px 60px #0005"},
  filters:{display:"flex",alignItems:"flex-end",flexWrap:"wrap",gap:12,paddingBottom:14,borderBottom:"1px solid #334155",marginBottom:14},
  filterLabel:{display:"flex",flexDirection:"column",gap:6,fontSize:13},dropdown:{maxWidth:"100%",width:340,padding:12,borderRadius:12,background:"#111827",color:"#e5e7eb",border:"1px solid #475569"},
  primaryBtn:{...btn,background:"#2563eb"},secondaryBtn:btn,dangerBtn:{...btn,background:"#7f1d1d",color:"#fecaca"},questionsBtn:{...btn,background:"#1e3a5f",color:"#dbeafe"},evaluateBtn:{...btn,background:"#047857",border:"1px solid #34d399"},evaluatedBtn:{...btn,background:"#dcfce7",color:"#166534"},
  banner:{padding:14,borderRadius:12,background:"#162c3b",border:"1px solid #31516a",marginBottom:16,lineHeight:1.6,fontSize:13},
  muted:{color:"#aab7c8",fontSize:13,margin:"4px 0"},table:{width:"100%",borderCollapse:"collapse",minWidth:900},th:{textAlign:"left",padding:"14px 12px",fontSize:13,background:"#263447"},td:{padding:12,borderBottom:"1px solid #334155",fontSize:13,verticalAlign:"middle"},btnRow:{display:"flex",gap:7,flexWrap:"wrap"},marksPill:{display:"inline-block",padding:"6px 10px",borderRadius:10,background:"#1e3a5f",color:"#dbeafe",fontWeight:800,fontSize:12},emptyState:{textAlign:"center",padding:35},
  modalOverlay:{position:"fixed",inset:0,display:"flex",alignItems:"center",justifyContent:"center",padding:16,background:"#0009",zIndex:50,boxSizing:"border-box"},modal:{width:"min(1050px,100%)",maxHeight:"92vh",display:"flex",flexDirection:"column",overflow:"hidden",background:"#111c2e",borderRadius:18,border:"1px solid #334155",boxShadow:"0 25px 80px #0008"},modalHeader:{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"14px 16px",borderBottom:"1px solid #334155",gap:12},modalBody:{padding:22,overflowY:"auto",minHeight:0,flex:1},modalFooter:{display:"flex",justifyContent:"flex-end",flexWrap:"wrap",gap:10,padding:"14px 22px",borderTop:"1px solid #334155",flexShrink:0},
  metaGrid:{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(155px,1fr))",gap:10,marginBottom:14},metaCard:{padding:12,background:"#1a293b",border:"1px solid #334155",borderRadius:14},reviewSummary:{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(160px,1fr))",gap:18,padding:20,marginBottom:16,background:"#162c3b",border:"1px solid #31516a",borderRadius:14},score:{display:"block",fontSize:22,marginTop:6},
  qBlock:{padding:20,borderRadius:14,border:"1px solid #334155",background:"#0f1929",marginBottom:12},qLine:{display:"flex",alignItems:"flex-start",gap:10,lineHeight:1.6,marginBottom:10},qBadge:{padding:"4px 10px",borderRadius:99,background:"#134e4a",color:"#bbf7d0",fontWeight:900,whiteSpace:"nowrap"},pointBadge:{padding:"4px 9px",background:"#293b50",color:"#dbeafe",borderRadius:7,fontSize:12,flexShrink:0},optLine:{padding:"8px 10px",borderRadius:10,border:"1px solid #334155",background:"#1a293b",marginBottom:8},optCorrect:{background:"#164638",borderColor:"#22c55e"},optChosen:{outline:"2px solid #fbbf24"},responseLabel:{fontSize:11,textTransform:"uppercase",letterSpacing:1,color:"#93c5fd",fontWeight:800,margin:"14px 0 8px"},responseText:{whiteSpace:"pre-wrap",overflowWrap:"anywhere",fontFamily:"ui-monospace,monospace",lineHeight:1.7,color:"#f1f5f9",background:"#0b1321",padding:12,borderRadius:8},rubric:{marginTop:14,padding:14,borderRadius:10,background:"#182e3d",border:"1px solid #31516a",fontSize:13,lineHeight:1.6},markRow:{display:"flex",justifyContent:"flex-end",borderTop:"1px solid #334155",marginTop:14,paddingTop:14},markLabel:{display:"flex",alignItems:"center",gap:10,fontWeight:700},markInput:{width:80,padding:10,borderRadius:8,border:"1px solid #60a5fa",background:"#0f172a",color:"white",fontSize:17,fontWeight:700},footerNote:{textAlign:"center",fontSize:12,color:"#94a3b8",marginTop:14},
};
