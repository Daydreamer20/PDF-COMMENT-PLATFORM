"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  CheckSquare,
  Link2,
  Search,
  Square,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  defaultDocumentRoleForSystemRole,
  EVALUATOR_AREA_LIST,
  getEvaluatorAreaMeta,
  SYSTEM_ROLE_LABELS,
  type EvaluatorArea,
  type Role,
} from "@pdf-collab/shared-types";
import {
  apiClient,
  type DirectoryUserRecord,
  type DocumentParticipantRecord,
} from "@/lib/api-client";
import { getRoleBadgeClass } from "./AdminUsersPanel";

interface AccessControlModalProps {
  documentId: string;
  documentTitle: string;
  canManage: boolean;
  onClose: () => void;
  onChanged?: () => void;
  onToast?: (toast: {
    tone: "info" | "success" | "warning" | "error";
    title: string;
    detail?: string;
  }) => void;
}

export function AccessControlModal({
  documentId,
  documentTitle,
  canManage,
  onClose,
  onChanged,
  onToast,
}: AccessControlModalProps) {
  const [activeSection, setActiveSection] = useState<"ROSTER" | "BULK_ADD" | "LINKS">("ROSTER");
  const [participants, setParticipants] = useState<DocumentParticipantRecord[]>([]);
  const [directoryUsers, setDirectoryUsers] = useState<DirectoryUserRecord[]>([]);
  const [shareLinks, setShareLinks] = useState<
    Array<{
      id: string;
      role: Role;
      expiresAt: string | null;
      revokedAt: string | null;
      createdAt: string;
    }>
  >([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Bulk assign selection & filters
  const [search, setSearch] = useState("");
  const [filterMode, setFilterMode] = useState<"ALL" | "EVALUATORS" | "PUBLISHERS" | EvaluatorArea>(
    "ALL"
  );
  const [selectedEmails, setSelectedEmails] = useState<Set<string>>(new Set());
  const [bulkAssigning, setBulkAssigning] = useState(false);

  // Share link creator
  const [shareLinkRole, setShareLinkRole] = useState<"EDITOR" | "COMMENTER" | "VIEWER">("COMMENTER");
  const [generatedShareUrl, setGeneratedShareUrl] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    if (!canManage) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [partRes, dirRes, linksRes] = await Promise.all([
        apiClient.listParticipants(documentId),
        apiClient.listDirectoryUsers().catch(() => ({ users: [] })),
        apiClient.listShareLinks(documentId).catch(() => ({ shareLinks: [] })),
      ]);
      setParticipants(partRes.participants);
      setDirectoryUsers(dirRes.users);
      setShareLinks(linksRes.shareLinks);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load access roster");
    } finally {
      setLoading(false);
    }
  }, [documentId, canManage]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const assignedEmailSet = useMemo(
    () => new Set(participants.map((p) => p.email.toLowerCase())),
    [participants]
  );

  const areaCounts = useMemo(() => {
    const counts = { AREA_1: 0, AREA_2: 0, AREA_3: 0, AREA_4: 0, evaluators: 0 };
    for (const p of participants) {
      if (p.systemRole === "EVALUATOR") {
        counts.evaluators += 1;
        if (p.evaluatorArea) {
          counts[p.evaluatorArea] += 1;
        }
      }
    }
    return counts;
  }, [participants]);

  const unassignedDirectory = useMemo(() => {
    const q = search.trim().toLowerCase();
    return directoryUsers.filter((u) => {
      if (assignedEmailSet.has(u.email.toLowerCase())) return false;
      if (filterMode === "EVALUATORS" && u.systemRole !== "EVALUATOR") return false;
      if (filterMode === "PUBLISHERS" && u.systemRole !== "AUTHOR" && u.systemRole !== "EDITOR") {
        return false;
      }
      if (
        (filterMode === "AREA_1" ||
          filterMode === "AREA_2" ||
          filterMode === "AREA_3" ||
          filterMode === "AREA_4") &&
        u.evaluatorArea !== filterMode
      ) {
        return false;
      }
      if (!q) return true;
      const areaMeta = getEvaluatorAreaMeta(u.evaluatorArea);
      return (
        u.fullName.toLowerCase().includes(q) ||
        u.email.toLowerCase().includes(q) ||
        SYSTEM_ROLE_LABELS[u.systemRole].toLowerCase().includes(q) ||
        (areaMeta ? areaMeta.fullLabel.toLowerCase().includes(q) : false)
      );
    });
  }, [directoryUsers, assignedEmailSet, search, filterMode]);

  const toggleSelectEmail = (email: string) => {
    setSelectedEmails((prev) => {
      const next = new Set(prev);
      if (next.has(email)) next.delete(email);
      else next.add(email);
      return next;
    });
  };

  const handleBulkAssign = async () => {
    if (selectedEmails.size === 0) return;
    setBulkAssigning(true);
    setError(null);
    try {
      const assignments = Array.from(selectedEmails).map((email) => {
        const match = directoryUsers.find((u) => u.email === email);
        const defRole = match ? defaultDocumentRoleForSystemRole(match.systemRole) : "COMMENTER";
        return { email, role: defRole === "OWNER" ? ("EDITOR" as Role) : defRole };
      });
      const res = await apiClient.bulkAssignParticipants(documentId, assignments);
      setParticipants(res.participants);
      setSelectedEmails(new Set());
      setActiveSection("ROSTER");
      onChanged?.();
      onToast?.({
        tone: "success",
        title: `Assigned ${res.assignedCount} user${res.assignedCount === 1 ? "" : "s"} to learning resource`,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bulk assignment failed");
    } finally {
      setBulkAssigning(false);
    }
  };

  const handleRoleUpdate = async (target: DocumentParticipantRecord, nextRole: Role) => {
    setBusyId(target.userId);
    setError(null);
    try {
      const res = await apiClient.inviteParticipant(documentId, target.email, nextRole);
      setParticipants(res.participants);
      onChanged?.();
      onToast?.({ tone: "success", title: `Updated ${target.fullName} to ${nextRole}` });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update role");
    } finally {
      setBusyId(null);
    }
  };

  const handleRemoveParticipant = async (target: DocumentParticipantRecord) => {
    setBusyId(target.userId);
    setError(null);
    try {
      const res = await apiClient.removeParticipant(documentId, target.userId);
      setParticipants(res.participants);
      onChanged?.();
      onToast?.({ tone: "info", title: `Removed ${target.fullName}'s access` });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove participant");
    } finally {
      setBusyId(null);
    }
  };

  const activeShareLinks = useMemo(
    () => shareLinks.filter((l) => !l.revokedAt),
    [shareLinks]
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-xs">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-slate-900">
              Access Control &amp; Assigned Roster
            </h2>
            <p className="mt-0.5 truncate text-xs text-slate-500">{documentTitle}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close access modal"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {!canManage ? (
          <div className="p-6 text-xs text-slate-600">
            Document access is strictly ACL-enforced. Only the learning resource Owner or a System
            Administrator can view the full assigned roster, assign reviewers, or manage share
            links.
          </div>
        ) : (
          <>
            {/* Evaluator Coverage Summary Strip */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/80 px-6 py-2.5">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="font-bold text-slate-800">
                  {participants.length} Assigned ({areaCounts.evaluators} Evaluators)
                </span>
                {EVALUATOR_AREA_LIST.map((area) => (
                  <span
                    key={area.code}
                    className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold"
                    style={{
                      backgroundColor: area.badgeBg,
                      borderColor: area.badgeBorder,
                      color: area.badgeText,
                    }}
                    title={area.fullLabel}
                  >
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: area.accentHex }}
                    />
                    {area.compactCode}: {areaCounts[area.code]}
                  </span>
                ))}
              </div>
            </div>

            {/* Navigation Tabs */}
            <div className="flex border-b border-slate-200 px-6 pt-2 text-xs font-semibold">
              <button
                type="button"
                onClick={() => setActiveSection("ROSTER")}
                className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 transition ${
                  activeSection === "ROSTER"
                    ? "border-[#0f294a] text-[#0f294a]"
                    : "border-transparent text-slate-500 hover:text-slate-800"
                }`}
              >
                <Users className="h-3.5 w-3.5" />
                Assigned Roster ({participants.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveSection("BULK_ADD")}
                className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 transition ${
                  activeSection === "BULK_ADD"
                    ? "border-[#0f294a] text-[#0f294a]"
                    : "border-transparent text-slate-500 hover:text-slate-800"
                }`}
              >
                <UserPlus className="h-3.5 w-3.5" />
                Assign Personnel ({Math.max(0, directoryUsers.length - participants.length)} available)
              </button>
              <button
                type="button"
                onClick={() => setActiveSection("LINKS")}
                className={`inline-flex items-center gap-1.5 border-b-2 px-3 py-2 transition ${
                  activeSection === "LINKS"
                    ? "border-[#0f294a] text-[#0f294a]"
                    : "border-transparent text-slate-500 hover:text-slate-800"
                }`}
              >
                <Link2 className="h-3.5 w-3.5" />
                Share Links ({activeShareLinks.length})
              </button>
            </div>

            {error && (
              <div className="mx-6 mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
                {error}
              </div>
            )}

            {/* Tab Content */}
            <div className="flex-1 overflow-y-auto px-6 py-4">
              {/* ==================== TAB 1: PERSISTENT ASSIGNED ROSTER ==================== */}
              {activeSection === "ROSTER" && (
                <div className="space-y-2">
                  {loading ? (
                    <div className="py-10 text-center text-xs text-slate-500">
                      Loading assigned personnel…
                    </div>
                  ) : participants.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-200 p-8 text-center text-xs text-slate-500">
                      No personnel assigned yet. Switch to <strong>Assign Personnel</strong> to add
                      Evaluators, Authors, or Editors.
                    </div>
                  ) : (
                    participants.map((p) => {
                      const areaMeta = getEvaluatorAreaMeta(p.evaluatorArea);
                      const isBusy = busyId === p.userId;
                      return (
                        <div
                          key={p.userId}
                          data-testid={`assigned-row-${p.email}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-3.5 py-2.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-bold text-slate-900">{p.fullName}</span>
                              <span
                                className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${getRoleBadgeClass(p.systemRole)}`}
                              >
                                {SYSTEM_ROLE_LABELS[p.systemRole]}
                              </span>
                              {areaMeta && (
                                <span
                                  className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold"
                                  style={{
                                    backgroundColor: areaMeta.badgeBg,
                                    borderColor: areaMeta.badgeBorder,
                                    color: areaMeta.badgeText,
                                  }}
                                >
                                  <span
                                    className="h-1.5 w-1.5 rounded-full"
                                    style={{ backgroundColor: areaMeta.accentHex }}
                                  />
                                  {areaMeta.shortLabel} · {areaMeta.name}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 text-[11px] text-slate-500">{p.email}</div>
                          </div>

                          <div className="flex items-center gap-1.5">
                            {p.isOwner ? (
                              <span className="rounded-lg bg-slate-100 px-2.5 py-1 font-mono text-[10px] font-bold text-slate-700">
                                OWNER
                              </span>
                            ) : (
                              <>
                                <select
                                  id={`doc-role-${p.userId}`}
                                  name={`doc-role-${p.userId}`}
                                  aria-label={`Document role for ${p.fullName}`}
                                  disabled={isBusy}
                                  value={p.role}
                                  onChange={(e) =>
                                    void handleRoleUpdate(p, e.target.value as Role)
                                  }
                                  className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-semibold text-slate-700 outline-none focus:border-[#0f294a]"
                                >
                                  <option value="COMMENTER">COMMENTER</option>
                                  <option value="EDITOR">EDITOR</option>
                                  <option value="VIEWER">VIEWER</option>
                                  <option value="OWNER">OWNER</option>
                                </select>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleRemoveParticipant(p)}
                                  title={`Remove ${p.fullName} from this PDF`}
                                  className="inline-flex items-center justify-center rounded-lg border border-slate-200 p-1.5 text-slate-400 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-40"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              )}

              {/* ==================== TAB 2: BULK ASSIGN PERSONNEL ==================== */}
              {activeSection === "BULK_ADD" && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative min-w-[200px] flex-1">
                      <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                      <input
                        id="lrqas-assign-search"
                        name="assignSearch"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search unassigned evaluators, authors, editors…"
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-xs outline-none focus:border-[#0f294a] focus:bg-white"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedEmails((prev) => {
                          const next = new Set(prev);
                          for (const u of unassignedDirectory) next.add(u.email);
                          return next;
                        });
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      Select Visible ({unassignedDirectory.length})
                    </button>
                  </div>

                  {/* Quick Filter Chips */}
                  <div className="flex flex-wrap items-center gap-1">
                    {(
                      [
                        { id: "ALL", label: "All Unassigned" },
                        { id: "EVALUATORS", label: "All Evaluators" },
                        { id: "AREA_1", label: "A1 · Curriculum" },
                        { id: "AREA_2", label: "A2 · Content" },
                        { id: "AREA_3", label: "A3 · Lesson Design" },
                        { id: "AREA_4", label: "A4 · Language" },
                        { id: "PUBLISHERS", label: "Authors & Editors" },
                      ] as const
                    ).map((f) => (
                      <button
                        type="button"
                        key={f.id}
                        onClick={() => setFilterMode(f.id)}
                        className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold transition ${
                          filterMode === f.id
                            ? "bg-[#0f294a] text-white"
                            : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>

                  {/* Unassigned Checklist */}
                  <div className="max-h-72 space-y-1.5 overflow-y-auto pr-1">
                    {unassignedDirectory.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                        All matching active LRQAS personnel are already assigned to this PDF.
                      </div>
                    ) : (
                      unassignedDirectory.map((u) => {
                        const checked = selectedEmails.has(u.email);
                        const areaMeta = getEvaluatorAreaMeta(u.evaluatorArea);
                        return (
                          <button
                            type="button"
                            key={u.id}
                            onClick={() => toggleSelectEmail(u.email)}
                            className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition ${
                              checked
                                ? "border-[#0f294a] bg-blue-50/40"
                                : "border-slate-200 bg-white hover:bg-slate-50"
                            }`}
                          >
                            <div className="flex items-center gap-2.5">
                              {checked ? (
                                <CheckSquare className="h-4 w-4 shrink-0 text-[#0f294a]" />
                              ) : (
                                <Square className="h-4 w-4 shrink-0 text-slate-300" />
                              )}
                              <div>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-xs font-semibold text-slate-900">
                                    {u.fullName}
                                  </span>
                                  <span
                                    className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${getRoleBadgeClass(u.systemRole)}`}
                                  >
                                    {SYSTEM_ROLE_LABELS[u.systemRole]}
                                  </span>
                                  {areaMeta && (
                                    <span
                                      className="inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-bold"
                                      style={{
                                        backgroundColor: areaMeta.badgeBg,
                                        borderColor: areaMeta.badgeBorder,
                                        color: areaMeta.badgeText,
                                      }}
                                    >
                                      <span
                                        className="h-1.5 w-1.5 rounded-full"
                                        style={{ backgroundColor: areaMeta.accentHex }}
                                      />
                                      {areaMeta.shortLabel} · {areaMeta.name}
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] text-slate-500">{u.email}</div>
                              </div>
                            </div>
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-600">
                              {defaultDocumentRoleForSystemRole(u.systemRole) === "OWNER"
                                ? "EDITOR"
                                : defaultDocumentRoleForSystemRole(u.systemRole)}
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>

                  {/* Sticky Assign Action Bar */}
                  <div className="flex items-center justify-between border-t border-slate-100 pt-3">
                    <span className="text-xs text-slate-500">
                      {selectedEmails.size} selected
                      {selectedEmails.size > 0 && (
                        <button
                          type="button"
                          onClick={() => setSelectedEmails(new Set())}
                          className="ml-2 text-blue-700 hover:underline"
                        >
                          Clear
                        </button>
                      )}
                    </span>
                    <button
                      type="button"
                      disabled={selectedEmails.size === 0 || bulkAssigning}
                      onClick={() => void handleBulkAssign()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#0f294a] px-4 py-2 text-xs font-semibold text-white hover:bg-[#173c6b] disabled:opacity-45"
                    >
                      <UserPlus className="h-3.5 w-3.5" />
                      {bulkAssigning
                        ? "Assigning…"
                        : `Assign Selected (${selectedEmails.size})`}
                    </button>
                  </div>
                </div>
              )}

              {/* ==================== TAB 3: REVOCABLE SHARE LINKS ==================== */}
              {activeSection === "LINKS" && (
                <div className="space-y-4">
                  <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
                    <div className="text-xs font-semibold text-slate-800">
                      Create Revocable Share Link (7-day expiry)
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        id="lrqas-share-link-role"
                        name="shareLinkRole"
                        aria-label="Share link role"
                        value={shareLinkRole}
                        onChange={(e) =>
                          setShareLinkRole(e.target.value as "EDITOR" | "COMMENTER" | "VIEWER")
                        }
                        className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
                      >
                        <option value="VIEWER">VIEWER (Read-only)</option>
                        <option value="COMMENTER">COMMENTER (Highlights &amp; Comments)</option>
                        <option value="EDITOR">EDITOR (Accept/Reject &amp; Revisions)</option>
                      </select>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            const created = await apiClient.createShareLink(
                              documentId,
                              shareLinkRole,
                              24 * 7
                            );
                            const fullUrl = `${window.location.origin}/share/${created.token}`;
                            setGeneratedShareUrl(fullUrl);
                            await navigator.clipboard.writeText(fullUrl).catch(() => {});
                            const linksRes = await apiClient.listShareLinks(documentId);
                            setShareLinks(linksRes.shareLinks);
                            onToast?.({
                              tone: "success",
                              title: `Revocable ${created.role} share link created & copied`,
                            });
                          } catch (err) {
                            setError(
                              err instanceof Error ? err.message : "Could not create share link"
                            );
                          }
                        }}
                        className="flex-1 rounded-lg bg-[#0f294a] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#173c6b]"
                      >
                        Generate Link
                      </button>
                    </div>
                    {generatedShareUrl && (
                      <div className="flex items-center gap-2 pt-1">
                        <input
                          id="lrqas-generated-share-url"
                          name="generatedShareUrl"
                          aria-label="Generated share URL"
                          readOnly
                          value={generatedShareUrl}
                          className="flex-1 rounded-lg border border-emerald-200 bg-white px-2.5 py-1.5 font-mono text-[11px] text-emerald-900"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard.writeText(generatedShareUrl);
                            onToast?.({ tone: "success", title: "Share link copied!" });
                          }}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                        >
                          <Check className="h-3.5 w-3.5" />
                          Copy
                        </button>
                      </div>
                    )}
                  </div>

                  {activeShareLinks.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                        Active Share Links ({activeShareLinks.length})
                      </div>
                      {activeShareLinks.map((link) => (
                        <div
                          key={link.id}
                          className="flex items-center justify-between rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs"
                        >
                          <div>
                            <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[10px] font-bold text-slate-700">
                              {link.role}
                            </span>
                            <span className="ml-2 text-[11px] text-slate-500">
                              Created {new Date(link.createdAt).toLocaleDateString()}
                              {link.expiresAt
                                ? ` · Expires ${new Date(link.expiresAt).toLocaleDateString()}`
                                : ""}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              await apiClient.revokeShareLink(documentId, link.id);
                              const linksRes = await apiClient.listShareLinks(documentId);
                              setShareLinks(linksRes.shareLinks);
                              onToast?.({ tone: "info", title: "Share link revoked" });
                            }}
                            className="rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100"
                          >
                            Revoke
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
