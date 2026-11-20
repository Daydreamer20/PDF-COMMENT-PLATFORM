import { StudioClient } from "@/components/StudioClient";

export default async function DocumentStudioPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <StudioClient documentId={id} />;
}
