import { NextResponse } from "next/server";
import { createSignedUploadUrl, UPLOAD_LIMITS } from "@/infrastructure/storage/upload";
import { isLeadAttachmentField } from "@/domain/lead/attachments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RequestedFile {
  field: string;
  fileName?: string;
  mimeType?: string;
  size?: number;
}

/**
 * Emite URLs firmadas de Supabase Storage para que el navegador (celular o PC)
 * suba las fotos, el video y la firma directamente a Storage sin enviar varios MB
 * en el JSON de POST /api/leads a través de cPanel.
 */
export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      files?: RequestedFile[];
    };

    const files = Array.isArray(body.files) ? body.files.slice(0, 6) : [];
    if (files.length === 0) {
      return NextResponse.json({ error: "Lista de archivos requerida" }, { status: 400 });
    }

    const uploads: Record<
      string,
      { signedUrl: string; publicUrl: string; path: string } | null
    > = {};

    await Promise.all(
      files.map(async (item) => {
        if (!item || typeof item.field !== "string" || !isLeadAttachmentField(item.field)) {
          return;
        }
        const size = typeof item.size === "number" && Number.isFinite(item.size) ? item.size : 0;
        const mime = typeof item.mimeType === "string" ? item.mimeType : "application/octet-stream";
        const limit = mime.startsWith("video/")
          ? UPLOAD_LIMITS.video
          : mime.startsWith("image/")
            ? UPLOAD_LIMITS.image
            : UPLOAD_LIMITS.signature;

        if (size > limit) {
          uploads[item.field] = null;
          return;
        }

        const safeFileName =
          typeof item.fileName === "string" && item.fileName.trim()
            ? item.fileName.trim()
            : `${item.field}.bin`;

        try {
          uploads[item.field] = await createSignedUploadUrl(item.field, safeFileName);
        } catch (err) {
          console.warn(`[POST /api/leads/upload-url] fallo firmando ${item.field}:`, err);
          uploads[item.field] = null;
        }
      }),
    );

    return NextResponse.json({ uploads });
  } catch (error) {
    console.error("[POST /api/leads/upload-url]", error);
    return NextResponse.json(
      { error: "No se pudieron preparar las URLs de carga" },
      { status: 500 },
    );
  }
}
