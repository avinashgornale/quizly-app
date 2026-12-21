import { useState, useEffect, useRef, useId, useCallback } from "react";

import { auth, firestore, functions } from "./firebase";

import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendPasswordResetEmail,
  sendEmailVerification,
  updatePassword,
  reauthenticateWithCredential,
  EmailAuthProvider,
  deleteUser as deleteAuthUser,
  applyActionCode,
  reload,
  signOut
} from "firebase/auth";

import { httpsCallable } from "firebase/functions";

import {
  collection,
  getDocs,
  getDoc,
  addDoc,
  doc,
  setDoc,
  deleteDoc,
  updateDoc,
  onSnapshot,
  query,
  where
} from "firebase/firestore";

const genId = () => Math.random().toString(36).substr(2, 9);
const genCode = (prefix) => prefix + Math.random().toString(36).substr(2, 5).toUpperCase();
const shuffleArray = (items) => {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
};

const normalizeCorrectAnswers = (question) => {
  if (Array.isArray(question.correctAnswers)) return question.correctAnswers.map(Number).sort();
  return [Number(question.correctAnswer ?? 0)];
};

const normalizeQuestionType = (question) => question?.type || (normalizeCorrectAnswers(question || {}).length > 1 ? "multiple" : "single");
const isChoiceQuestion = (question) => ["single", "multiple", "truefalse"].includes(normalizeQuestionType(question));
const isTextQuestion = (question) => ["fill", "numerical", "descriptive", "case-study"].includes(normalizeQuestionType(question));
const questionTypeLabel = (type) => ({
  single: "Single Correct MCQ",
  multiple: "Multiple Correct MCQ",
  truefalse: "True/False",
  fill: "Fill in the Blank",
  numerical: "Numerical",
  descriptive: "Descriptive",
  "case-study": "Case Study"
}[type] || "Question");

const scoreQuestion = (question, answer) => {
  const type = normalizeQuestionType(question);
  if (type === "fill") {
    const expected = String(question.expectedAnswer || question.answer || "").trim().toLowerCase();
    const given = String(answer || "").trim().toLowerCase();
    return expected && given === expected ? (Number(question.points) || 1) : 0;
  }
  if (type === "numerical") {
    const expected = Number(question.expectedAnswer ?? question.answer);
    const given = Number(answer);
    const tolerance = Math.abs(Number(question.tolerance) || 0);
    if (!Number.isFinite(expected) || !Number.isFinite(given)) return 0;
    return Math.abs(expected - given) <= tolerance ? (Number(question.points) || 1) : 0;
  }
  if (!isChoiceQuestion(question)) return 0;
  const correct = normalizeCorrectAnswers(question);
  const selected = (Array.isArray(answer) ? answer : answer === undefined ? [] : [answer]).map(Number).sort();
  const points = Number(question.points) || 1;
  const negative = Math.abs(Number(question.negativeMarks) || 0);
  if (!selected.length) return 0;
  if (selected.length === correct.length && selected.every((value, index) => value === correct[index])) return points;
  if (question.partialMarking && correct.length > 1) {
    const valid = selected.filter(value => correct.includes(value)).length;
    const invalid = selected.filter(value => !correct.includes(value)).length;
    return Math.max(-negative, (valid / correct.length) * points - invalid * negative);
  }
  return negative ? -negative : 0;
};

const prepareStudentQuiz = (quiz) => {
  let questions = (quiz.questions || []).map(question => {
    if (!isChoiceQuestion(question) || !Array.isArray(question.options)) return { ...question };
    const correct = normalizeCorrectAnswers(question);
    if (!quiz.shuffleOptions) return { ...question, correctAnswers: correct };
    const indexed = question.options.map((text, originalIndex) => ({ text, originalIndex }));
    const shuffled = shuffleArray(indexed);
    return {
      ...question,
      options: shuffled.map(option => option.text),
      correctAnswers: shuffled
        .map((option, index) => correct.includes(option.originalIndex) ? index : null)
        .filter(index => index !== null)
    };
  });
  if (quiz.shuffleQuestions) questions = shuffleArray(questions);
  return { ...quiz, questions };
};

const getQuizMaximumScore = (quiz) =>
  (quiz?.questions || []).reduce((total, question) => total + (Number(question.points) || 1), 0);
export const isQuizAccessValid = (quiz, token, now = Date.now()) => {
  const expiresAt = new Date(quiz?.accessExpiresAt || 0).getTime();
  return Boolean(
    quiz?.accessToken &&
    token &&
    quiz.accessToken.toUpperCase() === String(token).trim().toUpperCase() &&
    Number.isFinite(expiresAt) &&
    expiresAt > now
  );
};
const formatDuration = (seconds) => {
  const total = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}m ${String(rest).padStart(2, "0")}s`;
};
const escapeHtml = (value = "") => String(value)
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&#039;");

const getInstitutionInfo = (faculty = {}, course = {}, quiz = {}) => ({
  college: faculty.college || course.college || quiz.college || "Institution",
  department: faculty.department || course.department || quiz.department || "Department",
  facultyName: faculty.name || quiz.facultyName || "",
  designation: faculty.designation || "",
  employeeId: faculty.employeeId || "",
  courseName: course.name || "",
  quizTitle: quiz.title || "",
  logoUrl: faculty.logoUrl || course.logoUrl || quiz.logoUrl || ""
});

const institutionHeaderHtml = (info, title = "") => `
  <header style="text-align:center;border-bottom:2px solid #111827;margin-bottom:20px;padding-bottom:12px">
    ${info.logoUrl ? `<img src="${escapeHtml(info.logoUrl)}" alt="Logo" style="max-height:64px;margin-bottom:8px">` : ""}
    <h1 style="margin:0;font-size:22px">${escapeHtml((info.college || "Institution").toUpperCase())}</h1>
    <h2 style="margin:4px 0 8px;font-size:16px">${escapeHtml((info.department || "Department").toUpperCase())}</h2>
    ${title ? `<h3 style="margin:8px 0 4px;font-size:15px">${escapeHtml(title)}</h3>` : ""}
    <p style="margin:2px 0;color:#475569">Faculty: ${escapeHtml(info.designation ? `${info.designation} ${info.facultyName}` : info.facultyName || "-")}</p>
    <p style="margin:2px 0;color:#475569">Course: ${escapeHtml(info.courseName || "-")} | Quiz: ${escapeHtml(info.quizTitle || "-")}</p>
    <p style="margin:2px 0;color:#64748b">Date Generated: ${escapeHtml(new Date().toLocaleString())}</p>
  </header>`;


//  Shared UI 
const roleColor = { admin: "#dc2626", teacher: "#2563eb", student: "#059669" };
const roleBg    = { admin: "#fef2f2", teacher: "#eff6ff", student: "#ecfdf5" };

const Badge = ({ role }) => (
  <span style={{ background: roleBg[role], color: roleColor[role], padding: "2px 10px", borderRadius: 20, fontSize: 11, fontWeight: 700, textTransform: "uppercase", letterSpacing: 1 }}>{role}</span>
);

const Btn = ({ children, onClick, variant = "primary", size = "md", disabled, style = {} }) => {
  const base = { border: "none", cursor: disabled ? "not-allowed" : "pointer", fontFamily: "inherit", fontWeight: 600, borderRadius: 8, transition: "all .15s", display: "inline-flex", alignItems: "center", gap: 6, opacity: disabled ? 0.55 : 1, padding: size === "sm" ? "6px 12px" : size === "lg" ? "12px 28px" : "9px 20px", fontSize: size === "sm" ? 13 : 15, ...style };
  const variants = { primary: { background: "#1e293b", color: "#fff" }, danger: { background: "#dc2626", color: "#fff" }, ghost: { background: "transparent", color: "#475569", border: "1.5px solid #e2e8f0" }, success: { background: "#059669", color: "#fff" }, outline: { background: "#fff", color: "#1e293b", border: "1.5px solid #1e293b" }, purple: { background: "#7c3aed", color: "#fff" } };
  return <button onClick={disabled ? undefined : onClick} style={{ ...base, ...variants[variant] }}>{children}</button>;
};

const Card = ({ children, style = {}, ...props }) => (
  <div style={{ background: "#fff", borderRadius: 14, border: "1.5px solid #e2e8f0", padding: 24, ...style }} {...props}>{children}</div>
);

const Modal = ({ title, onClose, children, wide }) => (
  <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.5)", zIndex: 999, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
    <div style={{ background: "#fff", borderRadius: 16, width: "100%", maxWidth: wide ? 680 : 480, maxHeight: "92vh", overflow: "auto", boxShadow: "0 25px 60px rgba(0,0,0,.3)" }}>
      <div style={{ padding: "18px 24px", borderBottom: "1.5px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ fontWeight: 700, fontSize: 17, color: "#1e293b" }}>{title}</span>
        <button onClick={onClose} aria-label="Close" title="Close" style={{ background: "none", border: "none", fontSize: 24, cursor: "pointer", color: "#94a3b8", fontWeight: 700, lineHeight: 1 }}>X</button>
      </div>
      <div style={{ padding: 24 }}>{children}</div>
    </div>
  </div>
);

const Input = ({ label, id, ...props }) => {
  const generatedId = useId();
  const controlId = id || generatedId;
  return (
    <div style={{ marginBottom: 16 }}>
      {label && <label htmlFor={controlId} style={{ display: "block", marginBottom: 6, fontWeight: 600, fontSize: 13, color: "#374151" }}>{label}</label>}
      <input id={controlId} {...props} style={{ width: "100%", padding: "9px 12px", borderRadius: 8, border: "1.5px solid #d1d5db", fontSize: 14, fontFamily: "inherit", boxSizing: "border-box", ...(props.style||{}) }} />
    </div>
  );
};

const Textarea = ({ label, id, ...props }) => {
  const generatedId = useId();
  const controlId = id || generatedId;
  return (
    <div style={{ marginBottom: 16 }}>
      {label && <label htmlFor={controlId} style={{ display: "block", marginBottom: 6, fontWeight: 600, fontSize: 13, color: "#374151" }}>{label}</label>}
      <textarea id={controlId} {...props} style={{ width: "100%", padding: "9px 12px", borderRadius: 8, border: "1.5px solid #d1d5db", fontSize: 14, fontFamily: "inherit", boxSizing: "border-box", resize: "vertical", minHeight: 80, ...(props.style||{}) }} />
    </div>
  );
};

const Select = ({ label, options, id, ...props }) => {
  const generatedId = useId();
  const controlId = id || generatedId;
  return (
    <div style={{ marginBottom: 16 }}>
      {label && <label htmlFor={controlId} style={{ display: "block", marginBottom: 6, fontWeight: 600, fontSize: 13, color: "#374151" }}>{label}</label>}
      <select id={controlId} {...props} style={{ width: "100%", padding: "9px 12px", borderRadius: 8, border: "1.5px solid #d1d5db", fontSize: 14, fontFamily: "inherit", background: "#fff", boxSizing: "border-box" }}>
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  );
};

const Stat = ({ label, value, icon, color = "#1e293b" }) => (
  <Card style={{ flex: 1, minWidth: 120 }}>
    <div style={{ fontSize: 26, marginBottom: 6 }}>{icon}</div>
    <div style={{ fontSize: 30, fontWeight: 800, color, lineHeight: 1 }}>{value}</div>
    <div style={{ fontSize: 13, color: "#64748b", marginTop: 4 }}>{label}</div>
  </Card>
);

const maskEmail = (email = "") => {
  const [local = "", domain = ""] = String(email).split("@");
  if (!domain) return local;
  return `${local.slice(0, 2)}${"*".repeat(Math.max(3, local.length - 2))}@${domain}`;
};

// Account directory. Passwords are managed exclusively by Firebase Authentication.
const CredentialsPanel = ({ db }) => {
  const [activeRole, setActiveRole] = useState("teacher");

  const users = db.users.filter(u => u.role === activeRole);

  const tabStyle = (role) => ({
    padding: "7px 18px", borderRadius: 8, fontWeight: 600, fontSize: 13,
    cursor: "pointer", border: "1.5px solid",
    background: activeRole === role ? roleColor[role] : "#fff",
    color: activeRole === role ? "#fff" : roleColor[role],
    borderColor: roleColor[role],
    transition: "all .15s",
  });

  return (
    <>
      <div style={{ background: "#eff6ff", border: "1.5px solid #93c5fd", borderRadius: 10, padding: "10px 16px", marginBottom: 24, display: "flex", alignItems: "center", gap: 10 }}>
        <span style={{ fontSize: 13, color: "#1e3a8a", fontWeight: 500 }}>
          Passwords are never stored or displayed. Users can use “Reset Password” on the sign-in page if they lose access.
        </span>
      </div>

     {/* Role tabs */}
      <div style={{ display: "flex", gap: 10, marginBottom: 20, alignItems: "center" }}>
        <button style={tabStyle("teacher")} onClick={() => setActiveRole("teacher")}>Teachers</button>
        <button style={tabStyle("student")} onClick={() => setActiveRole("student")}>Students</button>
      </div>

     {/* Table */}
      <Card style={{ padding: 0, overflow: "hidden" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
          <thead>
            <tr style={{ background: "#f8fafc", borderBottom: "1.5px solid #e2e8f0" }}>
             {["Name", "Email", "Role", "Account ID"].map(h => (
                <th key={h} style={{ padding: "11px 16px", textAlign: "left", fontWeight: 700, fontSize: 12, color: "#64748b", textTransform: "uppercase", letterSpacing: 0.5 }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
           {users.map((u, i) => (
                <tr key={u.id} style={{ borderBottom: i < users.length - 1 ? "1px solid #f1f5f9" : "none" }}>
                  <td style={{ padding: "12px 16px", fontWeight: 600, color: "#1e293b" }}>{u.name}</td>
                  <td style={{ padding: "12px 16px", fontSize: 13, color: "#475569" }}>{u.email}</td>
                  <td style={{ padding: "12px 16px" }}><Badge role={u.role} /></td>
                  <td style={{ padding: "12px 16px", fontFamily: "monospace", fontSize: 12, color: "#64748b" }}>{u.id}</td>
                </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
};

//  QR Code Modal 
const QRModal = ({ title, code, quizId, description, onClose }) => {
  const [copied, setCopied] = useState(false);
  const [durationMinutes, setDurationMinutes] = useState(10);
  const [accessCode, setAccessCode] = useState(code || "");
  const [expiresAt, setExpiresAt] = useState(null);
  const [remainingSeconds, setRemainingSeconds] = useState(null);
  const [accessLoading, setAccessLoading] = useState(Boolean(quizId));
  const [accessError, setAccessError] = useState("");
  const canvasRef = useRef(null);
  const timedAccess = Boolean(quizId);
  const displayCode = timedAccess ? accessCode : code;

  const rotateAccess = useCallback(async (minutes = durationMinutes) => {
    if (!quizId) return;
    setAccessLoading(true);
    setAccessError("");
    try {
      const rotateQuizAccess = httpsCallable(functions, "rotateQuizAccess");
      const response = await rotateQuizAccess({ quizId, durationMinutes: Number(minutes) || 10 });
      setAccessCode(response.data.token);
      setExpiresAt(response.data.expiresAt);
      setRemainingSeconds(Math.max(0, Math.ceil((new Date(response.data.expiresAt).getTime() - Date.now()) / 1000)));
    } catch (error) {
      setAccessError(error.message || "Unable to generate timed quiz access.");
    } finally {
      setAccessLoading(false);
    }
  }, [quizId, durationMinutes]);

  useEffect(() => {
    if (timedAccess) rotateAccess();
  }, [timedAccess, rotateAccess]);

  useEffect(() => {
    if (!expiresAt) return undefined;
    const update = () => setRemainingSeconds(Math.max(0, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 1000)));
    update();
    const interval = window.setInterval(update, 1000);
    const refreshDelay = Math.max(0, new Date(expiresAt).getTime() - Date.now());
    const refresh = window.setTimeout(() => rotateAccess(), refreshDelay + 250);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(refresh);
    };
  }, [expiresAt, rotateAccess]);

  useEffect(() => {
    if (!canvasRef.current || !displayCode) return;
    if (window.QRious) {
      generateQR();
    } else {
      const script = document.createElement('script');
      script.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrious/4.0.2/qrious.min.js';
      script.async = true;
      script.onerror = () => console.error('Failed to load QR library');
      script.onload = () => { setTimeout(generateQR, 100); };
      document.body.appendChild(script);
    }
    function generateQR() {
      try {
        if (window.QRious) {
          new window.QRious({
            element: canvasRef.current,
            value: `${window.location.origin}/?code=${encodeURIComponent(displayCode)}`,
            size: 280, level: 'H', background: '#ffffff', foreground: '#0f172a',
          });
        }
      } catch (e) { console.error('QR Generation Error:', e); }
    }
  }, [displayCode]);

  const copy = () => {
    navigator.clipboard?.writeText(displayCode).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <Modal title={`QR Code  ${title}`} onClose={onClose}>
      <div style={{ textAlign: "center" }}>
        <p style={{ color: "#64748b", fontSize: 14, margin: "0 0 20px" }}>{description}</p>
        {timedAccess && (
          <div style={{ display: "flex", gap: 10, alignItems: "end", justifyContent: "center", marginBottom: 18 }}>
            <Select label="QR active duration" value={durationMinutes} onChange={event => setDurationMinutes(Number(event.target.value))} options={[
              { value: 5, label: "5 minutes" },
              { value: 10, label: "10 minutes" },
              { value: 15, label: "15 minutes" },
              { value: 30, label: "30 minutes" },
              { value: 60, label: "1 hour" }
            ]} />
            <Btn variant="purple" disabled={accessLoading} onClick={() => rotateAccess(durationMinutes)} style={{ marginBottom: 16 }}>
              {accessLoading ? "Generating..." : "Generate New QR"}
            </Btn>
          </div>
        )}
        {accessError && <p style={{ color: "#dc2626", fontSize: 13 }}>{accessError}</p>}
        <div style={{ display: "inline-block", padding: 20, background: "#fff", borderRadius: 16, border: "3px solid #0f172a", marginBottom: 24, boxShadow: "0 10px 30px rgba(0,0,0,.15)" }}>
          <canvas ref={canvasRef} style={{ display: "block", borderRadius: 8 }} />
        </div>
        <div style={{ background: "#0f172a", borderRadius: 12, padding: "16px 24px", marginBottom: 16, display: "inline-flex", alignItems: "center", gap: 16 }}>
          <div>
            <div style={{ fontSize: 11, color: "#64748b", fontWeight: 700, textTransform: "uppercase", letterSpacing: 1, marginBottom: 4 }}>Join Code</div>
            <div style={{ fontSize: 22, fontWeight: 900, color: "#f8fafc", letterSpacing: 2, fontFamily: "monospace" }}>{accessLoading && !displayCode ? "Generating..." : displayCode}</div>
            {timedAccess && expiresAt && (
              <div style={{ fontSize: 12, color: remainingSeconds > 0 ? "#86efac" : "#fca5a5", marginTop: 5 }}>
                {remainingSeconds > 0 ? `Expires in ${formatDuration(remainingSeconds)}` : "Expired — generating a new QR..."}
              </div>
            )}
          </div>
          <button onClick={copy} style={{ background: copied ? "#059669" : "#1e40af", border: "none", borderRadius: 8, color: "#fff", padding: "8px 14px", cursor: "pointer", fontFamily: "inherit", fontWeight: 600, fontSize: 13, transition: "all .2s" }}>
           {copied ? " Copied" : "Copy"}
          </button>
        </div>
        <p style={{ fontSize: 13, color: "#94a3b8", margin: "0 0 18px" }}>
          {timedAccess ? "This QR rotates automatically when it expires. Previously issued QR images stop working." : "Students scan this QR code or enter the code manually to access this content."}
        </p>
        <Btn variant="ghost" onClick={onClose} style={{ justifyContent: "center" }}>Close</Btn>
      </div>
    </Modal>
  );
};

//  Sidebar 
const Sidebar = ({ user, activeTab, setTab, tabs, onLogout }) => (
  <div style={{ width: 240, minHeight: "100vh", background: "#0f172a", display: "flex", flexDirection: "column", padding: "0 0 24px", flexShrink: 0 }}>
    <div style={{ padding: "28px 20px 20px", borderBottom: "1px solid #1e293b" }}>
      <div style={{ fontSize: 22, fontWeight: 800, color: "#fff", letterSpacing: -0.5 }}> Quizly</div>
      <div style={{ marginTop: 16, display: "flex", alignItems: "center", gap: 10 }}>
        <div style={{ width: 38, height: 38, borderRadius: "50%", background: roleColor[user.role], display: "flex", alignItems: "center", justifyContent: "center", color: "#fff", fontWeight: 800, fontSize: 15, flexShrink: 0 }}>{user.name[0]}</div>
        <div>
          <div style={{ color: "#f1f5f9", fontWeight: 600, fontSize: 13 }}>{user.name}</div>
          <Badge role={user.role} />
        </div>
      </div>
    </div>
    <nav style={{ flex: 1, padding: "16px 12px", display: "flex", flexDirection: "column", gap: 4 }}>
     {tabs.map(t => (
        <button key={t.id} onClick={() => setTab(t.id)} style={{ background: activeTab === t.id ? "#1e40af" : "transparent", color: activeTab === t.id ? "#fff" : "#94a3b8", border: "none", cursor: "pointer", padding: "10px 14px", borderRadius: 8, textAlign: "left", fontFamily: "inherit", fontWeight: 600, fontSize: 14, display: "flex", alignItems: "center", gap: 10, transition: "all .15s" }}>
          <span style={{ fontSize: 18 }}>{t.icon}</span>{t.label}
        </button>
      ))}
    </nav>
    <div style={{ padding: "0 12px" }}>
      <button onClick={onLogout} style={{ width: "100%", background: "transparent", color: "#94a3b8", border: "1px solid #334155", padding: "9px 14px", borderRadius: 8, cursor: "pointer", fontFamily: "inherit", fontWeight: 600, fontSize: 14, textAlign: "left" }}> Logout</button>
    </div>
  </div>
);

//  ADMIN MODULE 
export const AdminApp = ({ db, setDb, user, onLogout }) => {
  const [tab, setTab]     = useState("overview");
  const [modal, setModal] = useState(null);
  const [form, setForm]   = useState({});
  const [err, setErr]     = useState("");
  const [qrTarget, setQrTarget] = useState(null);
  const [invitationForm, setInvitationForm] = useState({ name: "", email: "", role: "teacher" });
  const [invitationLinks, setInvitationLinks] = useState([]);
  const [bulkCsv, setBulkCsv] = useState("name,email,role,usn,department,program,batch\n");
  const [setupError, setSetupError] = useState("");
  const [setupWorking, setSetupWorking] = useState(false);
  const [departmentName, setDepartmentName] = useState("");
  const [programName, setProgramName] = useState("");
  const [batchName, setBatchName] = useState("");
  const [termForm, setTermForm] = useState({ name: "", startsAt: "", endsAt: "" });
  const [independentFaculty, setIndependentFaculty] = useState([]);
  const [managedInstitutions, setManagedInstitutions] = useState([]);
  const [platformError, setPlatformError] = useState("");

  const teachers = db.users.filter(u => u.role === "teacher");
  const platformAdministrator = Boolean(user.isSuperAdmin || user.legacyVerificationExempt);

  const loadIndependentFaculty = useCallback(async () => {
    if (!platformAdministrator) return;
    try {
      const listIndependentFaculty = httpsCallable(functions, "listIndependentFaculty");
      const result = await listIndependentFaculty({});
      setIndependentFaculty(result.data.faculty || []);
      setPlatformError("");
    } catch (error) {
      setPlatformError(getCallableErrorMessage(error, "Unable to load independent faculty accounts."));
    }
  }, [platformAdministrator]);

  const loadManagedInstitutions = useCallback(async () => {
    if (!platformAdministrator) return;
    try {
      const listManagedInstitutions = httpsCallable(functions, "listManagedInstitutions");
      const result = await listManagedInstitutions({});
      setManagedInstitutions(result.data.institutions || []);
      setPlatformError("");
    } catch (error) {
      setPlatformError(getCallableErrorMessage(error, "Unable to load institutions."));
    }
  }, [platformAdministrator]);

  useEffect(() => {
    loadIndependentFaculty();
    loadManagedInstitutions();
  }, [loadIndependentFaculty, loadManagedInstitutions]);

  const tabs = platformAdministrator
    ? [
        { id: "overview", label: "Control Center", icon: "" },
        { id: "platformInstitutions", label: "Institutions", icon: "" },
        { id: "platformFaculty", label: "Independent Faculty", icon: "" }
      ]
    : [
        { id: "overview", label: "Overview", icon: "" },
        { id: "users", label: "Users", icon: "" },
        { id: "courses", label: "Courses", icon: "" },
        { id: "quizzes", label: "All Quizzes", icon: "" },
        { id: "integrity", label: "Exam Integrity", icon: "" },
        { id: "institution", label: "Institution", icon: "" },
        { id: "onboarding", label: "Onboarding", icon: "" },
        { id: "credentials", label: "Accounts", icon: "" }
      ];

  const openModal = (type, data = {}) => { setModal(type); setForm(data); setErr(""); };
  const closeModal = () => { setModal(null); setForm({}); setErr(""); };
  const institution = db.settings.find(item => item.type === "institution" || item.id === "institution" || item.id.endsWith("_institution")) || {};
  const organization = db.organizations[0] || {};

  const invitationUrl = token => `${window.location.origin}${window.location.pathname}?invite=${encodeURIComponent(token)}`;

  const inviteMember = async () => {
    if (!invitationForm.email.trim()) return setSetupError("Enter an email address.");
    setSetupWorking(true);
    setSetupError("");
    try {
      const createInvitation = httpsCallable(functions, "createInvitation");
      const result = await createInvitation({ ...invitationForm, inviteBaseUrl: `${window.origin}${window.location.pathname}` });
      setInvitationLinks(previous => [...previous, { email: invitationForm.email.trim(), url: invitationUrl(result.data.token) }]);
      setInvitationForm({ name: "", email: "", role: invitationForm.role });
    } catch (error) {
      setSetupError(error.message);
    } finally {
      setSetupWorking(false);
    }
  };

  const importInvitations = async () => {
    const lines = bulkCsv.split(/\r?\n/).filter(line => line.trim());
    if (lines.length < 2) return setSetupError("Paste a CSV header and at least one user row.");
    const headers = lines[0].split(",").map(value => value.trim().toLowerCase());
    const rows = lines.slice(1).map(line => {
      const values = line.split(",").map(value => value.trim());
      return headers.reduce((record, header, index) => ({ ...record, [header]: values[index] || "" }), {});
    });
    setSetupWorking(true);
    setSetupError("");
    try {
      const bulkCreateInvitations = httpsCallable(functions, "bulkCreateInvitations");
      const result = await bulkCreateInvitations({ rows, inviteBaseUrl: `${window.origin}${window.location.pathname}` });
      setInvitationLinks(previous => [...previous, ...result.data.invitations.map(item => ({ email: item.email, url: invitationUrl(item.token) }))]);
      if (result.data.errors.length) setSetupError(`${result.data.errors.length} row(s) could not be imported.`);
    } catch (error) {
      setSetupError(error.message);
    } finally {
      setSetupWorking(false);
    }
  };

  const addDepartment = async () => {
    if (!departmentName.trim()) return;
    await addDoc(collection(firestore, "departments"), {
      organizationId: user.organizationId,
      name: departmentName.trim(),
      status: "active",
      createdAt: new Date().toISOString()
    });
    setDepartmentName("");
  };

  const addAcademicTerm = async () => {
    if (!termForm.name.trim()) return;
    await addDoc(collection(firestore, "academicTerms"), {
      organizationId: user.organizationId,
      name: termForm.name.trim(),
      startsAt: termForm.startsAt,
      endsAt: termForm.endsAt,
      status: "active",
      createdAt: new Date().toISOString()
    });
    setTermForm({ name: "", startsAt: "", endsAt: "" });
  };

  const addCatalogItem = async (collectionName, name, clear) => {
    if (!name.trim()) return;
    await addDoc(collection(firestore, collectionName), {
      organizationId: user.organizationId,
      name: name.trim(),
      status: "active",
      createdAt: new Date().toISOString()
    });
    clear("");
  };

  const activateWorkspace = async () => {
    setSetupWorking(true);
    setSetupError("");
    try {
      const activateOrganization = httpsCallable(functions, "activateOrganization");
      await activateOrganization({});
      alert("Institution activated successfully.");
    } catch (error) {
      setSetupError(error.message);
    } finally {
      setSetupWorking(false);
    }
  };

  const saveInstitution = async () => {
    try {
      const data = {
        organizationId: user.organizationId,
        type: "institution",
        college: form.college || "",
        department: form.department || "",
        address: form.address || "",
        website: form.website || "",
        accreditation: form.accreditation || "",
        logoUrl: form.logoUrl || "",
        updatedAt: new Date().toISOString()
      };
      const institutionId = `${user.organizationId}_institution`;
      await setDoc(doc(firestore, "settings", institutionId), data, { merge: true });
      setDb(d => ({ ...d, settings: [...d.settings.filter(item => item.type !== "institution" && item.id !== "institution" && !item.id.endsWith("_institution")), { id: institutionId, ...data }] }));
      closeModal();
    } catch (error) {
      alert(error.message);
    }
  };

  const saveUser = async () => {
    try {
      const profile = {
        name: form.name || "",
        email: form.email || "",
        role: form.role || "student",
        usn: form.usn || "",
        college: form.college || "",
        department: form.department || "",
        designation: form.designation || "",
        employeeId: form.employeeId || "",
        programId: form.programId || "",
        logoUrl: form.logoUrl || "",
        updatedAt: new Date().toISOString()
      };
      if (form.independent) {
        const createIndependentFaculty = httpsCallable(functions, "createIndependentFaculty");
        const result = await createIndependentFaculty({
          ...profile,
          password: form.password,
          plan: form.plan || "monthly",
          billingMode: form.billingMode || "subscription"
        });
        await loadIndependentFaculty();
        alert(result.data.subscription.status === "active" ? "Complimentary faculty workspace created." : "Faculty workspace created and awaiting subscription payment.");
      } else if (form.id) {
        await setDoc(doc(firestore, "users", form.id), profile, { merge: true });
      } else {
        const createManagedUser = httpsCallable(functions, "createManagedUser");
        await createManagedUser({ ...profile, password: form.password });
      }
      closeModal();
    } catch (error) {
      alert(error.message);
    }
  };

  const createInstitutionAccount = async () => {
    try {
      const createManagedInstitution = httpsCallable(functions, "createManagedInstitution");
      const result = await createManagedInstitution(form);
      await loadManagedInstitutions();
      closeModal();
      alert(result.data.subscription.status === "active" ? "Complimentary institution activated." : "Institution created. Activate it after receiving the UPI payment.");
    } catch (error) {
      setErr(error.message || "Unable to create the institution.");
    }
  };

  const activateInstitution = async (institution) => {
    const paymentReference = window.prompt(`Enter the UPI transaction reference for ${institution.name}:`);
    if (!paymentReference?.trim()) return;
    try {
      const activateInstitutionSubscription = httpsCallable(functions, "activateInstitutionSubscription");
      await activateInstitutionSubscription({ organizationId: institution.id, paymentReference: paymentReference.trim() });
      await loadManagedInstitutions();
    } catch (error) {
      alert(error.message || "Unable to activate the subscription.");
    }
  };

  const deleteUser = async (id) => {
    if (!window.confirm("Delete this user profile?")) return;

    try {
      const deleteManagedUser = httpsCallable(functions, "deleteManagedUser");
      await deleteManagedUser({ uid: id });
      setDb(d => ({ ...d, users: d.users.filter(u => u.id !== id) }));
    } catch (err) {
      alert(err.message);
    }
  };

  const myCourses = db.courses.filter(course => course.teacherId === user.id);
  const myQuizzes = db.quizzes.filter(quiz => myCourses.some(course => course.id === quiz.courseId));
  const [courseForm, setCourseForm] = useState({ name: "", description: "" });
  const [saving, setSaving] = useState(false);
  const createCourse = async () => {
    if (!courseForm.name.trim()) return setErr("Course name is required.");
    setSaving(true);
    try {
      const course = {
        organizationId: user.organizationId,
        name: courseForm.name.trim(),
        description: courseForm.description || "",
        teacherId: user.id,
        joinCode: genCode("CRS-"),
        createdAt: new Date().toISOString()
      };
      const ref = await addDoc(collection(firestore, "courses"), course);
      setDb(previous => ({ ...previous, courses: [...previous.courses, { id: ref.id, ...course }] }));
      setModal(null);
      setCourseForm({ name: "", description: "" });
      setErr("");
    } catch (createError) {
      setErr(createError.message || "Unable to create the course.");
    } finally {
      setSaving(false);
    }
  };

  const saveCourse = async () => {
    if (!form.name || !form.teacherId) return setErr("Name and teacher required.");

    try {
      const courseData = {
        organizationId: user.organizationId,
        name: form.name,
        description: form.description || "",
        teacherId: form.teacherId,
        programId: form.programId || db.users.find(item => item.id === form.teacherId)?.programId || "",
        joinCode: form.joinCode || genCode("CRS-"),
        createdAt: form.createdAt || new Date().toISOString()
      };

      if (form.id) {
        await setDoc(doc(firestore, "courses", form.id), courseData, { merge: true });
        setDb(d => ({
          ...d,
          courses: d.courses.map(c => c.id === form.id ? { id: form.id, ...courseData } : c)
        }));
      } else {
        const ref = await addDoc(collection(firestore, "courses"), courseData);
        setDb(d => ({
          ...d,
          courses: [...d.courses, { id: ref.id, ...courseData }]
        }));
      }

      closeModal();
    } catch (err) {
      alert(err.message);
    }
  };

  const deleteCourse = async (id) => {
    if (!window.confirm("Delete this course?")) return;

    try {
      const relatedQuizzes = db.quizzes.filter(q => q.courseId === id);
      const relatedQuizIds = relatedQuizzes.map(q => q.id);
      const relatedEnrollments = db.enrollments.filter(e => e.courseId === id);
      const relatedAttempts = db.attempts.filter(a => relatedQuizIds.includes(a.quizId));

      await Promise.all([
        deleteDoc(doc(firestore, "courses", id)),
        ...relatedQuizzes.map(q => deleteDoc(doc(firestore, "quizzes", q.id))),
        ...relatedEnrollments.map(e => deleteDoc(doc(firestore, "enrollments", e.id))),
        ...relatedAttempts.map(a => deleteDoc(doc(firestore, "attempts", a.id)))
      ]);

      setDb(d => ({
        ...d,
        courses: d.courses.filter(c => c.id !== id),
        quizzes: d.quizzes.filter(q => q.courseId !== id),
        enrollments: d.enrollments.filter(e => e.courseId !== id),
        attempts: d.attempts.filter(a => !relatedQuizIds.includes(a.quizId))
      }));

      alert("Course deleted successfully");
    } catch (err) {
      alert(err.message);
    }
  };

  return (
    <div style={{ display: "flex" }}>
      <Sidebar user={user} activeTab={tab} setTab={setTab} tabs={tabs} onLogout={onLogout} />
      <main style={{ flex: 1, padding: 32, background: "#f8fafc", minHeight: "100vh" }}>

       {tab === "overview" && (
          <>
            <h2 style={{ margin: "0 0 24px", fontWeight: 800, fontSize: 26, color: "#0f172a" }}>Welcome, {String(user.name || "Faculty").split(" ")[0]}</h2>
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 32 }}>
              <Stat label="My Courses" value={myCourses.length} color="#2563eb" />
              <Stat label="My Quizzes" value={myQuizzes.length} color="#7c3aed" />
            </div>
          </>
        )}
        {tab === "courses" && (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 24 }}>
              <h2 style={{ margin: 0 }}>My Courses</h2>
              <Btn onClick={() => { setForm({ name: "", description: "" }); setModal("course"); }}>+ New Course</Btn>
            </div>
            {myCourses.length === 0 ? <Card>No courses assigned yet.</Card> : <div style={{ display: "grid", gap: 12 }}>{myCourses.map(course => (
              <Card key={course.id}>
                <div style={{ fontWeight: 700 }}>{course.name}</div>
                <div style={{ color: "#64748b", fontSize: 13 }}>{course.description}</div>
                {course.joinCode && <div style={{ marginTop: 8, fontFamily: "monospace", fontWeight: 700 }}>{course.joinCode}</div>}
              </Card>
            ))}</div>}
          </>
        )}
        {tab === "quizzes" && (
          <>
            <h2 style={{ margin: "0 0 24px" }}>My Quizzes</h2>
            {myQuizzes.length === 0 ? <Card>No quizzes available yet.</Card> : <div style={{ display: "grid", gap: 12 }}>{myQuizzes.map(quiz => (
              <Card key={quiz.id}><div style={{ fontWeight: 700 }}>{quiz.title}</div><div style={{ color: "#64748b", fontSize: 13 }}>{quiz.description}</div></Card>
            ))}</div>}
          </>
        )}
      </main>
      {modal === "course" && <Modal title="Create course" onClose={() => setModal(null)}>
        <Input label="Course name" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} />
        <Textarea label="Description" value={form.description} onChange={event => setForm({ ...form, description: event.target.value })} />
        {err && <p style={{ color: "#dc2626" }}>{err}</p>}
        <Btn disabled={saving} onClick={createCourse}>{saving ? "Creating..." : "Create course"}</Btn>
      </Modal>}
    </div>
  );
};

//  TEACHER MODULE
const TeacherApp = ({ db, setDb, user, onLogout }) => {
  const [tab, setTab]     = useState("overview");
  const [modal, setModal] = useState(null);
  const [form, setForm]   = useState({ name: "", description: "" });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const myCourses = db.courses.filter(course => course.teacherId === user.id);
  const myCourseIds = myCourses.map(course => course.id);
  const myQuizzes = db.quizzes.filter(quiz => myCourseIds.includes(quiz.courseId));
  const tabs = [
    { id: "overview", label: "Overview", icon: "" },
    { id: "courses", label: "My Courses", icon: "" },
    { id: "quizzes", label: "My Quizzes", icon: "" }
  ];

  const createCourse = async () => {
    if (!form.name.trim()) return setError("Course name is required.");
    setSaving(true);
    setError("");
    try {
      const course = {
        organizationId: user.organizationId,
        name: form.name.trim(),
        description: form.description || "",
        teacherId: user.id,
        joinCode: genCode("CRS-"),
        createdAt: new Date().toISOString()
      };
      const ref = await addDoc(collection(firestore, "courses"), course);
      setDb(previous => ({ ...previous, courses: [...previous.courses, { id: ref.id, ...course }] }));
      setModal(null);
      setForm({ name: "", description: "" });
    } catch (createError) {
      setError(createError.message || "Unable to create the course.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ display: "flex" }}>
      <Sidebar user={user} activeTab={tab} setTab={setTab} tabs={tabs} onLogout={onLogout} />
      <main style={{ flex: 1, padding: 32, background: "#f8fafc", minHeight: "100vh" }}>

       {tab === "overview" && (
          <>
            <h2 style={{ margin: "0 0 24px", fontWeight: 800, fontSize: 26, color: "#0f172a" }}>Welcome, {String(user.name || "Faculty").split(" ")[0]}</h2>
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 32 }}>
              <Stat label="My Courses" value={myCourses.length} color="#2563eb" />
              <Stat label="My Quizzes" value={myQuizzes.length} color="#7c3aed" />
            </div>
          </>
        )}
        {tab === "courses" && (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 24 }}>
              <h2 style={{ margin: 0 }}>My Courses</h2>
              <Btn onClick={() => { setForm({ name: "", description: "" }); setModal("course"); }}>+ New Course</Btn>
            </div>
            {myCourses.length === 0 ? <Card>No courses assigned yet.</Card> : <div style={{ display: "grid", gap: 12 }}>{myCourses.map(course => (
              <Card key={course.id}>
                <div style={{ fontWeight: 700 }}>{course.name}</div>
                <div style={{ color: "#64748b", fontSize: 13 }}>{course.description}</div>
                {course.joinCode && <div style={{ marginTop: 8, fontFamily: "monospace", fontWeight: 700 }}>{course.joinCode}</div>}
              </Card>
            ))}</div>}
          </>
        )}
        {tab === "quizzes" && (
          <>
            <h2 style={{ margin: "0 0 24px" }}>My Quizzes</h2>
            {myQuizzes.length === 0 ? <Card>No quizzes available yet.</Card> : <div style={{ display: "grid", gap: 12 }}>{myQuizzes.map(quiz => (
              <Card key={quiz.id}><div style={{ fontWeight: 700 }}>{quiz.title}</div><div style={{ color: "#64748b", fontSize: 13 }}>{quiz.description}</div></Card>
            ))}</div>}
          </>
        )}
      </main>
      {modal === "course" && <Modal title="Create course" onClose={() => setModal(null)}>
        <Input label="Course name" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} />
        <Textarea label="Description" value={form.description} onChange={event => setForm({ ...form, description: event.target.value })} />
        {error && <p style={{ color: "#dc2626" }}>{error}</p>}
        <Btn disabled={saving} onClick={createCourse}>{saving ? "Creating..." : "Create course"}</Btn>
      </Modal>}
    </div>
  );
};

//  STUDENT MODULE
const StudentApp = ({ db, setDb, user, onLogout }) => {
  const [tab, setTab]             = useState("join");
  const [codeInput, setCodeInput] = useState("");
  const [codeError, setCodeError] = useState("");
  const [selectedCourse, setSelectedCourse]     = useState(null);
  const [activeQuiz, setActiveQuiz]             = useState(null);
  const [answers, setAnswers]                   = useState({});
  const [submitted, setSubmitted]               = useState(false);
  const [result, setResult]                     = useState(null);
  const [currentQuestion, setCurrentQuestion]   = useState(0);
  const [remainingSeconds, setRemainingSeconds] = useState(null);
  const [submitting, setSubmitting]             = useState(false);
  const submitQuizRef                           = useRef(null);
  const [violationCount, setViolationCount]     = useState(0);
  const [startedAt, setStartedAt]               = useState(null);
  const [showRegistration, setShowRegistration] = useState(false);
  const [pendingQuiz, setPendingQuiz]           = useState(null);
  const [pendingAccessToken, setPendingAccessToken] = useState("");

  const [studentName, setStudentName] = useState(user.name || "");
  const [studentUSN, setStudentUSN]   = useState(user.usn  || "");

  const myEnrollments = db.enrollments.filter(e => e.studentId === user.id);
  const myCourseIds   = myEnrollments.map(e => e.courseId);
  const myAttempts    = db.attempts.filter(a => a.studentId === user.id);
  const quizSessionKey = `quizlyActiveQuiz:${user.id}`;

  useEffect(() => {
    const saved = localStorage.getItem(quizSessionKey);
    if (!saved || activeQuiz) return;
    try {
      const session = JSON.parse(saved);
      const sourceQuiz = db.quizzes.find(q => q.id === session.quizId);
      const quiz = sourceQuiz && session.questions ? { ...sourceQuiz, questions: session.questions } : sourceQuiz;
      if (!quiz) return localStorage.removeItem(quizSessionKey);
      setActiveQuiz(quiz);
      setAnswers(session.answers || {});
      setStudentName(session.studentName || user.name || "");
      setStudentUSN(session.studentUSN || user.usn || "");
      setCurrentQuestion(session.currentQuestion || 0);
      setRemainingSeconds(session.endsAt ? Math.max(0, Math.ceil((session.endsAt - Date.now()) / 1000)) : null);
      setViolationCount(session.violationCount || 0);
      setStartedAt(session.startedAt || new Date().toISOString());
    } catch {
      localStorage.removeItem(quizSessionKey);
    }
  }, [db.quizzes, activeQuiz, quizSessionKey, user.name, user.usn]);

  useEffect(() => {
    if (!activeQuiz || submitted) return;
    const existing = localStorage.getItem(quizSessionKey);
    let endsAt = null;
    try { endsAt = existing ? JSON.parse(existing).endsAt : null; } catch { endsAt = null; }
    if (!endsAt && activeQuiz.durationMinutes > 0) endsAt = Date.now() + activeQuiz.durationMinutes * 60 * 1000;
    localStorage.setItem(quizSessionKey, JSON.stringify({
      quizId: activeQuiz.id,
      answers,
      studentName,
      studentUSN,
      currentQuestion,
      endsAt,
      questions: activeQuiz.questions,
      violationCount,
      startedAt
    }));
  }, [activeQuiz, answers, currentQuestion, studentName, studentUSN, submitted, quizSessionKey, violationCount, startedAt]);

  useEffect(() => {
    if (!activeQuiz || submitted) return;
    const timer = window.setTimeout(async () => {
      const sessionId = `${activeQuiz.id}_${user.id}`;
      const saved = localStorage.getItem(quizSessionKey);
      let endsAt = null;
      try { endsAt = saved ? JSON.parse(saved).endsAt : null; } catch { endsAt = null; }
      try {
        await setDoc(doc(firestore, "quizSessions", sessionId), {
          organizationId: user.organizationId,
          quizId: activeQuiz.id,
          studentId: user.id,
          studentName: studentName.trim(),
          studentUSN: studentUSN.trim(),
          answers,
          currentQuestion,
          questions: activeQuiz.questions,
          endsAt,
          startedAt: startedAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          violationCount,
          status: "active"
        }, { merge: true });
      } catch (error) {
        console.error("Quiz autosave failed:", error);
      }
    }, 500);
    return () => window.clearTimeout(timer);
  }, [activeQuiz, answers, currentQuestion, studentName, studentUSN, submitted, user.id, user.organizationId, quizSessionKey, violationCount, startedAt]);

  //  Read QR code from URL once on mount only 
useEffect(() => {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");

  if (!code) return;

  const upper = code.toUpperCase();

  setCodeInput(upper);

  const quiz = db.quizzes.find(q => q.accessToken?.toUpperCase() === upper);

  if (quiz && isQuizAccessValid(quiz, upper)) {
    setPendingQuiz(quiz);
    setPendingAccessToken(upper);
    setShowRegistration(true);
    setCodeError("");
  } else if (db.quizzes.length) {
    setCodeError("This quiz QR code is invalid or has expired. Ask your teacher for the current QR code.");
  }

}, [db.quizzes]);//  empty: run once on mount only

  const tabs = [
   { id: "join",      label: "Join via Code", icon: "" },
   { id: "mycourses", label: "My Courses",     icon: "" },
   { id: "myresults", label: "My Results",     icon: "" },
  ];

  //  Join via code 
  const handleJoin = async () => {
    const code = codeInput.trim().toUpperCase();
    if (!code) { setCodeError("Please enter a code."); return; }

    const course = db.courses.find(c => c.joinCode?.toUpperCase() === code);
    if (course) {
      const already = myEnrollments.find(e => e.courseId === course.id);
      if (!already) {
        try {
          const enrollmentData = {
            organizationId: user.organizationId,
            studentId: user.id,
            studentName: user.name || "",
            studentUSN: user.usn || "",
            courseId: course.id,
            createdAt: new Date().toISOString()
          };
          const ref = await addDoc(collection(firestore, "enrollments"), enrollmentData);
          setDb(d => ({
            ...d,
            enrollments: [...d.enrollments, { id: ref.id, ...enrollmentData }]
          }));
        } catch (err) {
          alert(err.message);
          return;
        }
      }
      alert(`Joined ${course.name}`);
      setCodeInput("");
      setCodeError("");
      return;
    }

    const quiz = db.quizzes.find(q => q.accessToken?.toUpperCase() === code);
    if (quiz && isQuizAccessValid(quiz, code)) {
      setPendingQuiz(quiz);
      setPendingAccessToken(code);
      setShowRegistration(true);
      setCodeInput("");
      setCodeError("");
      return;
    }

    setCodeError(code.startsWith("QZ-") ? "This quiz access code is invalid or expired. Ask your teacher for the current QR code." : "Invalid code.");
  };

  //  Launch quiz (after registration) 
  const launchQuiz = async (quiz) => {
    const alreadyAttempted = db.attempts.find(
      a => a.studentId === user.id && a.quizId === quiz.id
    );
    if (alreadyAttempted) {
      alert("You have already attempted this quiz.");
      return;
    }
    const sessionId = `${quiz.id}_${user.id}`;
    try {
      const saved = await getDoc(doc(firestore, "quizSessions", sessionId));
      if (saved.exists() && saved.data().status === "active") {
        const session = saved.data();
        setActiveQuiz({ ...quiz, questions: session.questions || quiz.questions });
        setAnswers(session.answers || {});
        setStudentName(session.studentName || user.name || "");
        setStudentUSN(session.studentUSN || user.usn || "");
        setCurrentQuestion(session.currentQuestion || 0);
        setRemainingSeconds(session.endsAt ? Math.max(0, Math.ceil((session.endsAt - Date.now()) / 1000)) : null);
        setViolationCount(session.violationCount || 0);
        setStartedAt(session.startedAt || new Date().toISOString());
        setSubmitted(false);
        setResult(null);
        return;
      }
    } catch (error) {
      console.error("Unable to restore Firestore quiz session:", error);
    }
    const preparedQuiz = prepareStudentQuiz(quiz);
    setActiveQuiz(preparedQuiz);
    setAnswers({});
    setCurrentQuestion(0);
    setViolationCount(0);
    setStartedAt(new Date().toISOString());
    setRemainingSeconds(preparedQuiz.durationMinutes > 0 ? preparedQuiz.durationMinutes * 60 : null);
    setSubmitted(false);
    setResult(null);
    if (preparedQuiz.secureMode && document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  };

  //  Registration screen handler 
  const startRegisteredQuiz = () => {
    if (!studentName.trim()) { alert("Please enter your name."); return; }
    if (!studentUSN.trim()) { alert("Please enter your USN."); return; }
    const latestQuiz = db.quizzes.find(quiz => quiz.id === pendingQuiz?.id);
    if (!latestQuiz || !isQuizAccessValid(latestQuiz, pendingAccessToken)) {
      setShowRegistration(false);
      setPendingQuiz(null);
      setPendingAccessToken("");
      setCodeError("This quiz QR code expired before the quiz started. Scan the current QR code.");
      setTab("join");
      return;
    }

    const normalizedUSN = studentUSN.trim().toLowerCase();
    const sameUsnAttempt = db.attempts.find(a =>
      a.quizId === pendingQuiz?.id &&
      (a.studentUSN || "").trim().toLowerCase() === normalizedUSN
    );

    if (sameUsnAttempt) {
      alert("This USN has already attempted this quiz.");
      return;
    }

    setShowRegistration(false);
    launchQuiz(latestQuiz);
  };

  //  Open registration before launching from course view 
  const openRegistrationFor = (quiz) => {
    const alreadyAttempted = db.attempts.find(
      a => a.studentId === user.id && a.quizId === quiz.id
    );
    if (alreadyAttempted) {
      alert("You have already attempted this quiz.");
      return;
    }
    setCodeError(`Scan the current QR code shared by your teacher to enter “${quiz.title}”.`);
    setCodeInput("");
    setTab("join");
  };

  //  Submit quiz 
  const submitQuiz = async (force = false, autoSubmitReason = "") => {
    if (submitting || submitted) return;
    const answeredCount = activeQuiz.questions.filter((question, index) => {
      const answer = answers[index];
      if (isTextQuestion(question)) return String(answer || "").trim().length > 0;
      return Array.isArray(answer) ? answer.length > 0 : answer !== undefined;
    }).length;
    if (!force && answeredCount < activeQuiz.questions.length) {
      alert("Please answer all questions before submitting.");
      return;
    }

    const normalizedUSN = studentUSN.trim().toLowerCase();
    const sameUsnAttempt = db.attempts.find(a =>
      a.quizId === activeQuiz.id &&
      (a.studentUSN || "").trim().toLowerCase() === normalizedUSN
    );

    if (sameUsnAttempt) {
      alert("This USN has already attempted this quiz.");
      setActiveQuiz(null);
      setTab("myresults");
      return;
    }

    const score = activeQuiz.questions.reduce((total, question, index) =>
      total + scoreQuestion(question, answers[index]), 0);
    const maximumScore = getQuizMaximumScore(activeQuiz);

    const attemptData = {
      organizationId: user.organizationId,
      studentId: user.id,
      studentName: studentName.trim(),
      studentUSN: studentUSN.trim(),
      quizId: activeQuiz.id,
      answers: { ...answers },
      score: Number(score.toFixed(2)),
      maximumScore,
      autoSubmitted: Boolean(autoSubmitReason),
      autoSubmitReason,
      violationCount,
      startedAt,
      timeTakenSeconds: startedAt ? Math.max(0, Math.round((Date.now() - new Date(startedAt).getTime()) / 1000)) : null,
      completedAt: new Date().toISOString()
    };

    try {
      setSubmitting(true);
      const ref = await addDoc(collection(firestore, "attempts"), attemptData);
      const attempt = { id: ref.id, ...attemptData };

      setDb(d => ({ ...d, attempts: [...d.attempts, attempt] }));
      await setDoc(doc(firestore, "quizSessions", `${activeQuiz.id}_${user.id}`), {
        organizationId: user.organizationId,
        status: "completed",
        completedAt: attemptData.completedAt,
        updatedAt: attemptData.completedAt
      }, { merge: true });
      setResult({ score: attemptData.score, total: maximumScore });
      setSubmitted(true);
      localStorage.removeItem(quizSessionKey);
    } catch (err) {
      alert(err.message);
    } finally {
      setSubmitting(false);
    }
  };
  submitQuizRef.current = submitQuiz;

  useEffect(() => {
    if (!activeQuiz?.secureMode || submitted) return;
    const recordViolation = async (type) => {
      const nextCount = violationCount + 1;
      setViolationCount(nextCount);
      try {
        await addDoc(collection(firestore, "integrityLogs"), {
          organizationId: user.organizationId,
          quizId: activeQuiz.id,
          studentId: user.id,
          studentName: studentName.trim(),
          studentUSN: studentUSN.trim(),
          type,
          violationCount: nextCount,
          createdAt: new Date().toISOString()
        });
      } catch (error) {
        console.error("Unable to record integrity event:", error);
      }
      if (nextCount >= (activeQuiz.maxViolations || 3)) {
        submitQuizRef.current?.(true, `Integrity limit reached: ${type}`);
      }
    };
    const blockContextMenu = event => { event.preventDefault(); recordViolation("Right-click blocked"); };
    const blockClipboard = event => { event.preventDefault(); recordViolation(`${event.type} blocked`); };
    const blockKeys = event => {
      if (event.ctrlKey && ["c", "a", "x", "v"].includes(event.key.toLowerCase())) {
        event.preventDefault();
        recordViolation(`Ctrl+${event.key.toUpperCase()} blocked`);
      }
    };
    const monitorVisibility = () => {
      if (document.hidden) recordViolation("Browser tab switched");
    };
    const monitorFullscreen = () => {
      if (!document.fullscreenElement) recordViolation("Fullscreen exited");
    };
    document.addEventListener("contextmenu", blockContextMenu);
    document.addEventListener("copy", blockClipboard);
    document.addEventListener("cut", blockClipboard);
    document.addEventListener("paste", blockClipboard);
    document.addEventListener("keydown", blockKeys);
    document.addEventListener("visibilitychange", monitorVisibility);
    document.addEventListener("fullscreenchange", monitorFullscreen);
    return () => {
      document.removeEventListener("contextmenu", blockContextMenu);
      document.removeEventListener("copy", blockClipboard);
      document.removeEventListener("cut", blockClipboard);
      document.removeEventListener("paste", blockClipboard);
      document.removeEventListener("keydown", blockKeys);
      document.removeEventListener("visibilitychange", monitorVisibility);
      document.removeEventListener("fullscreenchange", monitorFullscreen);
    };
  }, [activeQuiz, submitted, violationCount, user.id, user.organizationId, studentName, studentUSN]);

  useEffect(() => {
    if (!activeQuiz || submitted || remainingSeconds === null) return;
    if (remainingSeconds <= 0) {
      submitQuizRef.current?.(true, "Time expired");
      return;
    }
    const timer = window.setTimeout(() => setRemainingSeconds(value => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [activeQuiz, submitted, remainingSeconds]);

  //  Registration screen 
  if (showRegistration) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", justifyContent: "center", alignItems: "center", background: "#f8fafc", padding: 24 }}>
        <Card style={{ width: 450 }}>
          <h2 style={{ margin: "0 0 6px", fontWeight: 800, fontSize: 22, color: "#0f172a" }}>Student Registration</h2>
          <p style={{ margin: "0 0 24px", fontSize: 14, color: "#64748b" }}>
            Enter your details to start: <strong>{pendingQuiz?.title}</strong>
          </p>
          <Input
            label="Full Name"
            value={studentName}
            onChange={e => setStudentName(e.target.value)}
            placeholder="e.g. Priya Patel"
          />
          <Input
            label="USN / Faculty ID"
            value={studentUSN}
            onChange={e => setStudentUSN(e.target.value)}
            placeholder="e.g. 1RV21CS001"
          />
          <div style={{ display: "flex", gap: 10, marginTop: 8 }}>
            <Btn variant="ghost" onClick={() => { setShowRegistration(false); setPendingQuiz(null); }}>
              Cancel
            </Btn>
            <Btn onClick={startRegisteredQuiz}>Start Quiz </Btn>
          </div>
        </Card>
      </div>
    );
  }

  //  Quiz taking / results screen 
  if (activeQuiz) {
    const pct        = submitted ? Math.round((result.score / result.total) * 100) : 0;
    const grade      = pct >= 90 ? "A" : pct >= 75 ? "B" : pct >= 60 ? "C" : pct >= 50 ? "D" : "F";
    const gradeColor = pct >= 75 ? "#059669" : pct >= 50 ? "#d97706" : "#dc2626";
    const answeredCount = activeQuiz.questions.filter((question, index) => {
      const answer = answers[index];
      if (isTextQuestion(question)) return String(answer || "").trim().length > 0;
      return Array.isArray(answer) ? answer.length > 0 : answer !== undefined;
    }).length;

    return (
      <div style={{ minHeight: "100vh", background: "#f8fafc", userSelect: activeQuiz.secureMode ? "none" : "auto" }}>
        <div style={{ background: "#0f172a", padding: "16px 32px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ color: "#fff", fontWeight: 800, fontSize: 18 }}> Quizly {activeQuiz.title}</div>
         {!submitted && (
            <button onClick={() => setActiveQuiz(null)} style={{ background: "none", border: "1px solid #475569", color: "#94a3b8", padding: "6px 14px", borderRadius: 8, cursor: "pointer", fontFamily: "inherit" }}>
              Exit Quiz
            </button>
          )}
        </div>

        <div style={{ maxWidth: 760, margin: "40px auto", padding: "0 20px" }}>
         {!submitted ? (
            <>
              <div style={{ marginBottom: 28 }}>
                <h2 style={{ margin: "0 0 6px", fontWeight: 800, fontSize: 24, color: "#0f172a" }}>{activeQuiz.title}</h2>
                <p style={{ margin: 0, color: "#64748b", fontSize: 14 }}>{activeQuiz.description} {activeQuiz.questions.length} questions</p>
                {remainingSeconds !== null && (
                  <div style={{ marginBottom: 12, padding: "10px 14px", borderRadius: 8, background: remainingSeconds < 60 ? "#fee2e2" : "#eff6ff", color: remainingSeconds < 60 ? "#991b1b" : "#1e40af", fontWeight: 800 }}>
                    Time left: {String(Math.floor(remainingSeconds / 60)).padStart(2, "0")}:{String(remainingSeconds % 60).padStart(2, "0")}
                    <span style={{ marginLeft: 12, fontWeight: 500, fontSize: 12 }}>
                      Suggested pace: {Math.ceil((activeQuiz.durationMinutes * 60) / activeQuiz.questions.length)} seconds per question
                    </span>
                  </div>
                )}
                {activeQuiz.secureMode && (
                  <div style={{ marginBottom: 12, padding: "8px 12px", borderRadius: 8, background: "#fff7ed", color: "#9a3412", fontSize: 13 }}>
                    Secure exam mode active. Integrity violations: <strong>{violationCount} / {activeQuiz.maxViolations || 3}</strong>
                  </div>
                )}
                <div style={{ background: "#e2e8f0", borderRadius: 20, height: 6 }}>
                  <div style={{ height: 6, borderRadius: 20, background: "#1e40af", width: `${(answeredCount / activeQuiz.questions.length) * 100}%`, transition: "width .3s" }} />
                </div>
                                                             <p style={{ margin: "6px 0 0", fontSize: 13, color: "#64748b" }}>
                  Question {currentQuestion + 1} of {activeQuiz.questions.length} | {answeredCount} answered
                </p>
              </div>

             {activeQuiz.questions[currentQuestion] && (() => {
                const q = activeQuiz.questions[currentQuestion];
                const qi = currentQuestion;
                return <Card key={q.id} style={{ marginBottom: 16, border: answers[qi] !== undefined ? "2px solid #bfdbfe" : "1.5px solid #e2e8f0" }}>
                  {q.caseText && <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 8, padding: 12, marginBottom: 14, color: "#475569", fontSize: 14 }}>{q.caseText}</div>}
                  <div style={{ fontWeight: 700, marginBottom: 14, color: "#1e293b" }}>
                    <span style={{ color: "#2563eb", marginRight: 8 }}>Q{qi + 1}.</span>{q.text}
                  </div>
                  {isChoiceQuestion(q) ? <div style={{ display: "grid", gap: 8 }}>
                   {(q.options || []).map((opt, oi) => (
                      <label key={oi} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 14px", borderRadius: 8, cursor: "pointer", background: (Array.isArray(answers[qi]) ? answers[qi].includes(oi) : answers[qi] === oi) ? "#eff6ff" : "#f8fafc", border: (Array.isArray(answers[qi]) ? answers[qi].includes(oi) : answers[qi] === oi) ? "2px solid #2563eb" : "1.5px solid #e2e8f0", transition: "all .15s" }}>
                        <input
                          type={(q.type === "multiple" || normalizeCorrectAnswers(q).length > 1) ? "checkbox" : "radio"}
                          name={`q${qi}`}
                          checked={(q.type === "multiple" || normalizeCorrectAnswers(q).length > 1)
                            ? (answers[qi] || []).includes(oi)
                            : answers[qi] === oi}
                          onChange={() => {
                            if (q.type === "multiple" || normalizeCorrectAnswers(q).length > 1) {
                              const selected = Array.isArray(answers[qi]) ? answers[qi] : [];
                              const next = selected.includes(oi) ? selected.filter(value => value !== oi) : [...selected, oi];
                              setAnswers({ ...answers, [qi]: next });
                            } else {
                              setAnswers({ ...answers, [qi]: oi });
                            }
                          }}
                          style={{ accentColor: "#2563eb" }}
                        />
                        <span style={{ fontSize: 14 }}>{String.fromCharCode(65 + oi)}. {opt}</span>
                      </label>
                    ))}
                  </div> : (
                    <Textarea
                      label={normalizeQuestionType(q) === "numerical" ? "Your numerical answer" : "Your answer"}
                      value={answers[qi] || ""}
                      onChange={e => setAnswers({ ...answers, [qi]: e.target.value })}
                      placeholder={normalizeQuestionType(q) === "descriptive" || normalizeQuestionType(q) === "case-study" ? "Write your answer here..." : "Type your answer..."}
                      rows={normalizeQuestionType(q) === "descriptive" || normalizeQuestionType(q) === "case-study" ? 5 : 2}
                    />
                  )}
                  {(q.type === "multiple" || normalizeCorrectAnswers(q).length > 1) && <p style={{ color: "#64748b", fontSize: 12, marginBottom: 0 }}>Select all applicable answers.</p>}
                </Card>;
              })()}

              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "center", marginBottom: 18 }}>
                {activeQuiz.questions.map((q, index) => (
                  <button key={q.id} onClick={() => setCurrentQuestion(index)} style={{
                    width: 34, height: 34, borderRadius: 6, cursor: "pointer",
                    border: index === currentQuestion ? "2px solid #1e40af" : "1px solid #cbd5e1",
                    background: answers[index] === undefined || (Array.isArray(answers[index]) && !answers[index].length) || (isTextQuestion(q) && !String(answers[index] || "").trim()) ? "#fff" : "#dbeafe",
                    fontWeight: 700
                  }}>{index + 1}</button>
                ))}
              </div>

              <div style={{ display: "flex", justifyContent: "space-between", marginTop: 24 }}>
                <Btn variant="ghost" disabled={currentQuestion === 0} onClick={() => setCurrentQuestion(i => i - 1)}>Previous</Btn>
               
                {currentQuestion < activeQuiz.questions.length - 1
                  ? <Btn onClick={() => setCurrentQuestion(i => i + 1)}>Next</Btn>
                  : <Btn size="lg" variant="success" disabled={submitting} onClick={() => submitQuiz(false)}>{submitting ? "Submitting..." : "Submit Quiz"}</Btn>}
              </div>
            </>
          ) : (
            <>
              <Card style={{ textAlign: "center", marginBottom: 24, padding: 40 }}>
                <div style={{ width: 110, height: 110, borderRadius: "50%", background: gradeColor, margin: "0 auto 20px", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: `0 0 40px ${gradeColor}44` }}>
                  <span style={{ color: "#fff", fontSize: 34, fontWeight: 900 }}>{grade}</span>
                </div>
                <h2 style={{ margin: "0 0 6px", fontSize: 28, fontWeight: 800, color: gradeColor }}>{pct}%</h2>
                <p style={{ margin: "0 0 6px", fontSize:  16, color: "#374151" }}>
                  You scored <strong>{result.score}</strong> out of <strong>{result.total}</strong>
                </p>
                <p style={{ margin: "0 0 6px", fontSize: 14, color: "#475569" }}>
                  <strong>{studentName}</strong> | USN: <strong>{studentUSN}</strong>
                </p>
                <p style={{ margin: "0 0 24px", fontSize: 14, color: "#64748b" }}>
                 {pct === 100 ? " Perfect!" : pct >= 75 ? "Great job!" : pct >= 50 ? "Keep practicing!" : "Better luck next time."}
                </p>
                <Btn onClick={() => { setActiveQuiz(null); setTab("myresults"); }} variant="outline">View My Results</Btn>
              </Card>

              <Card style={{ textAlign: "center", color: "#475569" }}>
                The answer key is hidden after submission. Your teacher can review and print the complete answer sheet.
              </Card>
            </>
          )}
        </div>
      </div>
    );
  }

  //  Main student dashboard 
  return (
    <div style={{ display: "flex" }}>
      <Sidebar user={user} activeTab={tab} setTab={t => { setTab(t); setSelectedCourse(null); }} tabs={tabs} onLogout={onLogout} />
      <main style={{ flex: 1, padding: 32, background: "#f8fafc", minHeight: "100vh" }}>

       {/*  JOIN TAB  */}
       {tab === "join" && (
          <div style={{ maxWidth: 520, margin: "0 auto" }}>
            <h2 style={{ margin: "0 0 6px", fontWeight: 800, fontSize: 26, color: "#0f172a" }}>Join via QR Code</h2>
            <p style={{ margin: "0 0 32px", color: "#64748b" }}>Scan the QR code shared by your teacher, or enter the code manually below.</p>

            <Card style={{ textAlign: "center", marginBottom: 28, padding: 36, background: "linear-gradient(135deg,#0f172a,#1e3a5f)", border: "none" }}>
              <div style={{ fontSize: 64, marginBottom: 12 }}></div>
              <div style={{ color: "#94a3b8", fontSize: 14, marginBottom: 6 }}>Point your camera at the QR code</div>
              <div style={{ color: "#64748b", fontSize: 12 }}>or enter the code below</div>
            </Card>

            <Card>
              <h3 style={{ margin: "0 0 16px", fontWeight: 700, fontSize: 16, color: "#1e293b" }}>Enter Code Manually</h3>
              <div style={{ display: "flex", gap: 10 }}>
                <input
                  value={codeInput}
                  onChange={e => { setCodeInput(e.target.value.toUpperCase()); setCodeError(""); }}
                  onKeyDown={e => e.key === "Enter" && handleJoin()}
                  placeholder="e.g. CRS-MATH1 or QZ-ALG01"
                  style={{ flex: 1, padding: "11px 14px", borderRadius: 8, border: codeError ? "2px solid #dc2626" : "1.5px solid #d1d5db", fontSize: 15, fontFamily: "monospace", fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", outline: "none" }}
                />
                <Btn size="md" onClick={handleJoin}>Join </Btn>
              </div>
             {codeError && <p style={{ color: "#dc2626", fontSize: 13, margin: "10px 0 0" }}> {codeError}</p>}
              <p style={{ fontSize: 12, color: "#94a3b8", margin: "14px 0 0" }}>
                Use a <strong>CRS-XXXXX</strong> code to join a course, or scan the teacher's current temporary <strong>QZ-...</strong> QR code to enter a quiz.
              </p>

              <div style={{ marginTop: 20, padding: 14, background: "#f1f5f9", borderRadius: 10, border: "1px solid #e2e8f0" }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: "#475569", marginBottom: 10, textTransform: "uppercase", letterSpacing: 0.5 }}>Demo Codes to Try</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                 {[
                   { code: "CRS-MATH1", label: "Mathematics 101" },
                   { code: "CRS-PHYS2", label: "Physics" },
                   { code: "CRS-DATA3", label: "Data Structures" },
                   { code: "QZ-ALG01",  label: "Algebra Quiz" },
                   { code: "QZ-NEW02",  label: "Newton's Quiz" },
                  ].map(d => (
                    <button key={d.code} onClick={() => { setCodeInput(d.code); setCodeError(""); }}
                      style={{ background: "#fff", border: "1.5px solid #e2e8f0", borderRadius: 8, padding: "5px 10px", cursor: "pointer", fontFamily: "monospace", fontWeight: 700, fontSize: 12, color: "#1e293b" }}>
                     {d.code}
                    </button>
                  ))}
                </div>
              </div>
            </Card>
          </div>
        )}

       {/*  MY COURSES TAB  course list  */}
       {tab === "mycourses" && !selectedCourse && (
          <>
            <h2 style={{ margin: "0 0 6px", fontWeight: 800, fontSize: 26, color: "#0f172a" }}>My Courses</h2>
            <p style={{ margin: "0 0 24px", color: "#64748b" }}>Courses you have joined. Click a course to take its quizzes.</p>
           {myCourseIds.length === 0 ? (
              <Card style={{ textAlign: "center", padding: 48 }}>
                <div style={{ fontSize: 48, marginBottom: 16 }}></div>
                <div style={{ fontWeight: 700, fontSize: 16, color: "#1e293b", marginBottom: 8 }}>No courses joined yet</div>
                <div style={{ color: "#64748b", marginBottom: 20 }}>Scan a QR code or enter a course code from your teacher.</div>
                <Btn onClick={() => setTab("join")}>Join a Course </Btn>
              </Card>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(280px,1fr))", gap: 16 }}>
               {db.courses.filter(c => myCourseIds.includes(c.id)).map(c => {
                  const teacher = db.users.find(u => u.id === c.teacherId);
                  const qCount  = db.quizzes.filter(q => q.courseId === c.id).length;
                  const enrolled = db.enrollments.filter(e => e.courseId === c.id).length;
                  return (
                    <Card key={c.id} style={{ cursor: "pointer" }} onClick={() => setSelectedCourse(c)}>
                      <div style={{ width: 44, height: 44, borderRadius: 10, background: "#eff6ff", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 24, marginBottom: 12 }}>
                        {/* <IconBookOpen /> */}
                      </div>
                      <div style={{ fontWeight: 700, fontSize: 16, color: "#1e293b", marginBottom: 4 }}>{c.name}</div>
                      <div style={{ fontSize: 13, color: "#64748b", marginBottom: 12 }}>{c.description}</div>
                      <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 6 }}> {teacher?.name || ""}  {qCount} quiz{qCount !== 1 ? "zes" : ""}  {enrolled} enrolled</div>
                    </Card>
                  );
                })}
              </div>
            )}
          </>
        )}
       {/*  MY COURSES TAB  quiz list inside a course  */}
       {tab === "mycourses" && selectedCourse && (
          <>
            <button onClick={() => setSelectedCourse(null)} style={{ background: "none", border: "none", color: "#2563eb", cursor: "pointer", fontWeight: 600, padding: 0, fontSize: 14, marginBottom: 12 }}> Back to My Courses</button>
            <h2 style={{ margin: "0 0 4px", fontWeight: 800, fontSize: 24, color: "#0f172a" }}>{selectedCourse.name}</h2>
            <p style={{ margin: "0 0 24px", color: "#64748b" }}>{selectedCourse.description}</p>
           {db.quizzes.filter(q => q.courseId === selectedCourse.id).length === 0
              ? <Card><p style={{ color: "#94a3b8", textAlign: "center" }}>No quizzes available yet.</p></Card>
              : (
                <div style={{ display: "grid", gap: 12 }}>
                 {db.quizzes.filter(q => q.courseId === selectedCourse.id).map(q => {
                    const attempt = [...myAttempts].reverse().find(a => a.quizId === q.id);
                    const score   = attempt ? (typeof attempt.score === "number" ? attempt.score : parseInt(attempt.score, 10)) : null;
                    const maximum = Number(attempt?.maximumScore) || getQuizMaximumScore(q);
                    const pct     = (attempt && score !== null && maximum > 0) ? Math.round((score / maximum) * 100) : null;
                    return (
                      <Card key={q.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <div>
                          <div style={{ fontWeight: 700, fontSize: 16, color: "#1e293b" }}>{q.title}</div>
                          <div style={{ fontSize: 13, color: "#64748b", marginTop: 2 }}>{q.description}</div>
                          <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 6 }}>
                            {q.questions.length} questions
                           {pct !== null && (
                              <span style={{ color: pct >= 75 ? "#059669" : "#d97706", fontWeight: 700, marginLeft: 8 }}>
                                 Last: {pct}%
                              </span>
                            )}
                          </div>
                        </div>
                       {attempt ? (
                          <Btn size="sm" disabled variant="outline">Completed </Btn>
                        ) : (
                          //  goes through registration so name/USN are always captured
                          <Btn size="sm" onClick={() => openRegistrationFor(q)}>Start Quiz </Btn>
                        )}
                      </Card>
                    );
                  })}
                </div>
              )
            }
          </>
        )}

       {/*  MY RESULTS TAB  */}
       {tab === "myresults" && (
          <>
            <h2 style={{ margin: "0 0 6px", fontWeight: 800, fontSize: 26, color: "#0f172a" }}>My Results</h2>
            <p style={{ margin: "0 0 24px", color: "#64748b" }}>All your quiz attempts.</p>
           {myAttempts.length === 0
              ? <Card><p style={{ color: "#94a3b8", textAlign: "center" }}>No attempts yet.</p></Card>
              : (
                <div style={{ display: "grid", gap: 14 }}>
                 {[...myAttempts].reverse().map(a => {
                    const quiz   = db.quizzes.find(q => q.id === a.quizId);
                    const course = quiz ? db.courses.find(c => c.id === quiz.courseId) : null;
                    const num    = typeof a.score === "number" ? a.score : parseInt(a.score, 10);
                    const total  = Number(a.maximumScore) || (quiz ? getQuizMaximumScore(quiz) : 0);
                    const pct    = total > 0 ? Math.round((num / total) * 100) : 0;
                    const color  = pct >= 75 ? "#059669" : pct >= 50 ? "#d97706" : "#dc2626";
                    return (
                      <Card key={a.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <div>
                          <div style={{ fontWeight: 700, fontSize: 15, color: "#1e293b" }}>{quiz?.title || "Deleted Quiz"}</div>
                          <div style={{ fontSize: 13, color: "#64748b" }}> {course?.name || ""}</div>
                          <div style={{ fontSize: 12, color: "#94a3b8", marginTop: 4 }}>
                           {a.completedAt ? new Date(a.completedAt).toLocaleString() : ""}
                          </div>
                        </div>
                        <div style={{ textAlign: "right" }}>
                          <div style={{ fontWeight: 900, fontSize: 28, color }}>{pct}%</div>
                          <div style={{ fontSize: 13, color: "#94a3b8" }}>
                           {isNaN(num) ? "?" : num} / {total || "?"} correct
                          </div>
                        </div>
                      </Card>
                    );
                  })}
                </div>
              )
            }
          </>
        )}

      </main>
    </div>
  );
};

const AccountSetupPage = ({ user, db, onComplete }) => {
  const [form, setForm] = useState({
    name: user.name || "",
    usn: user.usn || "",
    department: user.department || "",
    departmentId: user.departmentId || "",
    designation: user.designation || "",
    employeeId: user.employeeId || "",
    program: user.program || "",
    programId: user.programId || "",
    batch: user.batch || "",
    batchId: user.batchId || "",
    currentPassword: "",
    newPassword: ""
  });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const complete = async () => {
    if (!form.name.trim()) return setError("Your name is required.");
    if (user.role === "student" && !form.usn.trim()) return setError("Your USN or student ID is required.");
    if (user.mustChangePassword && form.newPassword.length < 8) return setError("Choose a new password with at least 8 characters.");
    if (user.mustChangePassword && !form.currentPassword) return setError("Enter your temporary password before choosing a new password.");
    setSaving(true);
    setError("");
    try {
      if (user.mustChangePassword) {
        const credential = EmailAuthProvider.credential(auth.currentUser.email, form.currentPassword);
        await reauthenticateWithCredential(auth.currentUser, credential);
        await updatePassword(auth.currentUser, form.newPassword);
      }
      if (auth.currentUser && !auth.currentUser.emailVerified) {
        await sendEmailVerification(auth.currentUser).catch(() => {});
      }
      const profile = {
        name: form.name.trim(),
        usn: form.usn.trim(),
        departmentId: form.departmentId,
        department: db.departments.find(item => item.id === form.departmentId)?.name || form.department.trim(),
        designation: form.designation.trim(),
        employeeId: form.employeeId.trim(),
        programId: form.programId,
        program: db.programs.find(item => item.id === form.programId)?.name || form.program.trim(),
        batchId: form.batchId,
        batch: db.batches.find(item => item.id === form.batchId)?.name || form.batch.trim(),
        onboardingCompleted: true,
        mustChangePassword: false,
        verificationEmailSentAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      await setDoc(doc(firestore, "users", user.id), profile, { merge: true });
      onComplete({ ...user, ...profile });
    } catch (setupError) {
      if (setupError.code === "auth/requires-recent-login") {
        setError("For security, enter your temporary password below and try again.");
      } else if (setupError.code === "auth/wrong-password" || setupError.code === "auth/invalid-credential") {
        setError("The temporary password is incorrect. Check the password sent by the administrator.");
      } else {
        setError(setupError.message || "Unable to complete account setup.");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ minHeight: "100vh", display: "flex", justifyContent: "center", alignItems: "center", background: "#f8fafc", padding: 24 }}>
      <Card style={{ width: 520 }}>
        <h2 style={{ marginTop: 0 }}>Complete your profile</h2>
        <p style={{ color: "#64748b" }}>Confirm your institutional details before entering your workspace. We will also send an email-verification link.</p>
        <Input label="Full name" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} />
        <Input label={user.role === "student" ? "USN / Student ID" : "Faculty ID"} value={form.usn} onChange={event => setForm({ ...form, usn: event.target.value })} />
        {db.departments.length ? <Select label="Department" value={form.departmentId} onChange={event => setForm({ ...form, departmentId: event.target.value })} options={[{ value: "", label: "Select department" }, ...db.departments.map(item => ({ value: item.id, label: item.name }))]} /> : <Input label="Department" value={form.department} onChange={event => setForm({ ...form, department: event.target.value })} />}
        {user.role === "teacher" ? <>
          <Input label="Designation" value={form.designation} onChange={event => setForm({ ...form, designation: event.target.value })} />
          <Input label="Employee ID" value={form.employeeId} onChange={event => setForm({ ...form, employeeId: event.target.value })} />
        </> : <>
          {db.programs.length ? <Select label="Program" value={form.programId} onChange={event => setForm({ ...form, programId: event.target.value })} options={[{ value: "", label: "Select program" }, ...db.programs.map(item => ({ value: item.id, label: item.name }))]} /> : <Input label="Program" value={form.program} onChange={event => setForm({ ...form, program: event.target.value })} />}
          {db.batches.length ? <Select label="Batch / graduating year" value={form.batchId} onChange={event => setForm({ ...form, batchId: event.target.value })} options={[{ value: "", label: "Select batch" }, ...db.batches.map(item => ({ value: item.id, label: item.name }))]} /> : <Input label="Batch / graduating year" value={form.batch} onChange={event => setForm({ ...form, batch: event.target.value })} />}
        </>}
        {user.mustChangePassword && <>
          <Input label="Temporary password" type="password" value={form.currentPassword} onChange={event => setForm({ ...form, currentPassword: event.target.value })} />
          <Input label="Choose a new password" type="password" value={form.newPassword} onChange={event => setForm({ ...form, newPassword: event.target.value })} />
        </>}
        {error && <p style={{ color: "#dc2626" }}>{error}</p>}
        <Btn disabled={saving} onClick={complete}>{saving ? "Saving..." : "Complete setup"}</Btn>
      </Card>
    </div>
  );
};

const VerifyEmailPage = ({ onVerified, onLogout }) => {
  const [message, setMessage] = useState("Open the verification link in the email we sent, then check again.");
  const [checking, setChecking] = useState(false);
  const [resending, setResending] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const params = new URLSearchParams(window.location.search);
    const mode = params.get("mode");
    const actionCode = params.get("oobCode");

    if (mode !== "verifyEmail" || !actionCode) return;

    const applyVerificationLink = async () => {
      setMessage("Verifying your email address...");
      try {
        await applyActionCode(auth, actionCode);
        await reload(auth.currentUser);
        if (!cancelled && auth.currentUser?.emailVerified) {
          await auth.currentUser.getIdToken(true);
          window.history.replaceState({}, "", window.location.pathname);
          onVerified();
          return;
        }
        if (!cancelled) setMessage("The link was accepted, but verification is still syncing. Wait a moment, then check again.");
      } catch (error) {
        if (!cancelled) setMessage(error.code === "auth/too-many-requests"
          ? "Firebase is temporarily limiting verification checks. Wait a few minutes, then try again."
          : "This verification link is invalid or has already been used. Resend a new link or check again.");
      }
    };

    applyVerificationLink();
    return () => { cancelled = true; };
  }, [onVerified]);

  const check = async () => {
    if (checking) return;
    setChecking(true);
    try {
      await reload(auth.currentUser);
      if (!auth.currentUser.emailVerified) {
        setMessage("The address is not verified yet. Open the email link, then check again.");
      } else {
        await auth.currentUser.getIdToken(true);
        onVerified();
      }
    } catch (error) {
      setMessage(error.code === "auth/too-many-requests"
        ? "Firebase is temporarily limiting verification checks. Wait a few minutes, then try again."
        : (error.message || "Unable to refresh verification status."));
    } finally {
      setChecking(false);
    }
  };

  const resend = async () => {
    if (resending) return;
    setResending(true);
    try {
      await sendEmailVerification(auth.currentUser, {
        url: window.location.origin,
        handleCodeInApp: true
      });
      setMessage("A new verification message was sent. Open the link and wait a few seconds before checking.");
    } catch (error) {
      setMessage(error.code === "auth/too-many-requests"
        ? "Too many email requests. Wait several minutes before requesting another link."
        : (error.message || "Unable to resend verification."));
    } finally {
      window.setTimeout(() => setResending(false), 60000);
    }
  };

  return <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fafc" }}><Card style={{ width: 480, textAlign: "center" }}>
    <h2>Verify your email</h2><p style={{ color: "#64748b" }}>{message}</p>
    <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
      <Btn disabled={checking} onClick={check}>{checking ? "Checking..." : "I verified — check again"}</Btn>
      <Btn disabled={resending} variant="ghost" onClick={resend}>{resending ? "Wait 60s" : "Resend"}</Btn>
      <Btn variant="ghost" onClick={onLogout}>Logout</Btn>
    </div>
  </Card></div>;
};

const SubscriptionPendingPage = ({ organization, onLogout }) => {
  const subscription = organization?.subscription || {};
  const institutionAccount = organization?.type === "institution";
  return <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fafc", padding: 24 }}>
    <Card style={{ width: 520, textAlign: "center" }}>
      <h2 style={{ marginTop: 0 }}>Activate your Quizly subscription</h2>
      <p style={{ color: "#475569" }}>Your {institutionAccount ? "institution" : "individual faculty"} workspace is ready. The selected <strong>{subscription.billingCycle || "monthly"}</strong> plan must be paid through UPI and activated before the workspace can be used.</p>
      <p style={{ color: "#64748b", fontSize: 13 }}>Online checkout will appear here after the payment gateway is connected. Until then, contact the Quizly administrator for payment and manual activation.</p>
      <Btn variant="ghost" onClick={onLogout}>Logout</Btn>
    </Card>
  </div>;
};

const IndividualFacultySignupPage = ({ onCancel, onComplete }) => {
  const [form, setForm] = useState({ name: "", email: "", password: "", plan: "monthly" });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const submit = async () => {
    if (!form.name.trim() || !form.email.trim() || form.password.length < 8) return setError("Enter your name, email, and a password of at least 8 characters.");
    setSaving(true);
    setError("");
    let credential;
    try {
      credential = await createUserWithEmailAndPassword(auth, form.email.trim(), form.password.trim());
      await sendEmailVerification(credential.user);
      const bootstrap = httpsCallable(functions, "bootstrapIndividualFaculty");
      const result = await bootstrap({ name: form.name.trim(), plan: form.plan });
      onComplete({
        id: credential.user.uid,
        uid: credential.user.uid,
        email: credential.user.email,
        name: form.name.trim(),
        role: "teacher",
        accountType: "individual_faculty",
        organizationId: result.data.organizationId,
        onboardingCompleted: false
      });
    } catch (signupError) {
      if (credential?.user) await deleteAuthUser(credential.user).catch(() => {});
      setError(signupError.message || "Unable to create the individual faculty account.");
    } finally {
      setSaving(false);
    }
  };
  return <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fafc", padding: 24 }}>
    <Card style={{ width: 520 }}>
      <h2 style={{ marginTop: 0 }}>Individual faculty signup</h2>
      <p style={{ color: "#64748b" }}>Create a private teaching workspace. Access begins after email verification and subscription activation.</p>
      <Input label="Full name" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} />
      <Input label="Email" type="email" value={form.email} onChange={event => setForm({ ...form, email: event.target.value })} />
      <Input label="Password" type="password" value={form.password} onChange={event => setForm({ ...form, password: event.target.value })} />
      <Select label="Subscription" value={form.plan} onChange={event => setForm({ ...form, plan: event.target.value })} options={[{ value: "monthly", label: "Monthly" }, { value: "annual", label: "Annual" }]} />
      {error && <p style={{ color: "#dc2626" }}>{error}</p>}
      <div style={{ display: "flex", gap: 10 }}><Btn variant="ghost" onClick={onCancel}>Back</Btn><Btn disabled={saving} onClick={submit}>{saving ? "Creating..." : "Continue to subscription"}</Btn></div>
    </Card>
  </div>;
};

const InvitationSignupPage = ({ token, onCancel, onComplete }) => {
  const [preview, setPreview] = useState(null);
  const [form, setForm] = useState({ name: "", password: "" });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const previewInvitation = httpsCallable(functions, "previewInvitation");
    previewInvitation({ token }).then(result => {
      setPreview(result.data);
      setForm(value => ({ ...value, name: result.data.name || "" }));
    }).catch(invitationError => setError(invitationError.message || "This invitation is invalid."));
  }, [token]);
  const accept = async () => {
    if (!preview || !form.name.trim() || form.password.length < 8) return setError("Enter your name and a password of at least 8 characters.");
    setSaving(true);
    let credential;
    try {
      credential = await createUserWithEmailAndPassword(auth, preview.email, form.password);
      await sendEmailVerification(credential.user).catch(() => {});
      const claimInvitation = httpsCallable(functions, "claimInvitation");
      const result = await claimInvitation({ token, name: form.name.trim() });
      onComplete({ id: credential.user.uid, ...result.data.profile });
    } catch (acceptError) {
      if (credential?.user) await deleteAuthUser(credential.user).catch(() => {});
      setError(acceptError.message || "Unable to accept the invitation.");
    } finally {
      setSaving(false);
    }
  };
  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fafc", padding: 24 }}>
      <Card style={{ width: 500 }}>
        <h2 style={{ marginTop: 0 }}>Accept your Quizly invitation</h2>
        {preview && <p style={{ color: "#475569" }}>Join <strong>{preview.organizationName}</strong> as a <strong>{preview.role}</strong> using {preview.email}.</p>}
        <Input label="Full name" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} />
        <Input label="Create password" type="password" value={form.password} onChange={event => setForm({ ...form, password: event.target.value })} />
        {error && <p style={{ color: "#dc2626" }}>{error}</p>}
        <div style={{ display: "flex", gap: 10 }}><Btn variant="ghost" onClick={onCancel}>Back</Btn><Btn disabled={saving} onClick={accept}>{saving ? "Joining..." : "Accept invitation"}</Btn></div>
      </Card>
    </div>
  );
};

const LegacyOrganizationSetup = ({ user, onComplete }) => {
  const [name, setName] = useState(user.college || "");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const adopt = async () => {
    if (!name.trim()) return setError("Enter the institution name.");
    setWorking(true);
    try {
      const migrate = httpsCallable(functions, "adoptLegacyOrganization");
      const result = await migrate({ name: name.trim() });
      onComplete({ ...user, organizationId: result.data.organizationId, onboardingCompleted: true, legacyVerificationExempt: Boolean(result.data.legacyVerificationExempt) });
    } catch (migrationError) {
      const message = migrationError.message || "";
      setError(message.toLowerCase().includes("internal") || message.toLowerCase().includes("not found")
        ? "The organization-migration backend is not deployed. Upgrade the Firebase project to Blaze, deploy Cloud Functions, and try again."
        : message || "Migration failed.");
    } finally {
      setWorking(false);
    }
  };
  return <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fafc" }}><Card style={{ width: 520 }}>
    <h2 style={{ marginTop: 0 }}>Upgrade your existing workspace</h2>
    <p style={{ color: "#64748b" }}>Assigns all existing Quizly records to your first isolated organization. This one-time step is required before continuing.</p>
    <Input label="Institution name" value={name} onChange={event => setName(event.target.value)} />
    {error && <p style={{ color: "#dc2626" }}>{error}</p>}
    <Btn disabled={working} onClick={adopt}>{working ? "Migrating..." : "Create organization and migrate data"}</Btn>
  </Card></div>;
};

//  LOGIN PAGE 
const LoginPage = ({ onLogin, onCreateIndividual }) => {
  const [email, setEmail]       = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr]           = useState("");


  //  Fix 1: handleLogin defined inside the component 
 

const handleLogin = async () => {

  try {

const cred = await signInWithEmailAndPassword(
  auth,
  email.trim(),
  password.trim()
);

    const userRef =
      doc(
        firestore,
        "users",
        cred.user.uid
      );

    const snap =
      await getDoc(userRef);

    if (!snap.exists()) {
      setErr("User profile not found");
      return;
    }

    onLogin({
      id: cred.user.uid,
      ...snap.data()
    });

  } catch (err) {

  alert(
    "ERROR CODE: " +
    err.code +
    "\n\nMESSAGE: " +
    err.message
  );

  setErr(err.code);

}
};

const handleResetPassword = async () => {
  if (!email.trim()) {
    alert("Enter your email address first.");
    return;
  }

  try {
    await sendPasswordResetEmail(auth, email.trim());
    alert("Password reset email sent. Check your inbox.");
  } catch (err) {
    alert(err.message);
  }
};
  return (
    <div style={{ minHeight: "100vh", display: "flex", background: "#f1f5f9" }}>

     {/*  Left panel  */}
      <div style={{ flex: 1, background: "#0f172a", display: "flex", flexDirection: "column", justifyContent: "center", padding: "60px", position: "relative", overflow: "hidden" }}>
        <div style={{ position: "absolute", inset: 0, backgroundImage: "radial-gradient(circle at 30% 50%, #1e40af22 0%, transparent 60%), radial-gradient(circle at 80% 20%, #7c3aed22 0%, transparent 50%)" }} />
        <div style={{ position: "relative", zIndex: 1 }}>
          <div style={{ fontSize: 40, marginBottom: 16 }}></div>
          <h1 style={{ color: "#fff", fontWeight: 900, fontSize: 40, margin: "0 0 16px", letterSpacing: -1 }}>Quizly</h1>
          <p style={{ color: "#94a3b8", fontSize: 16, lineHeight: 1.6, maxWidth: 380, marginBottom: 48 }}>
            QR-powered quiz platform. Teachers share QR codes  students scan to access only their assigned courses.
          </p>
        </div>
      </div>

     {/*  Right panel  */}
      <div style={{ width: 440, display: "flex", alignItems: "center", justifyContent: "center", padding: 40 }}>
        <div style={{ width: "100%" }}>
          <h2 style={{ fontWeight: 800, fontSize: 26, color: "#0f172a", margin: "0 0 6px" }}>Welcome back</h2>
          <p style={{ color: "#64748b", margin: "0 0 32px" }}>Sign in to your account</p>

          <Input
            label="Email Address"
            type="email"
            value={email}
            onChange={e => { setEmail(e.target.value); setErr(""); }}
            placeholder="Enter your email"
          />
          <Input
            label="Password"
            type="password"
            value={password}
            onChange={e => { setPassword(e.target.value); setErr(""); }}
            placeholder="Enter your password"
            onKeyDown={e => e.key === "Enter" && handleLogin()}
          />

         {err && (
            <p style={{ color: "#dc2626", fontSize: 13, margin: "-8px 0 12px" }}> {err}</p>
          )}

          <Btn size="lg" onClick={handleLogin} style={{ width: "100%", justifyContent: "center" }}>
            Sign In
          </Btn>
          <button onClick={handleResetPassword} style={{ marginTop: 12, width: "100%", background: "transparent", border: "none", color: "#2563eb", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>
            Reset Password
          </button>
          <button onClick={onCreateIndividual} style={{ marginTop: 10, width: "100%", background: "transparent", border: "none", color: "#059669", cursor: "pointer", fontFamily: "inherit", fontWeight: 700 }}>
            Sign up as individual faculty
          </button>
        </div>
      </div>
    </div>
  );
};

//  ROOT 
export default function App() {

  const [db, setDb] = useState({
  users: [],
  courses: [],
  quizzes: [],
  attempts: [],
  enrollments: [],
  quizSessions: [],
  integrityLogs: [],
  settings: [],
  organizations: [],
  departments: [],
  programs: [],
  batches: [],
  academicTerms: []
});
const [dataLoading, setDataLoading] = useState(true);
const [currentUser, setCurrentUser] = useState(null);
const [authLoading, setAuthLoading] = useState(true);
const [authMode, setAuthMode] = useState("login");
const invitationToken = new URLSearchParams(window.location.search).get("invite");

  useEffect(() => {
  if (!currentUser) {
    setDataLoading(false);
    return;
  }

  const loadData = async () => {
    setDataLoading(true);
    const organizationId = currentUser.organizationId;
    if (!organizationId) {
      setDataLoading(false);
      return;
    }
    const privileged = ["admin", "teacher"].includes(currentUser.role);
    const tenant = name => query(collection(firestore, name), where("organizationId", "==", organizationId));
    const owned = (name, field = "studentId") => privileged
      ? tenant(name)
      : query(collection(firestore, name), where("organizationId", "==", organizationId), where(field, "==", currentUser.id));
    const [usersSnap, coursesSnap, quizzesSnap, attemptsSnap, enrollmentsSnap, sessionsSnap, integritySnap, settingsSnap, organizationSnap, departmentsSnap, programsSnap, batchesSnap, termsSnap] = await Promise.all([
      privileged ? getDocs(tenant("users")) : getDocs(query(collection(firestore, "users"), where("organizationId", "==", organizationId), where("uid", "==", currentUser.id))),
      getDocs(tenant("courses")),
      getDocs(tenant("quizzes")),
      getDocs(owned("attempts")),
      getDocs(owned("enrollments")),
      getDocs(owned("quizSessions")),
      getDocs(owned("integrityLogs")),
      getDocs(tenant("settings")),
      getDoc(doc(firestore, "organizations", organizationId)),
      getDocs(tenant("departments")),
      getDocs(tenant("programs")),
      getDocs(tenant("batches")),
      getDocs(tenant("academicTerms"))
    ]);

    setDb({
      users: usersSnap.docs.map(d => ({
        id: d.id,
        ...d.data()
      })),

      courses: coursesSnap.docs.map(d => ({
        id: d.id,
        ...d.data()
      })),

      quizzes: quizzesSnap.docs.map(d => ({
        id: d.id,
        ...d.data()
      })),

      attempts: attemptsSnap.docs.map(d => ({
        id: d.id,
        ...d.data()
      })),

      enrollments: enrollmentsSnap.docs.map(d => ({
        id: d.id,
        ...d.data()
      })),
      quizSessions: sessionsSnap.docs.map(d => ({ id: d.id, ...d.data() })),
      integrityLogs: integritySnap.docs.map(d => ({ id: d.id, ...d.data() })),
      settings: settingsSnap.docs.map(d => ({ id: d.id, ...d.data() })),
      organizations: organizationSnap.exists() ? [{ id: organizationSnap.id, ...organizationSnap.data() }] : [],
      departments: departmentsSnap.docs.map(d => ({ id: d.id, ...d.data() })),
      programs: programsSnap.docs.map(d => ({ id: d.id, ...d.data() })),
      batches: batchesSnap.docs.map(d => ({ id: d.id, ...d.data() })),
      academicTerms: termsSnap.docs.map(d => ({ id: d.id, ...d.data() }))
    });
    setDataLoading(false);
  };

  loadData().catch(error => {
    console.error("Unable to load application data:", error);
    setDataLoading(false);
  });

}, [currentUser]);

  useEffect(() => {
    if (!currentUser) return undefined;
    const organizationId = currentUser.organizationId;
    if (!organizationId) return undefined;
    const privileged = ["admin", "teacher"].includes(currentUser.role);
    const tenant = name => query(collection(firestore, name), where("organizationId", "==", organizationId));
    const owned = (name, field = "studentId") => privileged
      ? tenant(name)
      : query(collection(firestore, name), where("organizationId", "==", organizationId), where(field, "==", currentUser.id));
    const usersSource = privileged
      ? tenant("users")
      : query(collection(firestore, "users"), where("organizationId", "==", organizationId), where("uid", "==", currentUser.id));
    const onError = error => console.error("Realtime data subscription failed:", error);
    const unsubUsers = onSnapshot(usersSource, snap => {
      setDb(prev => ({ ...prev, users: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubCourses = onSnapshot(tenant("courses"), snap => {
      setDb(prev => ({ ...prev, courses: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubQuizzes = onSnapshot(tenant("quizzes"), snap => {
      setDb(prev => ({ ...prev, quizzes: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubAttempts = onSnapshot(owned("attempts"), snap => {
      setDb(prev => ({ ...prev, attempts: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubEnrollments = onSnapshot(owned("enrollments"), snap => {
      setDb(prev => ({ ...prev, enrollments: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubSessions = onSnapshot(owned("quizSessions"), snap => {
      setDb(prev => ({ ...prev, quizSessions: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubIntegrity = onSnapshot(owned("integrityLogs"), snap => {
      setDb(prev => ({ ...prev, integrityLogs: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubSettings = onSnapshot(tenant("settings"), snap => {
      setDb(prev => ({ ...prev, settings: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubOrganization = onSnapshot(doc(firestore, "organizations", organizationId), snap => {
      setDb(prev => ({ ...prev, organizations: snap.exists() ? [{ id: snap.id, ...snap.data() }] : [] }));
    }, onError);
    const unsubDepartments = onSnapshot(tenant("departments"), snap => {
      setDb(prev => ({ ...prev, departments: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubPrograms = onSnapshot(tenant("programs"), snap => {
      setDb(prev => ({ ...prev, programs: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubBatches = onSnapshot(tenant("batches"), snap => {
      setDb(prev => ({ ...prev, batches: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);
    const unsubTerms = onSnapshot(tenant("academicTerms"), snap => {
      setDb(prev => ({ ...prev, academicTerms: snap.docs.map(d => ({ id: d.id, ...d.data() })) }));
    }, onError);

    return () => {
      unsubUsers();
      unsubCourses();
      unsubQuizzes();
      unsubAttempts();
      unsubEnrollments();
      unsubSessions();
      unsubIntegrity();
      unsubSettings();
      unsubOrganization();
      unsubDepartments();
      unsubPrograms();
      unsubBatches();
      unsubTerms();
    };
  }, [currentUser]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      if (!firebaseUser) {
        setCurrentUser(null);
        setAuthLoading(false);
        return;
      }

      try {
        const snap = await getDoc(doc(firestore, "users", firebaseUser.uid));
        if (snap.exists()) {
          setCurrentUser({ id: firebaseUser.uid, ...snap.data() });
        } else {
          setCurrentUser(null);
        }
      } catch (error) {
        console.error("Unable to restore user session:", error);
        setCurrentUser(null);
      } finally {
        setAuthLoading(false);
      }
    });

    return () => unsub();
  }, []);

  const logout = async () => {
    await signOut(auth);
    setCurrentUser(null);
  };

  if (authLoading) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fafc", color: "#475569", fontFamily: "Arial, sans-serif" }}>
        Restoring your session...
      </div>
    );
  }

  if (!currentUser) {
    if (invitationToken) return <InvitationSignupPage token={invitationToken} onCancel={() => window.location.assign(window.location.pathname)} onComplete={setCurrentUser} />;
    if (authMode === "individual") return <IndividualFacultySignupPage onCancel={() => setAuthMode("login")} onComplete={setCurrentUser} />;
    return <LoginPage onLogin={setCurrentUser} onCreateIndividual={() => setAuthMode("individual")} />;
  }

  const legacyAdministratorExempt = currentUser.role === "admin" && (!currentUser.organizationId || currentUser.legacyVerificationExempt);
  if (auth.currentUser && !auth.currentUser.emailVerified && !legacyAdministratorExempt) {
    return <VerifyEmailPage onVerified={() => setCurrentUser({ ...currentUser })} onLogout={logout} />;
  }

  if (!currentUser.organizationId) {
    return currentUser.role === "admin"
      ? <LegacyOrganizationSetup user={currentUser} onComplete={setCurrentUser} />
      : <div style={{ padding: 40 }}>Your account is not assigned to an institution. Contact your administrator.</div>;
  }

  if (dataLoading) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f8fafc", color: "#475569", fontFamily: "Arial, sans-serif" }}>
        Loading your workspace...
      </div>
    );
  }

  const activeOrganization = db.organizations[0];
  if (["individual_faculty", "institution_coordinator"].includes(currentUser.accountType) && activeOrganization?.subscription?.status !== "active") {
    return <SubscriptionPendingPage organization={activeOrganization} onLogout={logout} />;
  }

  if (!currentUser.onboardingCompleted && currentUser.role !== "admin") {
    return <AccountSetupPage user={currentUser} db={db} onComplete={setCurrentUser} />;
  }

  //  Route by role 
  if (currentUser.role === "admin") {
    return <AdminApp   db={db} setDb={setDb} user={currentUser} onLogout={logout} />;
  }
  if (currentUser.role === "teacher") {
    return <TeacherApp db={db} setDb={setDb} user={currentUser} onLogout={logout} />;
  }
  return   <StudentApp db={db} setDb={setDb} user={currentUser} onLogout={logout} />;
}

//  Friendly Firebase Callable error handling
const getCallableErrorMessage = (error, fallback) => {
  const code = String(error?.code || "").toLowerCase();
  const message = String(error?.message || "").trim();
  if (code.includes("internal") || message.toLowerCase() === "internal") {
    return "Platform backend is unavailable or misconfigured. Deploy the latest Firebase Cloud Functions and try again.";
  }
  if (code.includes("not-found") || message.toLowerCase().includes("not found") || message.toLowerCase().includes("not deployed")) {
    return "The platform backend is not deployed. Deploy the Firebase Cloud Functions and try again.";
  }
  return message || fallback;
};
