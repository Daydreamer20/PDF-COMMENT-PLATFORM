"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  Copy,
  KeyRound,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  UserCheck,
  UserPlus,
  UserX,
  X,
} from "lucide-react";
import {
  EVALUATOR_AREA_LIST,
  getEvaluatorAreaMeta,
  SYSTEM_ROLE_LABELS,
  type EvaluatorArea,
  type PrivacyMode,
  type SystemRole,
} from "@pdf-collab/shared-types";
import { apiClient, type ManagedUserRecord } from "@/lib/api-client";

const ROLE_OPTIONS: Array<{
  value: SystemRole;
  label: string;
  description: string;
  badgeClass: string;
}> = [
  {
    value: "EVALUATOR",
    label: "Evaluator",
    description: "Reviews learning resources, highlights, comments & proposes revisions (blind-ready).",
    badgeClass: "bg-emerald-50 text-emerald-800 border-emerald-200",
  },
  {
    value: "AUTHOR",
    label: "Author",
    description: "Uploads learning resource PDFs, responds to evaluation feedback & updates drafts.",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
  },
  {
    value: "EDITOR",
    label: "Editor",
    description: "Oversees editorial quality, approves or rejects suggested changes & exports final PDFs.",
    badgeClass: "bg-blue-50 text-blue-800 border-blue-200",
  },
  {
    value: "SYSTEM_ADMIN",
    label: "System Admin",
    description: "Provisions users, assigns role tags, manages access & oversees all learning resources.",
    badgeClass: "bg-indigo-50 text-indigo-900 border-indigo-200",
  },
];

export function getRoleBadgeClass(role: SystemRole): string {
  return (
    ROLE_OPTIONS.find((r) => r.value === role)?.badgeClass ??
    "bg-slate-100 text-slate-700 border-slate-200"
  );
}

function generateStrongPassword(length = 16): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%^&*-_+=";
  const all = upper + lower + digits + symbols;
  const bytes = new Uint32Array(length);
  window.crypto.getRandomValues(bytes);

  const chars: string[] = [
    upper[bytes[0]! % upper.length]!,
    lower[bytes[1]! % lower.length]!,
    digits[bytes[2]! % digits.length]!,
    symbols[bytes[3]! % symbols.length]!,
  ];
  for (let i = 4; i < length; i++) {
    chars.push(all[bytes[i]! % all.length]!);
  }
  // Fisher-Yates shuffle using CSPRNG
  const shuffleBytes = new Uint32Array(chars.length);
  window.crypto.getRandomValues(shuffleBytes);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = shuffleBytes[i]! % (i + 1);
    const tmp = chars[i]!;
    chars[i] = chars[j]!;
    chars[j] = tmp;
  }
  return chars.join("");
}

export function AdminUsersPanel({ currentUserId }: { currentUserId: string }) {
  const [users, setUsers] = useState<ManagedUserRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<"ALL" | SystemRole>("ALL");

  // Provision modal state
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [systemRole, setSystemRole] = useState<SystemRole>("EVALUATOR");
  const [evaluatorArea, setEvaluatorArea] = useState<EvaluatorArea | "">("AREA_1");
  const [defaultPrivacyMode, setDefaultPrivacyMode] = useState<PrivacyMode>("INITIALS_ONLY");
  const [password, setPassword] = useState("");
  const [mustChangePassword, setMustChangePassword] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // One-time credential receipt banner
  const [issuedCreds, setIssuedCreds] = useState<{
    fullName: string;
    email: string;
    role: SystemRole;
    evaluatorArea: EvaluatorArea | null;
    password: string;
    action: "CREATED" | "RESET";
  } | null>(null);
  const [copiedCreds, setCopiedCreds] = useState(false);

  // Password reset modal state
  const [resetTarget, setResetTarget] = useState<ManagedUserRecord | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [resetBusy, setResetBusy] = useState(false);

  // Busy row tracker
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  const loadUsers = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.adminListUsers();
      setUsers(res.users);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load user roster");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  const openCreateModal = () => {
    setFullName("");
    setEmail("");
    setSystemRole("EVALUATOR");
    setEvaluatorArea("AREA_1");
    setDefaultPrivacyMode("INITIALS_ONLY");
    setPassword(generateStrongPassword());
    setMustChangePassword(true);
    setFormError(null);
    setShowCreateModal(true);
  };

  const handleSelectCreateRole = (nextRole: SystemRole) => {
    setSystemRole(nextRole);
    setDefaultPrivacyMode(nextRole === "EVALUATOR" ? "INITIALS_ONLY" : "FULL_NAME");
    if (nextRole !== "EVALUATOR") {
      setEvaluatorArea("");
    } else if (!evaluatorArea) {
      setEvaluatorArea("AREA_1");
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      const created = await apiClient.adminCreateUser({
        fullName: fullName.trim(),
        email: email.trim(),
        password,
        systemRole,
        evaluatorArea: systemRole === "EVALUATOR" ? (evaluatorArea || null) : null,
        defaultPrivacyMode,
        mustChangePassword,
      });
      setUsers((prev) => [...prev, created.user]);
      setIssuedCreds({
        fullName: created.user.fullName,
        email: created.user.email,
        role: created.user.systemRole,
        evaluatorArea: created.user.evaluatorArea,
        password,
        action: "CREATED",
      });
      setCopiedCreds(false);
      setShowCreateModal(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not create user account");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRoleChange = async (target: ManagedUserRecord, nextRole: SystemRole) => {
    setBusyUserId(target.id);
    setError(null);
    try {
      const { user: updated } = await apiClient.adminUpdateUser(target.id, {
        systemRole: nextRole,
      });
      setUsers((prev) => prev.map((u) => (u.id === target.id ? updated : u)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update role tag");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleAreaChange = async (target: ManagedUserRecord, nextArea: EvaluatorArea | "") => {
    setBusyUserId(target.id);
    setError(null);
    try {
      const { user: updated } = await apiClient.adminUpdateUser(target.id, {
        evaluatorArea: nextArea || null,
      });
      setUsers((prev) => prev.map((u) => (u.id === target.id ? updated : u)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update evaluator area");
    } finally {
      setBusyUserId(null);
    }
  };

  const handlePrivacyChange = async (target: ManagedUserRecord, nextPrivacy: PrivacyMode) => {
    setBusyUserId(target.id);
    setError(null);
    try {
      const { user: updated } = await apiClient.adminUpdateUser(target.id, {
        defaultPrivacyMode: nextPrivacy,
      });
      setUsers((prev) => prev.map((u) => (u.id === target.id ? updated : u)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update default privacy");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleToggleActive = async (target: ManagedUserRecord) => {
    setBusyUserId(target.id);
    setError(null);
    try {
      const { user: updated } = await apiClient.adminUpdateUser(target.id, {
        isActive: !target.isActive,
      });
      setUsers((prev) => prev.map((u) => (u.id === target.id ? updated : u)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update account status");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDeleteUser = async (target: ManagedUserRecord) => {
    if (
      !window.confirm(
        `Permanently remove ${target.fullName} (${target.email}) from LRQAS? This revokes all sessions immediately.`
      )
    ) {
      return;
    }
    setBusyUserId(target.id);
    setError(null);
    try {
      await apiClient.adminDeleteUser(target.id);
      setUsers((prev) => prev.filter((u) => u.id !== target.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete user");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleConfirmResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    setResetBusy(true);
    setError(null);
    try {
      const { user: updated } = await apiClient.adminUpdateUser(resetTarget.id, {
        temporaryPassword: resetPassword,
      });
      setUsers((prev) => prev.map((u) => (u.id === resetTarget.id ? updated : u)));
      setIssuedCreds({
        fullName: updated.fullName,
        email: updated.email,
        role: updated.systemRole,
        evaluatorArea: updated.evaluatorArea,
        password: resetPassword,
        action: "RESET",
      });
      setCopiedCreds(false);
      setResetTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset password");
    } finally {
      setResetBusy(false);
    }
  };

  const counts = useMemo(() => {
    return {
      total: users.length,
      SYSTEM_ADMIN: users.filter((u) => u.systemRole === "SYSTEM_ADMIN").length,
      EVALUATOR: users.filter((u) => u.systemRole === "EVALUATOR").length,
      AUTHOR: users.filter((u) => u.systemRole === "AUTHOR").length,
      EDITOR: users.filter((u) => u.systemRole === "EDITOR").length,
      AREA_1: users.filter((u) => u.evaluatorArea === "AREA_1").length,
      AREA_2: users.filter((u) => u.evaluatorArea === "AREA_2").length,
      AREA_3: users.filter((u) => u.evaluatorArea === "AREA_3").length,
      AREA_4: users.filter((u) => u.evaluatorArea === "AREA_4").length,
    };
  }, [users]);

  const filteredUsers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users.filter((u) => {
      if (roleFilter !== "ALL" && u.systemRole !== roleFilter) return false;
      if (!q) return true;
      const areaMeta = getEvaluatorAreaMeta(u.evaluatorArea);
      return (
        u.fullName.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        SYSTEM_ROLE_LABELS[u.systemRole].toLowerCase().includes(q) ||
        (areaMeta ? areaMeta.fullLabel.toLowerCase().includes(q) : false)
      );
    });
  }, [users, search, roleFilter]);

  const copyIssuedCredentials = async () => {
    if (!issuedCreds) return;
    const areaMeta = getEvaluatorAreaMeta(issuedCreds.evaluatorArea);
    const text = [
      "LRQAS — Learning Resource Quality Assurance System",
      `URL: ${window.location.origin}`,
      `Name: ${issuedCreds.fullName}`,
      `Role Tag: ${SYSTEM_ROLE_LABELS[issuedCreds.role]}${areaMeta ? ` (${areaMeta.fullLabel})` : ""}`,
      `Email: ${issuedCreds.email}`,
      `Temporary Password: ${issuedCreds.password}`,
      "(You will be prompted to set a new personal password on first sign-in.)",
    ].join("\n");
    await navigator.clipboard.writeText(text).catch(() => {});
    setCopiedCreds(true);
  };

  return (
    <div className="space-y-6">
      {/* Header Row */}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-slate-900">
            User Management &amp; Role Tagging
          </h1>
          <p className="mt-1 text-xs text-slate-600">
            Public registration is disabled. Provision institutional personnel accounts and tag
            users as <strong>Evaluator</strong>, <strong>Author</strong>, <strong>Editor</strong>,
            or <strong>System Admin</strong>.
          </p>
        </div>

        <button
          onClick={openCreateModal}
          className="inline-flex items-center gap-2 rounded-xl bg-[#0f294a] px-4 py-2.5 text-xs font-semibold text-white shadow-sm transition hover:bg-[#173c6b]"
        >
          <UserPlus className="h-4 w-4" />
          Add User
        </button>
      </div>

      {/* Role Tag Summary Strip */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-2xs">
          <div className="text-[11px] font-medium text-slate-500">Total Accounts</div>
          <div className="mt-1 text-2xl font-bold text-slate-900">{counts.total}</div>
        </div>
        <div className="rounded-xl border border-emerald-200/80 bg-white px-4 py-3 shadow-2xs">
          <div className="text-[11px] font-medium text-emerald-700">Evaluators</div>
          <div className="mt-1 text-2xl font-bold text-emerald-900">{counts.EVALUATOR}</div>
        </div>
        <div className="rounded-xl border border-amber-200/80 bg-white px-4 py-3 shadow-2xs">
          <div className="text-[11px] font-medium text-amber-700">Authors</div>
          <div className="mt-1 text-2xl font-bold text-amber-900">{counts.AUTHOR}</div>
        </div>
        <div className="rounded-xl border border-blue-200/80 bg-white px-4 py-3 shadow-2xs">
          <div className="text-[11px] font-medium text-blue-700">Editors</div>
          <div className="mt-1 text-2xl font-bold text-blue-900">{counts.EDITOR}</div>
        </div>
        <div className="rounded-xl border border-indigo-200/80 bg-white px-4 py-3 shadow-2xs">
          <div className="text-[11px] font-medium text-indigo-700">System Admins</div>
          <div className="mt-1 text-2xl font-bold text-indigo-900">{counts.SYSTEM_ADMIN}</div>
        </div>
      </div>

      {/* Evaluator Area Color Legend Strip */}
      <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-2xs">
        <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
          Evaluator Area Color Codes
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {EVALUATOR_AREA_LIST.map((area) => (
            <div
              key={area.code}
              className="flex items-center justify-between rounded-lg border px-3 py-2 text-xs"
              style={{
                backgroundColor: area.badgeBg,
                borderColor: area.badgeBorder,
                color: area.badgeText,
              }}
            >
              <div className="flex items-center gap-2">
                <span
                  className="h-3 w-3 shrink-0 rounded-full ring-2 ring-white"
                  style={{ backgroundColor: area.accentHex }}
                />
                <span className="font-semibold">
                  {area.shortLabel} — {area.name}
                </span>
              </div>
              <span className="rounded-full bg-white/80 px-2 py-0.5 font-mono text-[10px] font-bold">
                {counts[area.code]}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* One-time Issued Credentials Receipt */}
      {issuedCreds && (
        <div className="rounded-2xl border border-emerald-300 bg-emerald-50/90 p-4 shadow-xs">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white">
                <ShieldCheck className="h-5 w-5" />
              </div>
              <div>
                <h3 className="text-xs font-bold text-emerald-950">
                  {issuedCreds.action === "CREATED"
                    ? `Account Provisioned: ${issuedCreds.fullName}`
                    : `Temporary Password Reset: ${issuedCreds.fullName}`}
                </h3>
                <p className="mt-0.5 text-[11px] text-emerald-800">
                  Share these one-time credentials securely. This temporary password is only shown
                  once and cannot be retrieved after dismissing this notice.
                </p>
                <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-emerald-200 bg-white px-3 py-2 font-mono text-xs text-slate-800">
                  <span>
                    <strong className="text-slate-500">Email:</strong> {issuedCreds.email}
                  </span>
                  <span>
                    <strong className="text-slate-500">Role:</strong>{" "}
                    {SYSTEM_ROLE_LABELS[issuedCreds.role]}
                  </span>
                  <span>
                    <strong className="text-slate-500">Temp Password:</strong>{" "}
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 font-bold text-slate-950">
                      {issuedCreds.password}
                    </span>
                  </span>
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => void copyIssuedCredentials()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800"
              >
                {copiedCreds ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedCreds ? "Copied" : "Copy Credentials"}
              </button>
              <button
                onClick={() => setIssuedCreds(null)}
                className="rounded-lg p-1.5 text-emerald-700 hover:bg-emerald-100"
                title="Dismiss"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-medium text-rose-800">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-3 shadow-2xs">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by full name, email, or role tag…"
            className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs text-slate-800 outline-none transition focus:border-blue-500 focus:bg-white"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(["ALL", "EVALUATOR", "AUTHOR", "EDITOR", "SYSTEM_ADMIN"] as const).map((r) => (
            <button
              key={r}
              onClick={() => setRoleFilter(r)}
              className={`rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition ${
                roleFilter === r
                  ? "bg-[#0f294a] text-white"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200"
              }`}
            >
              {r === "ALL" ? "All Roles" : SYSTEM_ROLE_LABELS[r]}
            </button>
          ))}
        </div>
      </div>

      {/* User Directory Table */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/90 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <th className="px-4 py-3">User</th>
                <th className="px-4 py-3">LRQAS Role Tag</th>
                <th className="px-4 py-3">Evaluator Area (Color Code)</th>
                <th className="px-4 py-3">Presence Privacy</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-xs text-slate-500">
                    Loading user roster…
                  </td>
                </tr>
              ) : filteredUsers.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-xs text-slate-500">
                    No personnel accounts match the current filter.
                  </td>
                </tr>
              ) : (
                filteredUsers.map((u) => {
                  const isSelf = u.id === currentUserId;
                  const isBusy = busyUserId === u.id;
                  const areaMeta = getEvaluatorAreaMeta(u.evaluatorArea);
                  return (
                    <tr key={u.id} className="transition hover:bg-slate-50/60">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-slate-900">{u.fullName}</span>
                          {isSelf && (
                            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
                              You
                            </span>
                          )}
                          {u.mustChangePassword && (
                            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                              Temp Password
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-500">{u.email}</div>
                      </td>

                      <td className="px-4 py-3">
                        <select
                          id={`role-${u.id}`}
                          name={`role-${u.id}`}
                          aria-label={`Role tag for ${u.fullName}`}
                          disabled={isSelf || isBusy}
                          value={u.systemRole}
                          onChange={(e) => void handleRoleChange(u, e.target.value as SystemRole)}
                          className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold outline-none transition disabled:cursor-not-allowed disabled:opacity-75 ${getRoleBadgeClass(u.systemRole)}`}
                        >
                          <option value="EVALUATOR">Evaluator</option>
                          <option value="AUTHOR">Author</option>
                          <option value="EDITOR">Editor</option>
                          <option value="SYSTEM_ADMIN">System Admin</option>
                        </select>
                      </td>

                      <td className="px-4 py-3">
                        {u.systemRole === "EVALUATOR" ? (
                          <div className="flex items-center gap-2">
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-full"
                              style={{
                                backgroundColor: areaMeta ? areaMeta.accentHex : "#cbd5e1",
                              }}
                            />
                            <select
                              id={`area-${u.id}`}
                              name={`area-${u.id}`}
                              aria-label={`Evaluator area for ${u.fullName}`}
                              disabled={isBusy}
                              value={u.evaluatorArea ?? ""}
                              onChange={(e) =>
                                void handleAreaChange(u, e.target.value as EvaluatorArea | "")
                              }
                              style={
                                areaMeta
                                  ? {
                                      backgroundColor: areaMeta.badgeBg,
                                      borderColor: areaMeta.badgeBorder,
                                      color: areaMeta.badgeText,
                                    }
                                  : undefined
                              }
                              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-600 outline-none transition focus:border-blue-500"
                            >
                              <option value="">Unassigned Area</option>
                              {EVALUATOR_AREA_LIST.map((a) => (
                                <option key={a.code} value={a.code}>
                                  {a.shortLabel} — {a.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-400">—</span>
                        )}
                      </td>

                      <td className="px-4 py-3">
                        <select
                          id={`privacy-${u.id}`}
                          name={`privacy-${u.id}`}
                          aria-label={`Default privacy for ${u.fullName}`}
                          disabled={isBusy}
                          value={u.defaultPrivacyMode}
                          onChange={(e) =>
                            void handlePrivacyChange(u, e.target.value as PrivacyMode)
                          }
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 outline-none focus:border-blue-500"
                        >
                          <option value="FULL_NAME">Full Name</option>
                          <option value="INITIALS_ONLY">Initials Only (Blind QA)</option>
                        </select>
                      </td>

                      <td className="px-4 py-3">
                        {u.isActive ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                            Active
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2.5 py-0.5 text-[11px] font-semibold text-rose-700">
                            <span className="h-1.5 w-1.5 rounded-full bg-rose-500" />
                            Suspended
                          </span>
                        )}
                      </td>

                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setResetTarget(u);
                              setResetPassword(generateStrongPassword());
                            }}
                            title="Issue new temporary password"
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:border-blue-300 hover:text-blue-700 disabled:opacity-40"
                          >
                            <KeyRound className="h-3 w-3" />
                            Reset PW
                          </button>

                          {!isSelf && (
                            <>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleToggleActive(u)}
                                title={u.isActive ? "Suspend account" : "Reactivate account"}
                                className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition disabled:opacity-40 ${
                                  u.isActive
                                    ? "border-slate-200 bg-white text-slate-600 hover:border-amber-300 hover:bg-amber-50 hover:text-amber-800"
                                    : "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                                }`}
                              >
                                {u.isActive ? (
                                  <>
                                    <UserX className="h-3 w-3" />
                                    Suspend
                                  </>
                                ) : (
                                  <>
                                    <UserCheck className="h-3 w-3" />
                                    Activate
                                  </>
                                )}
                              </button>

                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleDeleteUser(u)}
                                title="Delete account"
                                className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white p-1.5 text-slate-400 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ==================== PROVISION NEW USER MODAL ==================== */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
          <form
            onSubmit={handleCreateUser}
            className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-slate-900">Provision New LRQAS User</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Create an account and assign an institutional role tag.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-700">
                    Full Name
                  </label>
                  <input
                    required
                    minLength={2}
                    maxLength={120}
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="e.g. Dr. Maria Santos"
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-900 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-700">
                    Institutional Email
                  </label>
                  <input
                    required
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@institution.edu"
                    className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-900 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                  />
                </div>
              </div>

              {/* Role Tag Picker */}
              <div>
                <label className="mb-1.5 block text-xs font-semibold text-slate-700">
                  Role Tag
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {ROLE_OPTIONS.map((opt) => {
                    const selected = systemRole === opt.value;
                    return (
                      <button
                        type="button"
                        key={opt.value}
                        onClick={() => handleSelectCreateRole(opt.value)}
                        className={`rounded-xl border p-2.5 text-left transition ${
                          selected
                            ? "border-[#0f294a] bg-slate-50 ring-2 ring-[#0f294a]/15"
                            : "border-slate-200 bg-white hover:border-slate-300"
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span
                            className={`rounded-md border px-2 py-0.5 text-[11px] font-bold ${opt.badgeClass}`}
                          >
                            {opt.label}
                          </span>
                          {selected && <Check className="h-3.5 w-3.5 text-[#0f294a]" />}
                        </div>
                        <p className="mt-1.5 text-[11px] leading-snug text-slate-500">
                          {opt.description}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Evaluator Area Color Picker (when Role Tag === EVALUATOR) */}
              {systemRole === "EVALUATOR" && (
                <div>
                  <label className="mb-1.5 block text-xs font-semibold text-slate-700">
                    Evaluator Area (Color Code)
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    {EVALUATOR_AREA_LIST.map((area) => {
                      const selected = evaluatorArea === area.code;
                      return (
                        <button
                          type="button"
                          key={area.code}
                          onClick={() => setEvaluatorArea(area.code)}
                          style={{
                            backgroundColor: selected ? area.badgeBg : "#ffffff",
                            borderColor: selected ? area.accentHex : "#e2e8f0",
                            color: selected ? area.badgeText : "#334155",
                          }}
                          className="flex items-center justify-between rounded-xl border px-3 py-2 text-left text-xs font-semibold transition"
                        >
                          <span className="flex items-center gap-2">
                            <span
                              className="h-3 w-3 shrink-0 rounded-full"
                              style={{ backgroundColor: area.accentHex }}
                            />
                            <span>
                              {area.shortLabel} · {area.name}
                            </span>
                          </span>
                          {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Default Live Presence Privacy */}
              <div className="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5">
                <div className="flex items-center gap-2 text-xs text-slate-700">
                  <Shield className="h-4 w-4 text-emerald-600" />
                  <span className="font-medium">Default Live Presence Mode</span>
                </div>
                <select
                  value={defaultPrivacyMode}
                  onChange={(e) => setDefaultPrivacyMode(e.target.value as PrivacyMode)}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-800"
                >
                  <option value="INITIALS_ONLY">Initials Only (Blind Review)</option>
                  <option value="FULL_NAME">Full Name</option>
                </select>
              </div>

              {/* Temporary Password */}
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-xs font-semibold text-slate-700">
                    Temporary Password (min 12 characters)
                  </label>
                  <button
                    type="button"
                    onClick={() => setPassword(generateStrongPassword())}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-700 hover:underline"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Regenerate
                  </button>
                </div>
                <input
                  required
                  minLength={12}
                  maxLength={128}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-blue-500 focus:bg-white"
                />
                <label className="mt-2 flex items-center gap-2 text-[11px] text-slate-600">
                  <input
                    type="checkbox"
                    checked={mustChangePassword}
                    onChange={(e) => setMustChangePassword(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  Require user to set a personal password on first sign-in
                </label>
              </div>

              {formError && (
                <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
                  {formError}
                </div>
              )}
            </div>

            <div className="mt-6 flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="rounded-lg border border-slate-200 px-3.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="rounded-lg bg-[#0f294a] px-4 py-2 text-xs font-semibold text-white hover:bg-[#173c6b] disabled:opacity-50"
              >
                {submitting ? "Provisioning…" : "Create User Account"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ==================== RESET TEMPORARY PASSWORD MODAL ==================== */}
      {resetTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
          <form
            onSubmit={handleConfirmResetPassword}
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-2xl"
          >
            <h2 className="text-sm font-bold text-slate-900">Issue Temporary Password</h2>
            <p className="mt-1 text-xs text-slate-500">
              Resetting the password for <strong>{resetTarget.fullName}</strong> ({resetTarget.email}
              ) immediately revokes all active sessions and requires a password update on next
              sign-in.
            </p>
            <div className="mt-4">
              <div className="mb-1 flex items-center justify-between">
                <label className="text-xs font-semibold text-slate-700">
                  New Temporary Password
                </label>
                <button
                  type="button"
                  onClick={() => setResetPassword(generateStrongPassword())}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-700 hover:underline"
                >
                  <RefreshCw className="h-3 w-3" />
                  Regenerate
                </button>
              </div>
              <input
                required
                minLength={12}
                maxLength={128}
                value={resetPassword}
                onChange={(e) => setResetPassword(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-blue-500 focus:bg-white"
              />
            </div>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setResetTarget(null)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={resetBusy}
                className="rounded-lg bg-[#0f294a] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#173c6b] disabled:opacity-50"
              >
                {resetBusy ? "Resetting…" : "Apply Temporary Password"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
