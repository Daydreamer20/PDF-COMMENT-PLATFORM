"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  BookOpenCheck,
  CheckCircle2,
  Eye,
  EyeOff,
  FileCheck2,
  FileText,
  KeyRound,
  Lock,
  LogOut,
  Mail,
  Plus,
  Shield,
  ShieldCheck,
  Upload,
  Users,
  X,
} from "lucide-react";
import { EVALUATOR_AREA_LIST, getEvaluatorAreaMeta, SYSTEM_ROLE_LABELS } from "@pdf-collab/shared-types";
import { apiClient, type DocumentListItem, type UserSummary } from "@/lib/api-client";
import { AccessControlModal } from "@/components/AccessControlModal";
import { AdminUsersPanel, getRoleBadgeClass } from "@/components/AdminUsersPanel";

export default function WorkspaceHomePage() {
  const router = useRouter();
  const [user, setUser] = useState<UserSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [docs, setDocs] = useState<DocumentListItem[]>([]);
  const [activeTab, setActiveTab] = useState<"RESOURCES" | "USERS">("RESOURCES");

  // Sign-In state (zero hardcoded credentials)
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Forced / voluntary password change state
  const [showChangePasswordModal, setShowChangePasswordModal] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwSuccess, setPwSuccess] = useState<string | null>(null);
  const [pwSubmitting, setPwSubmitting] = useState(false);

  // Upload state
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [accessModalDoc, setAccessModalDoc] = useState<DocumentListItem | null>(null);

  const loadWorkspace = useCallback(async () => {
    setLoading(true);
    try {
      const meRes = await apiClient.getMe().catch(() => null);
      if (meRes?.user) {
        setUser(meRes.user);
        const listRes = await apiClient.listDocuments();
        setDocs(listRes.documents);
      } else {
        setUser(null);
        setDocs([]);
      }
    } catch {
      setUser(null);
      setDocs([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setSigningIn(true);
    try {
      await apiClient.login(email.trim(), password);
      setPassword("");
      await loadWorkspace();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Unable to sign in. Check your credentials.");
    } finally {
      setSigningIn(false);
    }
  };

  const handlePasswordChangeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwError(null);
    setPwSuccess(null);

    if (newPassword.length < 12) {
      setPwError("New password must be at least 12 characters long.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwError("New password and confirmation do not match.");
      return;
    }
    if (newPassword === currentPassword) {
      setPwError("New password must be different from your current password.");
      return;
    }

    setPwSubmitting(true);
    try {
      await apiClient.changePassword(currentPassword, newPassword);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPwSuccess("Password updated successfully.");
      setShowChangePasswordModal(false);
      await loadWorkspace();
    } catch (err) {
      setPwError(err instanceof Error ? err.message : "Failed to update password.");
    } finally {
      setPwSubmitting(false);
    }
  };

  const handleUpload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setUploadError(null);
    try {
      const created = await apiClient.uploadDocument(file);
      router.push(`/documents/${created.id}`);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "PDF upload failed");
    } finally {
      setUploading(false);
    }
  };

  const handleLogout = async () => {
    await apiClient.logout();
    setActiveTab("RESOURCES");
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setPwError(null);
    setPwSuccess(null);
    await loadWorkspace();
  };

  if (loading) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-slate-100 px-6">
        <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-6 py-4 shadow-sm">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#0f294a] text-white">
            <BookOpenCheck className="h-5 w-5" />
          </div>
          <div>
            <div className="text-xs font-bold tracking-wide text-slate-900">LRQAS</div>
            <div className="text-[11px] text-slate-500">Verifying institutional session…</div>
          </div>
        </div>
      </div>
    );
  }

  // ==================== PROFESSIONAL INSTITUTIONAL LRQAS LOGIN ====================
  if (!user) {
    return (
      <div className="relative flex min-h-screen flex-col justify-between bg-[#f1f4f9] px-4 py-8 sm:px-6 lg:px-8">
        {/* Top subtle accent stripe */}
        <div className="pointer-events-none fixed inset-x-0 top-0 h-1 bg-gradient-to-r from-[#0b1f3a] via-[#1d4ed8] to-[#0d9488]" />

        <div className="my-auto flex w-full items-center justify-center">
          <div className="grid w-full max-w-5xl overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-[0_20px_50px_-15px_rgba(15,41,74,0.16)] lg:grid-cols-12">
            {/* Left Institutional Identity Panel */}
            <div className="relative flex flex-col justify-between bg-gradient-to-br from-[#0b1b33] via-[#0f294a] to-[#12345e] p-8 text-white sm:p-10 lg:col-span-6">
              <div>
                <div className="flex items-center gap-3.5">
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-white/10 ring-1 ring-white/20 backdrop-blur-xs">
                    <BookOpenCheck className="h-6 w-6 text-sky-300" />
                  </div>
                  <div>
                    <div className="text-[11px] font-semibold uppercase tracking-[0.18em] text-sky-300">
                      Institutional QA Portal
                    </div>
                    <div className="text-xl font-bold tracking-tight text-white">LRQAS</div>
                  </div>
                </div>

                <h1 className="mt-8 text-2xl font-bold leading-snug tracking-tight text-white sm:text-[26px]">
                  Learning Resource Quality Assurance System
                </h1>
                <p className="mt-3 text-sm leading-relaxed text-slate-300">
                  A centralized, controlled review environment for evaluating, annotating, and
                  approving instructional learning resources across editorial and academic teams.
                </p>

                <div className="mt-8 space-y-4 border-t border-white/10 pt-6">
                  <div className="flex items-start gap-3">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-sky-400/15 text-sky-300 ring-1 ring-sky-300/20">
                      <Users className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-white">
                        Role-Governed Review Workflow
                      </div>
                      <p className="mt-0.5 text-xs leading-relaxed text-slate-300">
                        Dedicated access permissions for Evaluators, Authors, Editors, and System
                        Administrators.
                      </p>
                    </div>
                  </div>

                  <div className="flex items-start gap-3">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-400/15 text-emerald-300 ring-1 ring-emerald-300/20">
                      <Shield className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-white">
                        Blind Evaluation &amp; Identity Privacy
                      </div>
                      <p className="mt-0.5 text-xs leading-relaxed text-slate-300">
                        Server-enforced Initials-Only mode ensures impartial quality evaluation
                        during live collaborative sessions.
                      </p>
                    </div>
                  </div>

                  <div className="flex items-start gap-3">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-400/15 text-amber-300 ring-1 ring-amber-300/20">
                      <FileCheck2 className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="text-xs font-semibold text-white">
                        Collaborative Markup &amp; Revision Auditability
                      </div>
                      <p className="mt-0.5 text-xs leading-relaxed text-slate-300">
                        Real-time inline annotations, conflict-safe revision approvals, and
                        exportable ISO-compliant review packages.
                      </p>
                    </div>
                  </div>
                </div>
              </div>

              <div className="mt-10 flex items-center justify-between border-t border-white/10 pt-5 text-[11px] text-slate-400">
                <span>Authorized Personnel Only</span>
                <span className="inline-flex items-center gap-1.5 text-emerald-300/90">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Encrypted Session
                </span>
              </div>
            </div>

            {/* Right Sign-In Form Panel */}
            <div className="flex flex-col justify-center p-8 sm:p-10 lg:col-span-6">
              <div className="mx-auto w-full max-w-sm">
                <div className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-[11px] font-semibold text-slate-600">
                  <Lock className="h-3 w-3 text-[#0f294a]" />
                  Managed Institutional Access
                </div>

                <h2 className="mt-4 text-2xl font-bold tracking-tight text-slate-900">
                  Sign in to your account
                </h2>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
                  Enter the email address and password assigned to you by the LRQAS System
                  Administrator.
                </p>

                <form onSubmit={handleLoginSubmit} className="mt-7 space-y-4">
                  <div>
                    <label
                      htmlFor="lrqas-email"
                      className="mb-1.5 block text-xs font-semibold text-slate-700"
                    >
                      Email Address
                    </label>
                    <div className="relative">
                      <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                      <input
                        id="lrqas-email"
                        name="email"
                        type="email"
                        autoComplete="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="Enter your institutional email"
                        className="w-full rounded-xl border border-slate-300 bg-white py-2.5 pl-10 pr-3.5 text-sm text-slate-900 placeholder:text-slate-400 outline-none transition focus:border-[#0f294a] focus:ring-4 focus:ring-[#0f294a]/10"
                      />
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="lrqas-password"
                      className="mb-1.5 block text-xs font-semibold text-slate-700"
                    >
                      Password
                    </label>
                    <div className="relative">
                      <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                      <input
                        id="lrqas-password"
                        name="password"
                        type={showPassword ? "text" : "password"}
                        autoComplete="current-password"
                        required
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Enter your password"
                        className="w-full rounded-xl border border-slate-300 bg-white py-2.5 pl-10 pr-10 text-sm text-slate-900 placeholder:text-slate-400 outline-none transition focus:border-[#0f294a] focus:ring-4 focus:ring-[#0f294a]/10"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        aria-label={showPassword ? "Hide password" : "Show password"}
                        className="absolute right-3 top-1/2 -translate-y-1/2 rounded-md p-1 text-slate-400 transition hover:text-slate-700"
                      >
                        {showPassword ? (
                          <EyeOff className="h-4 w-4" />
                        ) : (
                          <Eye className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  </div>

                  {authError && (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-700"
                    >
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                      <span>{authError}</span>
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={signingIn}
                    className="mt-1 flex w-full items-center justify-center rounded-xl bg-[#0f294a] py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-[#163a68] focus:outline-none focus:ring-4 focus:ring-[#0f294a]/20 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {signingIn ? "Signing in…" : "Sign In"}
                  </button>
                </form>

                <div className="mt-7 rounded-xl border border-slate-200/80 bg-slate-50 px-4 py-3.5">
                  <div className="flex items-start gap-2.5">
                    <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
                    <div className="text-[11px] leading-relaxed text-slate-600">
                      <span className="font-semibold text-slate-800">Account Access Policy:</span>{" "}
                      Self-registration is disabled. Accounts and role designations (Evaluator,
                      Author, Editor) are issued exclusively by the System Administrator.
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <footer className="mt-6 text-center text-[11px] text-slate-500">
          LRQAS — Learning Resource Quality Assurance System
        </footer>
      </div>
    );
  }

  // ==================== FORCED FIRST-SIGN-IN PASSWORD CHANGE GATE ====================
  if (user.mustChangePassword) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#f1f4f9] p-6">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-xl">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#0f294a] text-white">
                <KeyRound className="h-5 w-5" />
              </div>
              <div>
                <div className="text-xs font-bold uppercase tracking-wider text-slate-500">
                  LRQAS Security
                </div>
                <h1 className="text-base font-bold text-slate-900">Set Your Personal Password</h1>
              </div>
            </div>
            <button
              onClick={() => void handleLogout()}
              className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
            >
              Sign Out
            </button>
          </div>

          <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-900">{user.fullName}</span>
              <span
                className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${getRoleBadgeClass(user.systemRole)}`}
              >
                {SYSTEM_ROLE_LABELS[user.systemRole]}
              </span>
            </div>
            <div className="mt-0.5 text-[11px] text-slate-500">{user.email}</div>
          </div>

          <p className="mt-4 text-xs leading-relaxed text-slate-600">
            Your account is using a temporary password issued by the System Administrator. Choose a
            new personal password of at least <strong>12 characters</strong> before continuing.
          </p>

          <form onSubmit={handlePasswordChangeSubmit} className="mt-5 space-y-3.5">
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700">
                Current Temporary Password
              </label>
              <input
                required
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-[#0f294a] focus:ring-2 focus:ring-[#0f294a]/15"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700">
                New Personal Password (min 12 chars)
              </label>
              <input
                required
                type="password"
                minLength={12}
                maxLength={128}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-[#0f294a] focus:ring-2 focus:ring-[#0f294a]/15"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-700">
                Confirm New Password
              </label>
              <input
                required
                type="password"
                minLength={12}
                maxLength={128}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs outline-none focus:border-[#0f294a] focus:ring-2 focus:ring-[#0f294a]/15"
              />
            </div>

            {pwError && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
                {pwError}
              </div>
            )}

            <button
              type="submit"
              disabled={pwSubmitting}
              className="w-full rounded-xl bg-[#0f294a] py-2.5 text-xs font-semibold text-white hover:bg-[#163a68] disabled:opacity-50"
            >
              {pwSubmitting ? "Updating Password…" : "Update Password & Enter LRQAS"}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // ==================== AUTHENTICATED LRQAS DASHBOARD ====================
  const isAdmin = user.systemRole === "SYSTEM_ADMIN";
  const canUpload = user.systemRole !== "EVALUATOR";

  return (
    <div className="min-h-screen bg-[#f1f4f9]">
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-6">
          <div className="flex items-center gap-6">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#0f294a] text-white shadow-xs">
                <BookOpenCheck className="h-5 w-5" />
              </div>
              <div>
                <div className="text-sm font-bold leading-none text-slate-900">LRQAS</div>
                <div className="mt-0.5 hidden text-[10px] font-medium text-slate-500 sm:block">
                  Learning Resource Quality Assurance System
                </div>
              </div>
            </div>

            <nav className="flex items-center gap-1">
              <button
                onClick={() => setActiveTab("RESOURCES")}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  activeTab === "RESOURCES"
                    ? "bg-[#0f294a] text-white"
                    : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                }`}
              >
                <FileText className="h-3.5 w-3.5" />
                Learning Resources
              </button>

              {isAdmin && (
                <button
                  onClick={() => setActiveTab("USERS")}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    activeTab === "USERS"
                      ? "bg-[#0f294a] text-white"
                      : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                  }`}
                >
                  <Users className="h-3.5 w-3.5" />
                  User Management
                </button>
              )}
            </nav>
          </div>

          <div className="flex items-center gap-3">
            <div className="hidden text-right sm:block">
              <div className="flex items-center justify-end gap-1.5">
                <span className="text-xs font-semibold text-slate-900">{user.fullName}</span>
                <span
                  className={`rounded-md border px-2 py-0.5 text-[10px] font-bold ${getRoleBadgeClass(user.systemRole)}`}
                >
                  {SYSTEM_ROLE_LABELS[user.systemRole]}
                </span>
                {(() => {
                  const areaMeta = getEvaluatorAreaMeta(user.evaluatorArea);
                  if (!areaMeta) return null;
                  return (
                    <span
                      className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-bold"
                      style={{
                        backgroundColor: areaMeta.badgeBg,
                        borderColor: areaMeta.badgeBorder,
                        color: areaMeta.badgeText,
                      }}
                    >
                      <span
                        className="h-2 w-2 rounded-full"
                        style={{ backgroundColor: areaMeta.accentHex }}
                      />
                      {areaMeta.shortLabel} · {areaMeta.name}
                    </span>
                  );
                })()}
              </div>
              <div className="text-[11px] text-slate-500">{user.email}</div>
            </div>

            <button
              onClick={() => {
                setPwError(null);
                setPwSuccess(null);
                setCurrentPassword("");
                setNewPassword("");
                setConfirmPassword("");
                setShowChangePasswordModal(true);
              }}
              title="Change Password"
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50"
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span className="hidden md:inline">Password</span>
            </button>

            <button
              onClick={() => void handleLogout()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign Out
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-6 py-8">
        {pwSuccess && (
          <div className="mb-5 flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-xs font-medium text-emerald-800">
            <span className="inline-flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              {pwSuccess}
            </span>
            <button onClick={() => setPwSuccess(null)} className="text-emerald-700 hover:opacity-75">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {activeTab === "USERS" && isAdmin ? (
          <AdminUsersPanel currentUserId={user.id} />
        ) : (
          <>
            <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
              <div>
                <h1 className="text-xl font-bold tracking-tight text-slate-900">
                  Learning Resource Review Workspace
                </h1>
                <p className="mt-1 text-xs text-slate-600">
                  {isAdmin
                    ? "Administrative overview of all learning resources undergoing quality assurance evaluation."
                    : user.systemRole === "EVALUATOR"
                      ? "Select an assigned learning resource below to review, annotate, and submit QA feedback."
                      : "Upload a PDF learning resource for quality evaluation or open an active review session."}
                </p>
              </div>

              {canUpload && (
                <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl bg-[#0f294a] px-4 py-2.5 text-xs font-semibold text-white shadow-sm transition hover:bg-[#173c6b]">
                  <Upload className="h-4 w-4" />
                  <span>{uploading ? "Uploading & Validating…" : "Upload Learning Resource"}</span>
                  <input
                    type="file"
                    accept="application/pdf"
                    disabled={uploading}
                    onChange={(e) => void handleUpload(e.target.files?.[0])}
                    className="hidden"
                  />
                </label>
              )}
            </div>

            {uploadError && (
              <div className="mb-5 flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-700">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{uploadError}</span>
              </div>
            )}

            {docs.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-2xl border border-slate-200 bg-white px-8 py-16 text-center shadow-2xs">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100 text-slate-500">
                  <FileText className="h-7 w-7" />
                </div>
                <h2 className="mt-4 text-sm font-bold text-slate-900">
                  No Learning Resources Yet
                </h2>
                <p className="mt-1.5 max-w-md text-xs leading-relaxed text-slate-500">
                  {canUpload
                    ? "Upload your first PDF learning resource to begin collaborative quality evaluation and assign Evaluators, Authors, and Editors."
                    : "No learning resources have been assigned to your account yet. Assigned materials will appear here once shared by an Author, Editor, or System Administrator."}
                </p>
                {canUpload && (
                  <label className="mt-5 inline-flex cursor-pointer items-center gap-2 rounded-xl bg-[#0f294a] px-4 py-2.5 text-xs font-semibold text-white shadow-sm transition hover:bg-[#173c6b]">
                    <Plus className="h-4 w-4" />
                    <span>{uploading ? "Uploading…" : "Upload First PDF"}</span>
                    <input
                      type="file"
                      accept="application/pdf"
                      disabled={uploading}
                      onChange={(e) => void handleUpload(e.target.files?.[0])}
                      className="hidden"
                    />
                  </label>
                )}
              </div>
            ) : (
              <div className="grid gap-4 md:grid-cols-2">
                {docs.map((doc) => {
                  const stats = doc.assignedStats;
                  const canManageDocAccess = isAdmin || doc.role === "OWNER";
                  return (
                    <div
                      key={doc.id}
                      className="group flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-[#0f294a]/50 hover:shadow-md"
                    >
                      <Link href={`/documents/${doc.id}`} className="block">
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-[#0f294a] transition group-hover:bg-[#0f294a] group-hover:text-white">
                            <FileText className="h-5 w-5" />
                          </div>
                          <div className="flex items-center gap-1.5">
                            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 font-mono text-[10px] font-bold text-slate-700">
                              {doc.role}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                                doc.privacyMode === "INITIALS_ONLY"
                                  ? "bg-emerald-100 text-emerald-800"
                                  : "bg-blue-50 text-blue-700"
                              }`}
                            >
                              <Shield className="h-2.5 w-2.5" />
                              {doc.privacyMode === "INITIALS_ONLY" ? "Initials Mode" : "Full Name"}
                            </span>
                          </div>
                        </div>
                        <h2 className="mt-4 text-sm font-bold text-slate-900 group-hover:text-[#0f294a]">
                          {doc.title}
                        </h2>
                        <p className="mt-1 font-mono text-[11px] text-slate-400">
                          Revision seq #{doc.currentCommitSeq} · Policy: {doc.anonymityPolicy}
                        </p>

                        {stats && (
                          <div className="mt-3 flex flex-wrap items-center gap-1.5">
                            <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-700">
                              <Users className="h-3 w-3 text-slate-500" />
                              {stats.total} assigned
                            </span>
                            {EVALUATOR_AREA_LIST.map((area) => {
                              const n = stats[area.code];
                              if (n === 0) return null;
                              return (
                                <span
                                  key={area.code}
                                  className="inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-bold"
                                  style={{
                                    backgroundColor: area.badgeBg,
                                    borderColor: area.badgeBorder,
                                    color: area.badgeText,
                                  }}
                                  title={`${area.fullLabel}: ${n} assigned`}
                                >
                                  <span
                                    className="h-1.5 w-1.5 rounded-full"
                                    style={{ backgroundColor: area.accentHex }}
                                  />
                                  {area.compactCode}: {n}
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </Link>

                      <div className="mt-5 flex items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs">
                        <Link
                          href={`/documents/${doc.id}`}
                          className="font-semibold text-[#0f294a] hover:underline"
                        >
                          Open QA Review Studio →
                        </Link>
                        <div className="flex items-center gap-2">
                          {canManageDocAccess && (
                            <button
                              type="button"
                              onClick={() => setAccessModalDoc(doc)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700 transition hover:border-[#0f294a] hover:bg-white hover:text-[#0f294a]"
                            >
                              <Users className="h-3 w-3" />
                              Manage Access
                            </button>
                          )}
                          <span className="text-[11px] font-normal text-slate-400">
                            {new Date(doc.updatedAt).toLocaleDateString()}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}

                {canUpload && (
                  <label className="flex min-h-[180px] cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-300 bg-white/70 p-6 text-center transition hover:border-[#0f294a]/50 hover:bg-white">
                    <div className="flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 text-slate-500">
                      <Plus className="h-5 w-5" />
                    </div>
                    <div className="mt-3 text-xs font-semibold text-slate-700">
                      Upload a Learning Resource (PDF)
                    </div>
                    <div className="mt-1 text-[11px] text-slate-400">
                      Sanitized, SHA-256 verified, and streamed securely for QA review
                    </div>
                    <input
                      type="file"
                      accept="application/pdf"
                      disabled={uploading}
                      onChange={(e) => void handleUpload(e.target.files?.[0])}
                      className="hidden"
                    />
                  </label>
                )}
              </div>
            )}
          </>
        )}
      </main>

      {/* ==================== DOCUMENT ACCESS CONTROL MODAL ==================== */}
      {accessModalDoc && (
        <AccessControlModal
          documentId={accessModalDoc.id}
          documentTitle={accessModalDoc.title}
          canManage={isAdmin || accessModalDoc.role === "OWNER"}
          onClose={() => setAccessModalDoc(null)}
          onChanged={() => {
            void apiClient.listDocuments().then((res) => setDocs(res.documents));
          }}
        />
      )}

      {/* ==================== VOLUNTARY CHANGE PASSWORD MODAL ==================== */}
      {showChangePasswordModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
          <form
            onSubmit={handlePasswordChangeSubmit}
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-slate-900">Change Your Password</h2>
              <button
                type="button"
                onClick={() => setShowChangePasswordModal(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-3">
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Current Password
                </label>
                <input
                  required
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-[#0f294a]"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  New Password (min 12 characters)
                </label>
                <input
                  required
                  type="password"
                  minLength={12}
                  maxLength={128}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-[#0f294a]"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-700">
                  Confirm New Password
                </label>
                <input
                  required
                  type="password"
                  minLength={12}
                  maxLength={128}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-[#0f294a]"
                />
              </div>
              {pwError && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
                  {pwError}
                </div>
              )}
            </div>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowChangePasswordModal(false)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={pwSubmitting}
                className="rounded-lg bg-[#0f294a] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#173c6b] disabled:opacity-50"
              >
                {pwSubmitting ? "Saving…" : "Update Password"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
