/**
 * Subida y eliminación de adjuntos en Supabase Storage.
 *
 * Convierte capturas base64 del formulario (cédula, video, firma) en objetos
 * en el bucket configurado. Soporta claves legacy JWT y nuevas `sb_secret_`.
 *
 * @see docs/BACKEND_SETUP.md — variables `SUPABASE_*`
 */
import type { FileCapture } from "@/shared/types/credito";
import https from "node:https";

interface UploadResult {
  url: string;
  path: string;
}

export interface SignedUploadTarget {
  signedUrl: string;
  publicUrl: string;
  path: string;
}

/**
 * Solicita a Supabase Storage una URL firmada de subida directa (PUT desde navegador).
 * Usa `node:https` con IPv4 estricto para evitar cuelgues en Node 18 / cPanel.
 */
export async function createSignedUploadUrl(
  field: string,
  fileName: string,
): Promise<SignedUploadTarget | null> {
  if (shouldSkipRemoteUpload()) return null;
  const config = getSupabaseConfig();
  if (!config) return null;

  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_") || `${field}.bin`;
  const objectPath = `leads/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${field}-${safeName}`;
  const signEndpoint = `${config.url}/storage/v1/object/upload/sign/${config.bucket}/${objectPath}`;

  const parsed = new URL(signEndpoint);
  const payload = Buffer.from("{}", "utf-8");

  const { status, bodyText } = await new Promise<{ status: number; bodyText: string }>(
    (resolve, reject) => {
      let settled = false;
      const doneResolve = (val: { status: number; bodyText: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const doneReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const req = https.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: `${parsed.pathname}${parsed.search}`,
          method: "POST",
          family: 4,
          agent: false,
          headers: {
            ...supabaseStorageHeaders(config.key, {
              "Content-Type": "application/json",
              "Content-Length": String(payload.byteLength),
              Connection: "close",
            }),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on("end", () => {
            doneResolve({
              status: res.statusCode ?? 500,
              bodyText: Buffer.concat(chunks).toString("utf-8"),
            });
          });
          res.on("error", (err) => doneReject(err instanceof Error ? err : new Error(String(err))));
        },
      );

      const timer = setTimeout(() => {
        try {
          req.destroy(new Error("Timeout solicitando URL firmada de subida"));
        } catch {}
        doneReject(new Error("Timeout solicitando URL firmada de subida"));
      }, 10_000);

      req.on("error", (err) => doneReject(err instanceof Error ? err : new Error(String(err))));
      req.write(payload);
      req.end();
    },
  );

  if (status < 200 || status >= 300) {
    console.error("[storage] createSignedUploadUrl failed", status, bodyText.slice(0, 200));
    return null;
  }

  const data = JSON.parse(bodyText) as { url?: string };
  if (!data.url) return null;

  const baseOrigin = config.url.replace(/\/$/, "");
  let signedUrl: string;
  if (data.url.startsWith("http")) {
    signedUrl = data.url;
  } else if (data.url.startsWith("/storage/v1")) {
    signedUrl = `${baseOrigin}${data.url}`;
  } else {
    signedUrl = `${baseOrigin}/storage/v1${data.url.startsWith("/") ? "" : "/"}${data.url}`;
  }

  const publicUrl = `${baseOrigin}/storage/v1/object/public/${config.bucket}/${objectPath}`;
  return { signedUrl, publicUrl, path: objectPath };
}

/** Límites en bytes */
export const UPLOAD_LIMITS = {
  image: 5 * 1024 * 1024,
  video: 15 * 1024 * 1024,
  signature: 2 * 1024 * 1024,
} as const;

/** Tiempo máximo por subida a Storage (evita colgar el envío del formulario). */
const STORAGE_UPLOAD_TIMEOUT_MS = 20_000;

function shouldSkipRemoteUpload(): boolean {
  return process.env.LEAD_ATTACHMENTS_INLINE === "true";
}

function getSupabaseConfig() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucket = process.env.SUPABASE_STORAGE_BUCKET ?? "lead-attachments";

  if (!url || !key) {
    return null;
  }

  return { url, key, bucket };
}

export { getSupabaseConfig };

/** Headers compatibles con claves legacy JWT (eyJ…) y nuevas secret keys (sb_secret_…). */
export function supabaseStorageHeaders(
  key: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  if (key.startsWith("sb_secret_")) {
    return { apikey: key, ...extra };
  }
  return {
    Authorization: `Bearer ${key}`,
    apikey: key,
    ...extra,
  };
}

function estimateBase64Bytes(dataUrl: string): number {
  const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] ?? "" : dataUrl;
  return Math.floor((base64.length * 3) / 4);
}

export async function uploadBase64File(
  base64Data: string,
  fileName: string,
  contentType: string,
): Promise<UploadResult | null> {
  const config = getSupabaseConfig();
  if (!config) {
    return null;
  }

  const size = estimateBase64Bytes(base64Data);
  const isVideo = contentType.startsWith("video/");
  const isImage = contentType.startsWith("image/");
  const limit = isVideo
    ? UPLOAD_LIMITS.video
    : isImage
      ? UPLOAD_LIMITS.image
      : UPLOAD_LIMITS.signature;

  if (size > limit) {
    throw new Error(
      `El archivo ${fileName} supera el límite de ${Math.round(limit / (1024 * 1024))} MB`,
    );
  }

  const base64Content = base64Data.includes(",")
    ? base64Data.split(",")[1]
    : base64Data;

  const buffer = Buffer.from(base64Content ?? "", "base64");
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const path = `leads/${Date.now()}-${safeName}`;

  const uploadUrl = `${config.url}/storage/v1/object/${config.bucket}/${path}`;

  try {
    const response = await fetch(uploadUrl, {
      method: "POST",
      headers: supabaseStorageHeaders(config.key, {
        "Content-Type": contentType,
        "x-upsert": "true",
      }),
      body: new Uint8Array(buffer) as unknown as BodyInit,
      signal: AbortSignal.timeout(STORAGE_UPLOAD_TIMEOUT_MS),
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.error("[storage] upload failed", response.status, detail);
      return null;
    }

    const publicUrl = `${config.url}/storage/v1/object/public/${config.bucket}/${path}`;
    return { url: publicUrl, path };
  } catch (error) {
    console.error("[storage] upload error", error instanceof Error ? error.message : error);
    return null;
  }
}

/** URL firmada para buckets privados (válida 1 hora). */
export async function createSignedStorageUrl(path: string): Promise<string | null> {
  const config = getSupabaseConfig();
  if (!config) return null;

  const response = await fetch(
    `${config.url}/storage/v1/object/sign/${config.bucket}/${path}`,
    {
      method: "POST",
      headers: supabaseStorageHeaders(config.key, {
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({ expiresIn: 3600 }),
    },
  );

  if (!response.ok) {
    console.error("[storage] sign failed", response.status);
    return null;
  }

  const data = (await response.json()) as { signedURL?: string };
  if (!data.signedURL) return null;

  return data.signedURL.startsWith("http")
    ? data.signedURL
    : `${config.url}${data.signedURL}`;
}

/** Descarga un objeto de Storage con la service role key (bucket privado). */
export async function downloadStorageObject(
  path: string,
): Promise<{ buffer: Buffer; contentType: string } | null> {
  const config = getSupabaseConfig();
  if (!config) return null;

  const encodedPath = path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");

  const response = await fetch(
    `${config.url}/storage/v1/object/${config.bucket}/${encodedPath}`,
    {
      headers: supabaseStorageHeaders(config.key),
    },
  );

  if (!response.ok) {
    console.error("[storage] download failed", response.status, path);
    return null;
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  return { buffer, contentType };
}

/** Elimina uno o más objetos del bucket de adjuntos. */
export async function deleteStorageObjects(paths: string[]): Promise<number> {
  const config = getSupabaseConfig();
  if (!config || paths.length === 0) return 0;

  const uniquePaths = Array.from(new Set(paths.filter(Boolean)));
  let deleted = 0;

  for (const objectPath of uniquePaths) {
    const encoded = objectPath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");

    const response = await fetch(`${config.url}/storage/v1/object/${config.bucket}/${encoded}`, {
      method: "DELETE",
      headers: supabaseStorageHeaders(config.key),
    });

    if (response.ok) deleted += 1;
  }

  return deleted;
}

function isFileCapture(value: unknown): value is FileCapture {
  return (
    typeof value === "object" &&
    value !== null &&
    "preview" in value &&
    typeof (value as FileCapture).preview === "string"
  );
}

function extractStoragePathFromPublicUrl(url: string): string | undefined {
  const config = getSupabaseConfig();
  const bucket = config?.bucket ?? "lead-attachments";
  const marker = `/storage/v1/object/public/${bucket}/`;
  const idx = url.indexOf(marker);
  if (idx === -1) return undefined;
  return decodeURIComponent(url.slice(idx + marker.length));
}

async function persistAttachment(
  field: string,
  dataUrl: string,
  fileName: string,
  mimeType: string,
  size: number,
  existingPath?: string,
): Promise<Record<string, unknown>> {
  if (!dataUrl.startsWith("data:")) {
    const isHttp = dataUrl.startsWith("http");
    const resolvedPath =
      existingPath || (isHttp ? extractStoragePathFromPublicUrl(dataUrl) : undefined);
    return {
      fileName,
      mimeType,
      size,
      url: isHttp ? dataUrl : undefined,
      ...(resolvedPath ? { path: resolvedPath } : {}),
      uploaded: isHttp,
    };
  }

  if (shouldSkipRemoteUpload()) {
    return {
      fileName,
      mimeType,
      size,
      uploaded: false,
      preview: dataUrl,
      note: "Adjunto guardado en la solicitud (modo inline)",
    };
  }

  let uploaded = await uploadBase64File(dataUrl, `${field}-${fileName}`, mimeType);
  if (!uploaded) {
    await new Promise((r) => setTimeout(r, 800));
    uploaded = await uploadBase64File(dataUrl, `${field}-${fileName}`, mimeType);
  }

  if (uploaded) {
    return {
      fileName,
      mimeType,
      size,
      url: uploaded.url,
      path: uploaded.path,
      uploaded: true,
    };
  }

  // Sin Storage o upload fallido: conservar preview solo para archivos muy livianos (< 80KB, ej. firma comprimida)
  // Para videos o fotos pesadas, evitar colapsar la columna JSON de PostgreSQL y los workers de cPanel
  const isTooHeavyForInline = size > 80_000 || mimeType.startsWith("video/");
  return {
    fileName,
    mimeType,
    size,
    uploaded: false,
    preview: !isTooHeavyForInline && dataUrl.startsWith("data:") ? dataUrl : undefined,
    note: isTooHeavyForInline
      ? "Archivo recibido por el cliente; omitido del JSON local para proteger la base de datos"
      : "No se pudo subir a Storage; disponible en preview",
  };
}

export async function processFileFields(
  datos: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const processed = { ...datos };
  const fileFields = ["cedulaFrontal", "cedulaReverso", "videoVerificacion", "firma"] as const;

  await Promise.all(
    fileFields.map(async (field) => {
      const value = processed[field];

      if (isFileCapture(value)) {
        const extra = value as FileCapture & { url?: string; path?: string };
        const sourceUrl =
          typeof extra.url === "string" && extra.url.startsWith("http")
            ? extra.url
            : value.preview;
        processed[field] = await persistAttachment(
          field,
          sourceUrl,
          value.fileName || field,
          value.mimeType || "application/octet-stream",
          value.size || estimateBase64Bytes(value.preview),
          typeof extra.path === "string" ? extra.path : undefined,
        );
        return;
      }

      if (typeof value === "string" && value.startsWith("http")) {
        const resolvedPath = extractStoragePathFromPublicUrl(value);
        processed[field] = {
          fileName: `${field}.png`,
          mimeType: "image/png",
          size: 0,
          url: value,
          ...(resolvedPath ? { path: resolvedPath } : {}),
          uploaded: true,
        };
        return;
      }

      if (typeof value === "string" && value.startsWith("data:")) {
        const match = value.match(/^data:([^;]+);base64,/);
        const contentType = match?.[1] ?? "application/octet-stream";
        const extension = contentType.split("/")[1]?.split("+")[0] ?? "bin";
        processed[field] = await persistAttachment(
          field,
          value,
          `${field}.${extension}`,
          contentType,
          estimateBase64Bytes(value),
        );
      }
    }),
  );

  return processed;
}
