import type {
  AnonymityPolicy,
  EvaluatorArea,
  PrivacyMode,
  ProjectedActorProfile,
  RevisionSummary,
  Role,
  SystemRole,
} from "@pdf-collab/shared-types";

declare global {
  interface Window {
    __LRQAS_CONFIG__?: { apiUrl?: string };
  }
}

export function getApiBaseUrl(): string {
  if (typeof window !== "undefined") {
    const runtimeUrl = window.__LRQAS_CONFIG__?.apiUrl?.trim();
    if (runtimeUrl) return runtimeUrl.replace(/\/+$/, "");
  }
  const buildUrl = process.env.NEXT_PUBLIC_API_URL?.trim();
  if (buildUrl) return buildUrl.replace(/\/+$/, "");
  return "http://127.0.0.1:4000";
}

const SESSION_STORAGE_KEY = "lrqas_tab_session_token";

export function getTabSessionToken(): string | null {
  if (typeof window === "undefined") return null;
  return window.sessionStorage.getItem(SESSION_STORAGE_KEY);
}

export function setTabSessionToken(token: string | null): void {
  if (typeof window === "undefined") return;
  if (token) {
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, token);
  } else {
    window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
  }
}

export function buildAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const token = getTabSessionToken();
  if (token) {
    headers["x-session-token"] = token;
  }
  return headers;
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const isFormData = typeof FormData !== "undefined" && init.body instanceof FormData;
  const headers = buildAuthHeaders(
    isFormData ? undefined : { "Content-Type": "application/json" }
  );

  const res = await fetch(`${getApiBaseUrl()}${path}`, {
    ...init,
    credentials: "include",
    headers: {
      ...headers,
      ...(init.headers as Record<string, string> | undefined),
    },
  });

  if (!res.ok) {
    let payload: Record<string, unknown> = {};
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      // non-json error
    }
    const err = new Error(
      String(payload.message ?? payload.error ?? `Request failed (${res.status})`)
    ) as Error & { status?: number; payload?: Record<string, unknown> };
    err.status = res.status;
    err.payload = payload;
    throw err;
  }

  return (await res.json()) as T;
}

export interface UserSummary {
  id: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
  systemRole: SystemRole;
  evaluatorArea: EvaluatorArea | null;
  isActive: boolean;
  mustChangePassword: boolean;
  defaultPrivacyMode: PrivacyMode;
}

export interface ManagedUserRecord {
  id: string;
  email: string;
  fullName: string;
  systemRole: SystemRole;
  evaluatorArea: EvaluatorArea | null;
  isActive: boolean;
  mustChangePassword: boolean;
  defaultPrivacyMode: PrivacyMode;
  createdAt: string;
}

export interface DirectoryUserRecord {
  id: string;
  email: string;
  fullName: string;
  systemRole: SystemRole;
  evaluatorArea: EvaluatorArea | null;
}

export interface DocumentAssignedStats {
  total: number;
  evaluators: number;
  AREA_1: number;
  AREA_2: number;
  AREA_3: number;
  AREA_4: number;
}

export interface DocumentParticipantRecord {
  userId: string;
  actorId: string;
  email: string;
  fullName: string;
  systemRole: SystemRole;
  evaluatorArea: EvaluatorArea | null;
  role: Role;
  privacyMode: PrivacyMode;
  isOwner: boolean;
  assignedAt: string;
}

export interface DocumentListItem {
  id: string;
  title: string;
  activeRevisionId: string | null;
  anonymityPolicy: AnonymityPolicy;
  currentCommitSeq: number;
  updatedAt: string;
  createdAt: string;
  role: Role;
  privacyMode: PrivacyMode;
  actorId: string | null;
  assignedStats?: DocumentAssignedStats;
}

export interface DocumentDetailResponse {
  document: {
    id: string;
    title: string;
    activeRevisionId: string;
    anonymityPolicy: AnonymityPolicy;
    currentCommitSeq: number;
    status: "PROCESSING" | "READY" | "FAILED";
    pageCount: number;
    pageDimensions: Array<{ width: number; height: number }>;
    byteSize: number;
  };
  revisions: RevisionSummary[];
  me: {
    actorId: string;
    role: Role;
    systemRole: SystemRole;
    evaluatorArea: EvaluatorArea | null;
    privacyMode: PrivacyMode;
    assignedColor: string;
    disambiguator: string | null;
    fullName: string;
  };
  directory: ProjectedActorProfile[];
}

export const apiClient = {
  getMe: () => requestJson<{ user: UserSummary }>("/api/v1/auth/me"),

  login: async (email: string, password: string) => {
    const res = await requestJson<{ sessionToken: string; user: UserSummary }>(
      "/api/v1/auth/login",
      { method: "POST", body: JSON.stringify({ email, password }) }
    );
    setTabSessionToken(res.sessionToken);
    return res;
  },

  changePassword: (currentPassword: string, newPassword: string) =>
    requestJson<{ ok: boolean }>("/api/v1/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    }),

  logout: async () => {
    setTabSessionToken(null);
    await requestJson<{ ok: boolean }>("/api/v1/auth/logout", { method: "POST", body: "{}" });
  },

  // System Admin user management
  adminListUsers: () => requestJson<{ users: ManagedUserRecord[] }>("/api/v1/admin/users"),

  adminCreateUser: (input: {
    email: string;
    fullName: string;
    password: string;
    systemRole: SystemRole;
    evaluatorArea?: EvaluatorArea | null;
    defaultPrivacyMode?: PrivacyMode;
    mustChangePassword?: boolean;
  }) =>
    requestJson<{ user: ManagedUserRecord }>("/api/v1/admin/users", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  adminUpdateUser: (
    userId: string,
    input: {
      fullName?: string;
      systemRole?: SystemRole;
      evaluatorArea?: EvaluatorArea | null;
      isActive?: boolean;
      defaultPrivacyMode?: PrivacyMode;
      temporaryPassword?: string;
    }
  ) =>
    requestJson<{ user: ManagedUserRecord }>(`/api/v1/admin/users/${userId}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),

  adminDeleteUser: (userId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/admin/users/${userId}`, {
      method: "DELETE",
    }),

  // Active personnel directory (for assigning reviewers to learning resources)
  listDirectoryUsers: () =>
    requestJson<{ users: DirectoryUserRecord[] }>("/api/v1/directory/users"),

  // Learning Resource documents
  listDocuments: () => requestJson<{ documents: DocumentListItem[] }>("/api/v1/documents"),

  uploadDocument: async (file: File) => {
    const form = new FormData();
    form.append("file", file, file.name);
    return requestJson<{ id: string; title: string; activeRevisionId: string; pageCount?: number }>(
      "/api/v1/documents",
      { method: "POST", body: form }
    );
  },

  getDocument: (docId: string) =>
    requestJson<DocumentDetailResponse>(`/api/v1/documents/${docId}`),

  getWsTicket: (docId: string) =>
    requestJson<{
      ticket: string;
      wsUrl: string;
      expiresInSeconds: number;
      selfProfile: ProjectedActorProfile;
    }>(`/api/v1/documents/${docId}/ws-ticket`, { method: "POST", body: "{}" }),

  updateMyPrivacy: (docId: string, privacyMode: PrivacyMode, alsoUpdateDefault = false) =>
    requestJson<{ privacyMode: PrivacyMode; projectedProfile: ProjectedActorProfile }>(
      `/api/v1/documents/${docId}/me/privacy`,
      { method: "PATCH", body: JSON.stringify({ privacyMode, alsoUpdateDefault }) }
    ),

  updateAnonymityPolicy: (docId: string, anonymityPolicy: AnonymityPolicy) =>
    requestJson<{ anonymityPolicy: AnonymityPolicy; directory: ProjectedActorProfile[] }>(
      `/api/v1/documents/${docId}/anonymity-policy`,
      { method: "PATCH", body: JSON.stringify({ anonymityPolicy }) }
    ),

  listParticipants: (docId: string) =>
    requestJson<{ participants: DocumentParticipantRecord[] }>(
      `/api/v1/documents/${docId}/participants`
    ),

  inviteParticipant: (docId: string, email: string, role?: Role) =>
    requestJson<{
      directory: ProjectedActorProfile[];
      participants: DocumentParticipantRecord[];
    }>(`/api/v1/documents/${docId}/participants`, {
      method: "POST",
      body: JSON.stringify({ email, role }),
    }),

  bulkAssignParticipants: (docId: string, assignments: Array<{ email: string; role?: Role }>) =>
    requestJson<{
      assignedCount: number;
      skippedEmails: string[];
      directory: ProjectedActorProfile[];
      participants: DocumentParticipantRecord[];
    }>(`/api/v1/documents/${docId}/participants/bulk`, {
      method: "POST",
      body: JSON.stringify({ assignments }),
    }),

  removeParticipant: (docId: string, userId: string) =>
    requestJson<{
      ok: boolean;
      directory: ProjectedActorProfile[];
      participants: DocumentParticipantRecord[];
    }>(`/api/v1/documents/${docId}/participants/${userId}`, {
      method: "DELETE",
    }),

  createShareLink: (docId: string, role: "VIEWER" | "COMMENTER" | "EDITOR", expiresInHours?: number) =>
    requestJson<{ id: string; token: string; role: Role; expiresAt: string | null }>(
      `/api/v1/documents/${docId}/share-links`,
      { method: "POST", body: JSON.stringify({ role, expiresInHours }) }
    ),

  listShareLinks: (docId: string) =>
    requestJson<{
      shareLinks: Array<{
        id: string;
        role: Role;
        expiresAt: string | null;
        revokedAt: string | null;
        createdAt: string;
      }>;
    }>(`/api/v1/documents/${docId}/share-links`),

  revokeShareLink: (docId: string, linkId: string) =>
    requestJson<{ ok: boolean }>(`/api/v1/documents/${docId}/share-links/${linkId}`, {
      method: "DELETE",
    }),

  redeemShareLink: (token: string) =>
    requestJson<{ documentId: string; role: Role }>(
      `/api/v1/share-links/${encodeURIComponent(token)}/redeem`,
      { method: "POST", body: "{}" }
    ),

  getRevisionStatus: (docId: string, revId: string) =>
    requestJson<{
      revisionId: string;
      revisionNumber: number;
      status: "PROCESSING" | "READY" | "FAILED";
      isPublished: boolean;
      changedPages: number[];
      releaseNote: string | null;
      pageCount: number;
      pageDimensions: Array<{ width: number; height: number }>;
      byteSize: number;
    }>(`/api/v1/documents/${docId}/revisions/${revId}/status`),

  listRevisions: (docId: string) =>
    requestJson<{ revisions: RevisionSummary[] }>(`/api/v1/documents/${docId}/revisions`),

  uploadRevision: async (
    docId: string,
    input: {
      file: File;
      mode: "full" | "pages";
      targetPages?: string;
      releaseNote?: string;
    }
  ) => {
    const form = new FormData();
    form.append("mode", input.mode);
    if (input.targetPages) form.append("targetPages", input.targetPages);
    if (input.releaseNote) form.append("releaseNote", input.releaseNote);
    form.append("file", input.file, input.file.name);
    return requestJson<{ revision: RevisionSummary }>(`/api/v1/documents/${docId}/revisions`, {
      method: "POST",
      body: form,
    });
  },

  publishRevision: (docId: string, revId: string) =>
    requestJson<{ revision: RevisionSummary }>(
      `/api/v1/documents/${docId}/revisions/${revId}/publish`,
      { method: "POST", body: "{}" }
    ),

  acceptSuggestion: (docId: string, suggestionId: string, expectedVersion?: number) =>
    requestJson<{
      accepted: { id: string; status: string; commitSeq: number; version: number };
      supersededIds: string[];
    }>(`/api/v1/documents/${docId}/suggestions/${suggestionId}/accept`, {
      method: "POST",
      body: JSON.stringify({ expectedVersion }),
    }),

  rejectSuggestion: (docId: string, suggestionId: string) =>
    requestJson<{ id: string; status: string; version: number }>(
      `/api/v1/documents/${docId}/suggestions/${suggestionId}/reject`,
      { method: "POST", body: "{}" }
    ),

  getAuditLogs: (docId: string) =>
    requestJson<{
      anonymityPolicy: AnonymityPolicy;
      logs: Array<{
        id: number;
        actorId: string | null;
        realUserId: string | null;
        action: string;
        metadata: Record<string, unknown>;
        createdAt: string;
      }>;
    }>(`/api/v1/documents/${docId}/audit-logs`),

  getPdfStreamUrl: (docId: string, revId: string) =>
    `${getApiBaseUrl()}/api/v1/documents/${docId}/revisions/${revId}/file`,

  downloadExport: async (docId: string, mode: "annotated" | "flattened") => {
    const res = await fetch(`${getApiBaseUrl()}/api/v1/documents/${docId}/export?mode=${mode}`, {
      credentials: "include",
      headers: buildAuthHeaders(),
    });
    if (!res.ok) throw new Error("Export failed");
    const blob = await res.blob();
    const disposition = res.headers.get("Content-Disposition") ?? "";
    const match = disposition.match(/filename="([^"]+)"/);
    const filename = match?.[1] ?? `learning_resource_${mode}.pdf`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
};
