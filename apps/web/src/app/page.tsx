"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  FileText,
  LogOut,
  Plus,
  Shield,
  Sparkles,
  Upload,
  Users,
} from "lucide-react";
import { apiClient, type DocumentListItem, type UserSummary } from "@/lib/api-client";
import type { PrivacyMode, Role } from "@pdf-collab/shared-types";

export default function WorkspaceHomePage() {
  const router = useRouter();
  const [user, setUser] = useState<UserSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [docs, setDocs] = useState<DocumentListItem[]>([]);
  const [demoAccounts, setDemoAccounts] = useState<
    Array<{ email: string; fullName: string; role: Role; defaultPrivacyMode: PrivacyMode }>
  >([]);

  const [authTab, setAuthTab] = useState<"LOGIN" | "REGISTER">("LOGIN");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [defaultPrivacyMode, setDefaultPrivacyMode] = useState<PrivacyMode>("FULL_NAME");
  const [authError, setAuthError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const loadWorkspace = async () => {
    setLoading(true);
    try {
      const [{ accounts }, meRes] = await Promise.all([
        apiClient.getDemoAccounts(),
        apiClient.getMe().catch(() => null),
      ]);
      setDemoAccounts(accounts);
      if (meRes?.user) {
        setUser(meRes.user);
        const listRes = await apiClient.listDocuments();
        setDocs(listRes.documents);
      } else {
        setUser(null);
      }
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadWorkspace();
  }, []);

  const handleDemoLogin = async (demoEmail: string) => {
    setAuthError(null);
    try {
      await apiClient.demoLogin(demoEmail);
      await loadWorkspace();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Demo login failed");
    }
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    try {
      if (authTab === "LOGIN") {
        await apiClient.login(email, password);
      } else {
        await apiClient.register({ email, password, fullName, defaultPrivacyMode });
      }
      await loadWorkspace();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Authentication failed");
    }
  };

  const handleUpload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const created = await apiClient.uploadDocument(file);
      router.push(`/documents/${created.id}`);
    } catch (err) {
      alert(err instanceof Error ? err.message : "PDF upload failed");
    } finally {
      setUploading(false);
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#eef1f5] text-sm font-medium text-slate-500">
        Connecting to FolioSync control plane…
      </div>
    );
  }

  // ==================== UNAUTHENTICATED LANDING / SIGN-IN ====================
  if (!user) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-[#eef1f5] p-6">
        <div className="grid w-full max-w-4xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xl md:grid-cols-5">
          {/* Left Architecture & Value Panel */}
          <div className="flex flex-col justify-between bg-slate-900 p-8 text-white md:col-span-2">
            <div>
              <div className="inline-flex items-center gap-2 rounded-full bg-blue-500/20 px-3 py-1 text-xs font-semibold text-blue-200 ring-1 ring-blue-400/30">
                <Sparkles className="h-3.5 w-3.5" />
                CRDT + Zero-Leakage Privacy
              </div>
              <h1 className="mt-4 text-2xl font-bold tracking-tight">FolioSync</h1>
              <p className="mt-2 text-xs leading-relaxed text-slate-300">
                Real-time collaborative PDF redlining with Yjs CRDT synchronization, 60fps
                zoom-invariant named cursors, PostgreSQL OCC conflict resolution, and
                server-enforced Initials-Only anonymity.
              </p>

              <div className="mt-6 space-y-3 text-xs text-slate-300">
                <div className="flex items-start gap-2.5">
                  <Users className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
                  <span>Live named cursors & multi-user highlights over WebSockets</span>
                </div>
                <div className="flex items-start gap-2.5">
                  <Shield className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                  <span>Toggle Full Name ↔ Initials Only mid-session with zero PII on wire</span>
                </div>
                <div className="flex items-start gap-2.5">
                  <FileText className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <span>Conflict Cluster diffs & atomic OCC suggestion acceptance</span>
                </div>
              </div>
            </div>

            <div className="mt-8 border-t border-slate-800 pt-4 text-[11px] text-slate-400">
              Tip: Open two tabs side-by-side and pick two different Demo Collaborators to watch
              live cursors & privacy redaction in real time.
            </div>
          </div>

          {/* Right Sign-In / Demo Panel */}
          <div className="p-8 md:col-span-3">
            <h2 className="text-base font-bold text-slate-900">Quick Multi-User Demo Sign-In</h2>
            <p className="mt-1 text-xs text-slate-500">
              Each browser tab maintains an independent session so you can test concurrent users
              side-by-side.
            </p>

            <div className="mt-3 grid gap-2">
              {demoAccounts.map((acc) => (
                <button
                  key={acc.email}
                  data-testid={`demo-login-${acc.email}`}
                  onClick={() => void handleDemoLogin(acc.email)}
                  className="flex items-center justify-between rounded-xl border border-slate-200 px-3.5 py-2.5 text-left transition hover:border-blue-400 hover:bg-blue-50/40"
                >
                  <div>
                    <div className="text-xs font-bold text-slate-900">{acc.fullName}</div>
                    <div className="text-[11px] text-slate-500">{acc.email}</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {acc.defaultPrivacyMode === "INITIALS_ONLY" && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                        <Shield className="h-2.5 w-2.5" /> Initials Default
                      </span>
                    )}
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-bold text-slate-700">
                      {acc.role}
                    </span>
                  </div>
                </button>
              ))}
            </div>

            <div className="my-5 flex items-center gap-3">
              <div className="h-px flex-1 bg-slate-200" />
              <span className="text-[11px] font-medium text-slate-400">or use credentials</span>
              <div className="h-px flex-1 bg-slate-200" />
            </div>

            <div className="mb-3 flex gap-2 text-xs font-semibold">
              <button
                onClick={() => setAuthTab("LOGIN")}
                className={`rounded-lg px-3 py-1.5 ${
                  authTab === "LOGIN" ? "bg-slate-900 text-white" : "text-slate-500 hover:bg-slate-100"
                }`}
              >
                Sign In
              </button>
              <button
                onClick={() => setAuthTab("REGISTER")}
                className={`rounded-lg px-3 py-1.5 ${
                  authTab === "REGISTER"
                    ? "bg-slate-900 text-white"
                    : "text-slate-500 hover:bg-slate-100"
                }`}
              >
                Create Account
              </button>
            </div>

            <form onSubmit={handleAuthSubmit} className="space-y-2.5">
              {authTab === "REGISTER" && (
                <>
                  <input
                    required
                    placeholder="Full name (e.g. Elena Vance)"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-blue-500"
                  />
                  <div className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
                    <span className="text-slate-600">Default Live Presence Mode</span>
                    <select
                      value={defaultPrivacyMode}
                      onChange={(e) => setDefaultPrivacyMode(e.target.value as PrivacyMode)}
                      className="rounded border border-slate-200 bg-white px-2 py-1 text-xs font-medium"
                    >
                      <option value="FULL_NAME">Full Name</option>
                      <option value="INITIALS_ONLY">Initials Only (Anonymous)</option>
                    </select>
                  </div>
                </>
              )}
              <input
                required
                type="email"
                placeholder="Email address"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-blue-500"
              />
              <input
                required
                type="password"
                minLength={8}
                placeholder="Password (min 8 characters)"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs outline-none focus:border-blue-500"
              />
              {authError && <p className="text-xs font-medium text-rose-600">{authError}</p>}
              <button
                type="submit"
                className="w-full rounded-lg bg-blue-600 py-2 text-xs font-semibold text-white hover:bg-blue-700"
              >
                {authTab === "LOGIN" ? "Sign In" : "Create Account & Enter Workspace"}
              </button>
            </form>
          </div>
        </div>
      </div>
    );
  }

  // ==================== AUTHENTICATED WORKSPACE DASHBOARD ====================
  return (
    <div className="min-h-screen bg-[#eef1f5]">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-blue-600 text-white">
              <FileText className="h-4 w-4" />
            </div>
            <span className="text-sm font-bold text-slate-900">FolioSync Studio</span>
          </div>

          <div className="flex items-center gap-3">
            <div className="text-right">
              <div className="text-xs font-semibold text-slate-900">{user.fullName}</div>
              <div className="text-[11px] text-slate-500">{user.email}</div>
            </div>
            <button
              onClick={async () => {
                await apiClient.logout();
                await loadWorkspace();
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
            >
              <LogOut className="h-3.5 w-3.5" />
              Switch User
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-6 py-8">
        <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-slate-900">Collaborative PDF Documents</h1>
            <p className="mt-1 text-xs text-slate-500">
              Select a document to enter the real-time CRDT studio, or upload any PDF to start a
              collaborative review session.
            </p>
          </div>

          <label className="inline-flex cursor-pointer items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white shadow-sm transition hover:bg-blue-700">
            <Upload className="h-4 w-4" />
            <span>{uploading ? "Uploading & Parsing…" : "Upload PDF"}</span>
            <input
              type="file"
              accept="application/pdf"
              disabled={uploading}
              onChange={(e) => void handleUpload(e.target.files?.[0])}
              className="hidden"
            />
          </label>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          {docs.map((doc) => (
            <Link
              key={doc.id}
              href={`/documents/${doc.id}`}
              className="group flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-2xs transition hover:border-blue-400 hover:shadow-md"
            >
              <div>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600 group-hover:bg-blue-600 group-hover:text-white transition">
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
                <h2 className="mt-4 text-sm font-bold text-slate-900 group-hover:text-blue-700">
                  {doc.title}
                </h2>
                <p className="mt-1 font-mono text-[11px] text-slate-400">
                  Commit seq #{doc.currentCommitSeq} · Policy: {doc.anonymityPolicy}
                </p>
              </div>

              <div className="mt-5 flex items-center justify-between border-t border-slate-100 pt-3 text-xs font-semibold text-blue-600">
                <span>Open Live Studio →</span>
                <span className="text-[11px] font-normal text-slate-400">
                  {new Date(doc.updatedAt).toLocaleDateString()}
                </span>
              </div>
            </Link>
          ))}

          {/* Quick Upload Card */}
          <label className="flex min-h-[180px] cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-300 bg-white/60 p-6 text-center transition hover:border-blue-400 hover:bg-white">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 text-slate-500">
              <Plus className="h-5 w-5" />
            </div>
            <div className="mt-3 text-xs font-semibold text-slate-700">Upload a New PDF</div>
            <div className="mt-1 text-[11px] text-slate-400">
              Validated, content-addressed (SHA-256), and streamed via HTTP 206 Range Requests
            </div>
            <input
              type="file"
              accept="application/pdf"
              disabled={uploading}
              onChange={(e) => void handleUpload(e.target.files?.[0])}
              className="hidden"
            />
          </label>
        </div>
      </main>
    </div>
  );
}
