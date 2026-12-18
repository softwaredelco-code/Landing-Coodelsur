/**
 * API Route para el Cruce Automatizado de Reportes DataCrédito con IA.
 * Soporta streaming Server-Sent Events (SSE) y respuesta JSON directa.
 * Coodelsur SAS
 */

import {
  buildCoodelsurTemplateExcelBuffer,
  normalizeCedula,
  processCruceData,
} from "@/application/datacredito/cruce-service";
import { LeadExportRecord } from "@/application/lead/export-leads-excel";
import { fetchLeadsForExport } from "@/application/lead/fetch-leads-for-export";
import { CruceStreamMessage, DataCreditoExtracted } from "@/domain/datacredito/types";
import { adminUnauthorizedResponse, isAdminRequest } from "@/infrastructure/auth/require-admin";
import {
  extractDataCreditoFromPdf,
  extractDataCreditoFromPreExtracted,
} from "@/infrastructure/datacredito/gemini-extractor";
import { File as NodeFile } from "node:buffer";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";

const CHUNK_ROOT_DIR = path.join(os.tmpdir(), "coodelsur-dc-chunks");
const UPLOAD_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_CHUNKS = 500;
const MAX_CHUNK_CHARS = 75000;

interface CruceJsonBody {
  mode?: string;
  uploadId?: string;
  chunkIndex?: number;
  totalChunks?: number;
  data?: string;
  filename?: string;
  pdfText?: string;
  pdfImages?: string[];
  pdfBase64?: string;
  apiKey?: string;
  pdfPassword?: string;
  extractedPdfs?: Array<{ extracted: DataCreditoExtracted; filename: string }>;
  excelBase64?: string;
  leadIds?: string | string[];
}

async function cleanupStaleChunkDirs(): Promise<void> {
  try {
    const entries = await fs.readdir(CHUNK_ROOT_DIR, { withFileTypes: true });
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(CHUNK_ROOT_DIR, entry.name);
      try {
        const stat = await fs.stat(fullPath);
        if (stat.mtimeMs < cutoff) {
          await fs.rm(fullPath, { recursive: true, force: true });
        }
      } catch {
        // ignore per-entry cleanup errors
      }
    }
  } catch {
    // ignore if directory does not exist yet
  }
}

// Polyfill seguro de File en Node.js 18
if (typeof globalThis.File === "undefined" && typeof NodeFile !== "undefined") {
  (globalThis as unknown as { File: typeof NodeFile }).File = NodeFile;
}

interface UploadedFileLike {
  name: string;
  size?: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

function isUploadedFile(entry: unknown): entry is UploadedFileLike {
  if (!entry || typeof entry !== "object") return false;
  if (typeof File !== "undefined" && entry instanceof File) return true;
  const item = entry as { name?: unknown; arrayBuffer?: unknown };
  return typeof item.name === "string" && typeof item.arrayBuffer === "function";
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300; // Hasta 5 minutos para procesamiento de lotes grandes

function generateCruceFilename(): string {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat("es-CO", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const getPart = (type: string) => parts.find((p) => p.type === type)?.value || "";
  const year = getPart("year");
  const month = getPart("month");
  const day = getPart("day");
  const hour = getPart("hour");
  const minute = getPart("minute");
  const second = getPart("second");
  return `cruce-datacredito-coodelsur-${year}-${month}-${day}_${hour}-${minute}-${second}.xlsx`;
}

/**
 * Cuando el usuario no selecciona solicitantes manualmente, busca en la base de datos
 * directamente por los números de cédula extraídos de los PDFs (o del nombre del archivo).
 */
async function findLeadsByExtractedPdfs(
  extractedList: Array<{ extracted?: DataCreditoExtracted; filename: string }>,
): Promise<LeadExportRecord[]> {
  const targetCedulas = new Set<string>();
  for (const item of extractedList) {
    const fromDoc = normalizeCedula(item.extracted?.documento_identidad);
    if (fromDoc) targetCedulas.add(fromDoc);

    const officialFromName = item.filename.match(/Informe(?:PN)?[-_]?0*(\d{6,12})/i)?.[1];
    if (officialFromName) {
      const normOfficial = normalizeCedula(officialFromName);
      if (normOfficial) targetCedulas.add(normOfficial);
    } else {
      const anyDigits = item.filename.match(/\d{6,12}/)?.[0];
      if (anyDigits) {
        const normAny = normalizeCedula(anyDigits);
        if (normAny) targetCedulas.add(normAny);
      }
    }
  }

  const cedulaList = Array.from(targetCedulas);
  if (cedulaList.length === 0) return [];

  const matchedByCedula = new Map<string, LeadExportRecord>();

  await Promise.all(
    cedulaList.map(async (ced) => {
      try {
        const results = await fetchLeadsForExport({ q: ced, take: 25 });
        for (const lead of results) {
          const leadCed = normalizeCedula(lead.cedula);
          if (leadCed && targetCedulas.has(leadCed) && !matchedByCedula.has(leadCed)) {
            matchedByCedula.set(leadCed, lead);
          }
        }
      } catch {
        // ignore individual lookup errors
      }
    }),
  );

  // Preservar el orden de los PDFs cargados
  const ordered: LeadExportRecord[] = [];
  for (const ced of cedulaList) {
    const found = matchedByCedula.get(ced);
    if (found) ordered.push(found);
  }
  return ordered;
}

export async function POST(request: Request) {
  if (!isAdminRequest(request)) {
    return adminUnauthorizedResponse();
  }

  try {
    const contentType = (request.headers.get("content-type") || "").toLowerCase();

    // ─── VÍA PRINCIPAL: JSON PURO (Evita bug de request.formData() / Undici v5 en Node.js 18 cPanel) ───
    if (contentType.includes("application/json")) {
      let body = (await request.json()) as CruceJsonBody;

      // Recepción por fragmentos (≤ 45 KB por petición) para sortear el bloqueo de Apache + Phusion Passenger
      // / ModSecurity en cuerpos POST JSON superiores a ~128 KB.
      if (body.mode === "chunk-put") {
        const uploadId = typeof body.uploadId === "string" ? body.uploadId.trim() : "";
        const chunkIndex = typeof body.chunkIndex === "number" ? body.chunkIndex : -1;
        const totalChunks = typeof body.totalChunks === "number" ? body.totalChunks : 0;
        const data = typeof body.data === "string" ? body.data : null;

        if (
          !UPLOAD_ID_RE.test(uploadId) ||
          !Number.isInteger(chunkIndex) ||
          !Number.isInteger(totalChunks) ||
          totalChunks < 1 ||
          totalChunks > MAX_CHUNKS ||
          chunkIndex < 0 ||
          chunkIndex >= totalChunks ||
          data === null ||
          data.length > MAX_CHUNK_CHARS
        ) {
          return NextResponse.json({ error: "Fragmento de carga inválido." }, { status: 400 });
        }

        if (chunkIndex === 0) {
          void cleanupStaleChunkDirs();
        }

        const uploadDir = path.join(CHUNK_ROOT_DIR, uploadId);
        await fs.mkdir(uploadDir, { recursive: true });
        const partPath = path.join(uploadDir, `${String(chunkIndex).padStart(5, "0")}.part`);
        await fs.writeFile(partPath, data, "utf-8");

        return NextResponse.json({ ok: true, chunkIndex });
      }

      if (body.mode === "chunk-exec") {
        const uploadId = typeof body.uploadId === "string" ? body.uploadId.trim() : "";
        const totalChunks = typeof body.totalChunks === "number" ? body.totalChunks : 0;

        if (
          !UPLOAD_ID_RE.test(uploadId) ||
          !Number.isInteger(totalChunks) ||
          totalChunks < 1 ||
          totalChunks > MAX_CHUNKS
        ) {
          return NextResponse.json(
            { error: "Identificador de carga fragmentada inválido." },
            { status: 400 },
          );
        }

        const uploadDir = path.join(CHUNK_ROOT_DIR, uploadId);
        try {
          const parts: string[] = [];
          for (let i = 0; i < totalChunks; i++) {
            const partPath = path.join(uploadDir, `${String(i).padStart(5, "0")}.part`);
            parts.push(await fs.readFile(partPath, "utf-8"));
          }
          body = JSON.parse(parts.join("")) as CruceJsonBody;
        } catch {
          return NextResponse.json(
            { error: "No se pudieron ensamblar los fragmentos del archivo en el servidor." },
            { status: 400 },
          );
        } finally {
          await fs.rm(uploadDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      const apiKey = body.apiKey?.trim() || undefined;
      const pdfPassword = body.pdfPassword?.trim() || undefined;

      if (body.mode === "extract-single") {
        const filenameField = body.filename || "reporte.pdf";
        if (typeof body.pdfText === "string" || Array.isArray(body.pdfImages)) {
          const extracted = await extractDataCreditoFromPreExtracted(filenameField, {
            text: typeof body.pdfText === "string" ? body.pdfText : "",
            imagesBase64: Array.isArray(body.pdfImages) ? body.pdfImages : undefined,
            openaiApiKey: apiKey,
          });
          return NextResponse.json({
            extracted,
            filename: filenameField,
          });
        }

        if (typeof body.pdfBase64 === "string" && body.pdfBase64.trim()) {
          const rawB64 = body.pdfBase64.includes(",")
            ? body.pdfBase64.split(",")[1] || ""
            : body.pdfBase64;
          const bytes = new Uint8Array(Buffer.from(rawB64, "base64"));
          const extracted = await extractDataCreditoFromPdf(bytes, filenameField, {
            openaiApiKey: apiKey,
            pdfPassword,
          });
          return NextResponse.json({
            extracted,
            filename: filenameField,
          });
        }

        return NextResponse.json(
          { error: "No se recibieron datos del PDF para analizar." },
          { status: 400 },
        );
      }

      // Cruce final por JSON
      const preExtracted = Array.isArray(body.extractedPdfs) ? body.extractedPdfs : [];
      if (preExtracted.length === 0) {
        return NextResponse.json(
          { error: "No se recibieron reportes extraídos para el cruce." },
          { status: 400 },
        );
      }

      let excelBuffer: Uint8Array;
      if (typeof body.excelBase64 === "string" && body.excelBase64.trim()) {
        const rawB64 = body.excelBase64.includes(",")
          ? body.excelBase64.split(",")[1] || ""
          : body.excelBase64;
        excelBuffer = new Uint8Array(Buffer.from(rawB64, "base64"));
      } else {
        let targetLeads: LeadExportRecord[] = [];
        const rawIds = Array.isArray(body.leadIds)
          ? body.leadIds
          : typeof body.leadIds === "string"
            ? body.leadIds.split(",")
            : [];
        const ids = rawIds.map((id) => String(id).trim()).filter(Boolean);

        if (ids.length > 0) {
          targetLeads = await fetchLeadsForExport({ ids });
        }
        if (targetLeads.length === 0) {
          // Búsqueda quirúrgica por número de cédula de cada PDF cargado
          targetLeads = await findLeadsByExtractedPdfs(preExtracted);
        }
        excelBuffer = buildCoodelsurTemplateExcelBuffer(targetLeads);
      }

      const cruce = processCruceData(excelBuffer, preExtracted);
      const downloadFilename = generateCruceFilename();

      return NextResponse.json({
        kpis: cruce.kpis,
        records: cruce.records,
        excelBase64: Buffer.from(cruce.excelBuffer).toString("base64"),
        downloadFilename,
      });
    }

    // ─── VÍA LEGACY: MULTIPART FORMDATA ───
    const formData = await request.formData();

    const rawExcel = formData.get("excel");
    const excelFile = isUploadedFile(rawExcel) ? rawExcel : null;
    const leadIdsRaw = formData.get("leadIds") as string | null;
    const apiKey = (formData.get("apiKey") as string | null) || undefined;
    const pdfPassword = (formData.get("pdfPassword") as string | null) || undefined;
    const mode = (formData.get("mode") as string | null) || undefined;
    const extractedPdfsJson = (formData.get("extractedPdfsJson") as string | null) || undefined;
    const isStream = formData.get("stream") !== "false";

    // Recoger todos los archivos PDF enviados
    const pdfFiles: UploadedFileLike[] = [];
    const allEntries = formData.getAll("pdfs");
    for (const entry of allEntries) {
      if (isUploadedFile(entry) && entry.name.toLowerCase().endsWith(".pdf")) {
        pdfFiles.push(entry);
      }
    }

    // Modo extracción individual por archivo (óptimo para cPanel: procesa 1 PDF por petición JSON sin SSE buffering ni saturar 512MB RAM)
    if (mode === "extract-single") {
      const pdfText = formData.get("pdfText");
      const pdfImagesJson = formData.get("pdfImagesJson");
      const filenameField = (formData.get("filename") as string | null) || "reporte.pdf";

      // Si el navegador ya extrajo el texto o las imágenes JPEG del PDF (0 MB de RAM de unpdf en cPanel)
      if (typeof pdfText === "string" || typeof pdfImagesJson === "string") {
        let imagesBase64: string[] | undefined;
        if (typeof pdfImagesJson === "string" && pdfImagesJson.trim()) {
          try {
            const parsedImgs = JSON.parse(pdfImagesJson) as string[];
            if (Array.isArray(parsedImgs)) imagesBase64 = parsedImgs;
          } catch {
            // ignore invalid images JSON
          }
        }
        const extracted = await extractDataCreditoFromPreExtracted(filenameField, {
          text: typeof pdfText === "string" ? pdfText : "",
          imagesBase64,
          openaiApiKey: apiKey,
        });
        return NextResponse.json({
          extracted,
          filename: filenameField,
        });
      }

      if (pdfFiles.length === 0) {
        return NextResponse.json(
          { error: "No se adjuntó archivo PDF válido para analizar." },
          { status: 400 },
        );
      }
      const pdf = pdfFiles[0];
      const bytes = new Uint8Array(await pdf.arrayBuffer());
      const extracted = await extractDataCreditoFromPdf(bytes, pdf.name, {
        openaiApiKey: apiKey,
        pdfPassword,
      });
      return NextResponse.json({
        extracted,
        filename: pdf.name,
      });
    }

    let preExtractedPdfs: Array<{ extracted: DataCreditoExtracted; filename: string }> | null = null;
    if (extractedPdfsJson) {
      try {
        const parsed = JSON.parse(extractedPdfsJson) as Array<{
          extracted: DataCreditoExtracted;
          filename: string;
        }>;
        if (Array.isArray(parsed) && parsed.length > 0) {
          preExtractedPdfs = parsed;
        }
      } catch {
        return NextResponse.json(
          { error: "Datos de extracción previa inválidos." },
          { status: 400 },
        );
      }
    }

    if (!preExtractedPdfs && pdfFiles.length === 0) {
      return NextResponse.json(
        { error: "No se adjuntaron archivos PDF de DataCrédito válidos." },
        { status: 400 },
      );
    }

    // 1. Obtener o generar el Excel base de solicitudes
    let excelBuffer: Uint8Array;
    let leadsSourceDescription = "Archivo Excel adjunto";

    if (excelFile && (typeof excelFile.size === "number" ? excelFile.size > 0 : true)) {
      const arrayBuf = await excelFile.arrayBuffer();
      excelBuffer = new Uint8Array(arrayBuf);
    } else {
      // Buscar solicitudes en la base de datos de Coodelsur
      let targetLeads: LeadExportRecord[] = [];

      if (leadIdsRaw && leadIdsRaw.trim()) {
        const ids = leadIdsRaw
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
        if (ids.length > 0) {
          targetLeads = await fetchLeadsForExport({ ids });
        }
      }

      if (targetLeads.length === 0 && preExtractedPdfs && preExtractedPdfs.length > 0) {
        targetLeads = await findLeadsByExtractedPdfs(preExtractedPdfs);
      }

      if (targetLeads.length === 0 && pdfFiles.length > 0) {
        targetLeads = await findLeadsByExtractedPdfs(
          pdfFiles.map((f) => ({ filename: f.name })),
        );
      }

      leadsSourceDescription =
        targetLeads.length > 0
          ? `${targetLeads.length} solicitud(es) encontrada(s) en Coodelsur`
          : `Búsqueda directa por cédula de los PDFs en Coodelsur`;
      excelBuffer = buildCoodelsurTemplateExcelBuffer(targetLeads);
    }

    // Si ya vienen los PDFs pre-extraídos (cruce rápido JSON) o si no se pide stream
    if (preExtractedPdfs || !isStream) {
      const extractedPdfs: Array<{ extracted: DataCreditoExtracted; filename: string }> =
        preExtractedPdfs ? [...preExtractedPdfs] : [];

      if (!preExtractedPdfs) {
        for (const pdf of pdfFiles) {
          const bytes = new Uint8Array(await pdf.arrayBuffer());
          const extracted = await extractDataCreditoFromPdf(bytes, pdf.name, {
            openaiApiKey: apiKey,
            pdfPassword,
          });
          extractedPdfs.push({ extracted, filename: pdf.name });
        }
        if (!excelFile && (!leadIdsRaw || !leadIdsRaw.trim())) {
          const autoLeads = await findLeadsByExtractedPdfs(extractedPdfs);
          excelBuffer = buildCoodelsurTemplateExcelBuffer(autoLeads);
        }
      }

      const cruce = processCruceData(excelBuffer, extractedPdfs);
      const downloadFilename = generateCruceFilename();

      return NextResponse.json({
        kpis: cruce.kpis,
        records: cruce.records,
        excelBase64: Buffer.from(cruce.excelBuffer).toString("base64"),
        downloadFilename,
      });
    }

    // Modo Streaming SSE en tiempo real
    const encoder = new TextEncoder();

    const stream = new ReadableStream({
      async start(controller) {
        const send = (msg: CruceStreamMessage) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(msg)}\n\n`));
          } catch {
            // El cliente pudo cerrar la conexión
          }
        };

        try {
          // Flush inicial de 2KB para desbordar y omitir buffering de Apache/LiteSpeed/Nginx en cPanel
          controller.enqueue(encoder.encode(`: ${" ".repeat(2048)}\n\n`));

          send({
            type: "start",
            total: pdfFiles.length,
            message: `Iniciando análisis de ${pdfFiles.length} reporte(s) DataCrédito...`,
          });

          const extractedPdfs: Array<{ extracted: DataCreditoExtracted; filename: string }> = [];

          for (let i = 0; i < pdfFiles.length; i++) {
            const pdf = pdfFiles[i];
            const currentIdx = i + 1;

            send({
              type: "progress",
              current: currentIdx,
              total: pdfFiles.length,
              filename: pdf.name,
              message: `Analizando [${currentIdx}/${pdfFiles.length}]: ${pdf.name}...`,
            });

            try {
              const bytes = new Uint8Array(await pdf.arrayBuffer());
              const extracted = await extractDataCreditoFromPdf(bytes, pdf.name, {
                openaiApiKey: apiKey,
                pdfPassword,
                onProgress: (stepMsg) => {
                  send({
                    type: "log",
                    message: `[${currentIdx}/${pdfFiles.length}] ${stepMsg}`,
                  });
                },
              });

              extractedPdfs.push({ extracted, filename: pdf.name });

              send({
                type: "log",
                message: `[OK] ${pdf.name} -> C.C. ${extracted.documento_identidad} | ${extracted.nombre_titular} | Score: ${extracted.puntaje} (${extracted.nivel_riesgo})`,
              });
            } catch (fileErr) {
              const errMsg = fileErr instanceof Error ? fileErr.message : "Error desconocido";
              send({
                type: "log",
                message: `[AVISO] Error procesando ${pdf.name}: ${errMsg}`,
              });
            }
          }

          if (!excelFile && (!leadIdsRaw || !leadIdsRaw.trim()) && extractedPdfs.length > 0) {
            const autoLeads = await findLeadsByExtractedPdfs(extractedPdfs);
            excelBuffer = buildCoodelsurTemplateExcelBuffer(autoLeads);
            leadsSourceDescription = `${autoLeads.length} solicitud(es) encontrada(s) por cédula en Coodelsur`;
          }

          send({
            type: "log",
            message: `Cruzando información con ${leadsSourceDescription}...`,
          });

          const cruce = processCruceData(excelBuffer, extractedPdfs);
          const downloadFilename = generateCruceFilename();

          send({
            type: "done",
            kpis: cruce.kpis,
            records: cruce.records,
            excelBase64: Buffer.from(cruce.excelBuffer).toString("base64"),
            downloadFilename,
            message: `Cruce completado con éxito. ${cruce.kpis.coincidencias} coincidencias encontradas (${cruce.kpis.tasaCoincidencia}%).`,
          });

          controller.close();
        } catch (fatalErr) {
          const errMsg = fatalErr instanceof Error ? fatalErr.message : "Error fatal en el cruce";
          send({
            type: "error",
            error: errMsg,
          });
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (err) {
    console.error("[POST /api/admin/datacredito/cruce]", err);
    const message = err instanceof Error ? err.message : "Error procesando cruce de DataCrédito";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
