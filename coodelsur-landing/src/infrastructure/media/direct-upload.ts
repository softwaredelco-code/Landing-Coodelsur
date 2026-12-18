"use client";

import type { FileCapture } from "@/shared/types/credito";

const ATTACHMENT_FIELDS = [
  "cedulaFrontal",
  "cedulaReverso",
  "videoVerificacion",
  "firma",
] as const;

/**
 * `fetch` con timeout usando AbortController estándar (100% compatible con
 * navegadores móviles, iOS Safari y WebViews que no soportan `AbortSignal.timeout`).
 */
export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function dataUrlToBlob(dataUrl: string): { blob: Blob; mimeType: string } {
  const commaIdx = dataUrl.indexOf(",");
  const header = commaIdx >= 0 ? dataUrl.slice(0, commaIdx) : "";
  const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
  const mimeMatch = header.match(/^data:([^;]+)/);
  const mimeType = mimeMatch?.[1] || "application/octet-stream";

  const binaryStr = atob(base64);
  const len = binaryStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  return { blob: new Blob([bytes], { type: mimeType }), mimeType };
}

interface PendingUpload {
  field: (typeof ATTACHMENT_FIELDS)[number];
  isStringField: boolean;
  fileName: string;
  mimeType: string;
  size: number;
  dataUrl: string;
  originalCapture?: FileCapture;
}

/**
 * Sube los adjuntos (`cedulaFrontal`, `cedulaReverso`, `videoVerificacion`, `firma`)
 * directamente desde el navegador del usuario hacia Supabase Storage usando URLs firmadas.
 *
 * Esto reduce el tamaño de `POST /api/leads` de varios MB a ~3 KB, evitando bloqueos
 * y cuelgues en celulares, redes móviles y servidores cPanel/ModSecurity.
 *
 * Si Storage no está disponible o falla un archivo puntual, conserva el `dataUrl`
 * original como respaldo transparente.
 */
export async function uploadAttachmentsDirectly<T extends Record<string, unknown>>(
  data: T,
): Promise<T> {
  const pending: PendingUpload[] = [];

  for (const field of ATTACHMENT_FIELDS) {
    const val = data[field];
    if (!val) continue;

    if (typeof val === "string" && val.startsWith("data:")) {
      const mimeMatch = val.match(/^data:([^;]+)/);
      const mimeType = mimeMatch?.[1] || "image/png";
      const ext = mimeType.split("/")[1]?.split("+")[0] || "png";
      const approxSize = Math.floor(((val.length - (val.indexOf(",") + 1)) * 3) / 4);
      pending.push({
        field,
        isStringField: true,
        fileName: `${field}.${ext}`,
        mimeType,
        size: approxSize,
        dataUrl: val,
      });
      continue;
    }

    if (typeof val === "object" && val !== null && "preview" in val) {
      const cap = val as FileCapture & { url?: string };
      if (typeof cap.preview === "string" && cap.preview.startsWith("data:")) {
        const mimeType =
          cap.mimeType || cap.preview.match(/^data:([^;]+)/)?.[1] || "application/octet-stream";
        const approxSize =
          cap.size || Math.floor(((cap.preview.length - (cap.preview.indexOf(",") + 1)) * 3) / 4);
        pending.push({
          field,
          isStringField: false,
          fileName: cap.fileName || `${field}.bin`,
          mimeType,
          size: approxSize,
          dataUrl: cap.preview,
          originalCapture: cap,
        });
      }
    }
  }

  if (pending.length === 0) return data;

  let signedMap: Record<
    string,
    { signedUrl: string; publicUrl: string; path: string } | null
  > = {};

  try {
    const signRes = await fetchWithTimeout(
      "/api/leads/upload-url",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          files: pending.map((p) => ({
            field: p.field,
            fileName: p.fileName,
            mimeType: p.mimeType,
            size: p.size,
          })),
        }),
      },
      15_000,
    );

    if (!signRes.ok) {
      return data;
    }

    const signJson = (await signRes.json()) as {
      uploads?: Record<string, { signedUrl: string; publicUrl: string; path: string } | null>;
    };
    signedMap = signJson.uploads ?? {};
  } catch (err) {
    console.warn("[direct-upload] No se pudieron obtener URLs firmadas; usando envío directo:", err);
    return data;
  }

  const nextData: Record<string, unknown> = { ...data };

  await Promise.all(
    pending.map(async (item) => {
      const target = signedMap[item.field];
      if (!target?.signedUrl || !target.publicUrl) return;

      try {
        const { blob, mimeType } = dataUrlToBlob(item.dataUrl);
        const putRes = await fetchWithTimeout(
          target.signedUrl,
          {
            method: "PUT",
            headers: {
              "Content-Type": item.mimeType || mimeType,
              "x-upsert": "true",
            },
            body: blob,
          },
          30_000,
        );

        if (!putRes.ok) {
          console.warn(`[direct-upload] Falló PUT ${item.field}: HTTP ${putRes.status}`);
          return;
        }

        if (item.isStringField) {
          nextData[item.field] = target.publicUrl;
        } else {
          nextData[item.field] = {
            ...(item.originalCapture ?? {}),
            fileName: item.fileName,
            mimeType: item.mimeType,
            size: blob.size || item.size,
            preview: target.publicUrl,
            url: target.publicUrl,
            path: target.path,
            uploaded: true,
          };
        }
      } catch (uploadErr) {
        console.warn(`[direct-upload] Error subiendo ${item.field}:`, uploadErr);
      }
    }),
  );

  return nextData as T;
}
