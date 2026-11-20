"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ShieldCheck } from "lucide-react";
import { apiClient } from "@/lib/api-client";

export default function RedeemShareLinkPage() {
  const params = useParams<{ token: string }>();
  const router = useRouter();
  const [status, setStatus] = useState<"REDEEMING" | "NEED_LOGIN" | "ERROR">("REDEEMING");
  const [message, setMessage] = useState("Verifying revocable share link…");

  useEffect(() => {
    let cancelled = false;
    async function redeem() {
      try {
        const res = await apiClient.redeemShareLink(params.token);
        if (!cancelled) {
          router.replace(`/documents/${res.documentId}`);
        }
      } catch (err) {
        if (cancelled) return;
        const code = (err as { status?: number }).status;
        if (code === 401) {
          setStatus("NEED_LOGIN");
          setMessage("Please sign in first to redeem this private document share link.");
        } else {
          setStatus("ERROR");
          setMessage(err instanceof Error ? err.message : "Share link is invalid or revoked.");
        }
      }
    }
    void redeem();
    return () => {
      cancelled = true;
    };
  }, [params.token, router]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#eef1f5] p-6">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-lg">
        <ShieldCheck className="mx-auto mb-3 h-8 w-8 text-blue-600" />
        <h1 className="text-base font-bold text-slate-900">LRQAS — Private Learning Resource Link</h1>
        <p className="mt-2 text-xs text-slate-600">{message}</p>
        {status !== "REDEEMING" && (
          <Link
            href="/"
            className="mt-5 inline-flex items-center justify-center rounded-lg bg-[#0f294a] px-4 py-2 text-xs font-semibold text-white hover:bg-[#173c6b]"
          >
            {status === "NEED_LOGIN" ? "Go to LRQAS Sign In" : "Return to Workspace"}
          </Link>
        )}
      </div>
    </div>
  );
}
