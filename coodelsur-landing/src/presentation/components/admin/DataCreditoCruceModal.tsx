"use client";

import {
  analyzeVector,
  CruceItemResult,
  CruceKPIs,
  CruceLogEvent,
  DataCreditoExtracted,
  formatMoney,
} from "@/domain/datacredito/types";
import { Button } from "@/presentation/components/ui/Button";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

function getTimestampedFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `cruce-datacredito-coodelsur-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}.xlsx`;
}

const DIRECT_JSON_MAX_CHARS = 60000;
const CHUNK_SIZE_CHARS = 45000;

function createUploadId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Envía JSON a `/api/admin/datacredito/cruce`.
 * Si supera 60 KB, lo fragmenta en peticiones de 45 KB (`chunk-put` + `chunk-exec`)
 * para evitar bloqueos de Apache + Phusion Passenger / ModSecurity en POSTs > 128 KB.
 */
async function postCruceJson(
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<Response> {
  const serialized = JSON.stringify(payload);

  if (serialized.length <= DIRECT_JSON_MAX_CHARS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch("/api/admin/datacredito/cruce", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: serialized,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  const uploadId = createUploadId();
  const totalChunks = Math.ceil(serialized.length / CHUNK_SIZE_CHARS);

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const data = serialized.slice(
      chunkIndex * CHUNK_SIZE_CHARS,
      (chunkIndex + 1) * CHUNK_SIZE_CHARS,
    );
    const chunkController = new AbortController();
    const chunkTimer = setTimeout(() => chunkController.abort(), 15000);
    let chunkRes: Response;
    try {
      chunkRes = await fetch("/api/admin/datacredito/cruce", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "chunk-put",
          uploadId,
          chunkIndex,
          totalChunks,
          data,
        }),
        signal: chunkController.signal,
      });
    } finally {
      clearTimeout(chunkTimer);
    }

    if (!chunkRes.ok) {
      return chunkRes;
    }
  }

  const execController = new AbortController();
  const execTimer = setTimeout(() => execController.abort(), timeoutMs);
  try {
    return await fetch("/api/admin/datacredito/cruce", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "chunk-exec",
        uploadId,
        totalChunks,
      }),
      signal: execController.signal,
    });
  } finally {
    clearTimeout(execTimer);
  }
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, i + chunkSize)),
    );
  }
  return btoa(binary);
}

const BROWSER_VECTOR_LEGEND: ReadonlyArray<{ sym: string; r: number; g: number; b: number }> = [
  { sym: "N", r: 0, g: 158, b: 60 },
  { sym: "1", r: 153, g: 191, b: 19 },
  { sym: "2", r: 227, g: 216, b: 40 },
  { sym: "3", r: 252, g: 218, b: 10 },
  { sym: "4", r: 251, g: 141, b: 0 },
  { sym: "5", r: 242, g: 46, b: 130 },
  { sym: "6", r: 248, g: 6, b: 42 },
  { sym: "D", r: 0, g: 62, b: 122 },
  { sym: "C", r: 125, g: 32, b: 115 },
];

function detectMidecisorVectorInBrowser(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
): string | null {
  if (w < 300 || h < 400) return null;
  const y = Math.round(h * (835 / 1280));
  const dy1 = Math.max(2, Math.round(h * (7 / 1280)));
  const dy2 = Math.max(3, Math.round(h * (9 / 1280)));
  const dx = Math.max(1, Math.round(w * (3 / 890)));

  const symbols: string[] = [];
  for (let i = 0; i < 12; i++) {
    const cx = Math.round(w * ((157 + i * 53.82) / 890));
    let r = 0;
    let g = 0;
    let b = 0;
    let n = 0;
    for (const dy of [-dy2, -dy1, dy1, dy2]) {
      const py = y + dy;
      if (py < 0 || py >= h) continue;
      for (const ox of [-dx, 0, dx]) {
        const px = cx + ox;
        if (px < 0 || px >= w) continue;
        const idx = (py * w + px) * 4;
        r += rgba[idx];
        g += rgba[idx + 1];
        b += rgba[idx + 2];
        n++;
      }
    }
    if (n === 0) return null;
    const avgR = r / n;
    const avgG = g / n;
    const avgB = b / n;

    let bestSym: string | null = null;
    let bestDist = Infinity;
    for (const c of BROWSER_VECTOR_LEGEND) {
      const dist = (avgR - c.r) ** 2 + (avgG - c.g) ** 2 + (avgB - c.b) ** 2;
      if (dist < bestDist) {
        bestDist = dist;
        bestSym = c.sym;
      }
    }
    if (!bestSym || bestDist > 6500) return null;
    symbols.push(bestSym);
  }
  return symbols.length === 12 ? symbols.join("") : null;
}

/**
 * Desencripta y extrae el texto (o renderiza páginas escaneadas a JPEG con HTML5 Canvas)
 * directamente en el navegador del usuario. Así el servidor cPanel (límite 512MB RAM)
 * no tiene que cargar `unpdf`/`pdfjs-dist` (1.7MB) ni decodificar binarios PDF en Node 18.
 */
async function extractPdfInBrowser(
  file: File,
  userPassword?: string,
  extraCedulas: string[] = [],
): Promise<{ text: string; imagesBase64: string[] }> {
  // Desactivar temporalmente DecompressionStream para que pdfjs dentro de unpdf
  // decodifique FlateStream sincrónicamente sin fallar con "Dependent image isn't ready yet"
  const savedDecompressionStream = (globalThis as Record<string, unknown>).DecompressionStream;
  try {
    delete (globalThis as Record<string, unknown>).DecompressionStream;
  } catch {
    (globalThis as Record<string, unknown>).DecompressionStream = undefined;
  }

  const { extractImages, extractText, getDocumentProxy } = await import("unpdf");
  const buffer = new Uint8Array(await file.arrayBuffer());

  const cleanName = file.name.replace(/\.[^/.]+$/, "");
  const matches = cleanName.match(/\d{6,12}/g) || [];
  const candidateSet = new Set<string>();
  if (userPassword && userPassword.trim()) {
    candidateSet.add(userPassword.trim());
  }
  candidateSet.add("");
  for (const m of matches) {
    candidateSet.add(m);
    const noZero = m.replace(/^0+/, "");
    if (noZero) candidateSet.add(noZero);
  }
  for (const ced of extraCedulas) {
    const digits = (ced || "").replace(/\D/g, "");
    if (digits.length >= 5) {
      candidateSet.add(digits);
      candidateSet.add(digits.padStart(11, "0"));
    }
  }

  const candidates = Array.from(candidateSet);
  let doc: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;
  let lastErr: unknown = null;

  for (const pwd of candidates) {
    try {
      doc = await getDocumentProxy(buffer.slice(), pwd ? { password: pwd } : undefined);
      break;
    } catch (err) {
      lastErr = err;
    }
  }

  if (!doc) {
    if (savedDecompressionStream !== undefined) {
      (globalThis as Record<string, unknown>).DecompressionStream = savedDecompressionStream;
    }
    throw new Error(
      `No se pudo abrir "${file.name}". Verifica la contraseña del PDF (${(lastErr as Error)?.message || "protegido con clave"}).`,
    );
  }

  try {
    const res = await extractText(doc, { mergePages: true });
    const text = (typeof res.text === "string" ? res.text : String(res.text || "")).trim();

    if (text.length >= 50) {
      return { text, imagesBase64: [] };
    }

    // Si es un PDF escaneado (sin capa de texto), extraer/renderizar hasta 6 páginas en HTML5 Canvas a JPEG
    const imagesBase64: string[] = [];
    let detectedVectorHint = "";
    const maxPages = Math.min(doc.numPages, 6);
    const MAX_DIM = 1200;

    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      try {
        let addedPageImage = false;

        // 1. Intentar extraer la imagen incrustada directamente y escalarla en Canvas
        try {
          const rawImages = await extractImages(doc, pageNum);
          if (rawImages && rawImages.length > 0) {
            const img = rawImages.reduce(
              (best, cur) => (cur.width * cur.height > best.width * best.height ? cur : best),
              rawImages[0],
            );
            const srcW = img.width;
            const srcH = img.height;
            const rgbaClamped = new Uint8ClampedArray(srcW * srcH * 4);
            const srcData = img.data;
            const ch = img.channels;

            if (ch === 4) {
              rgbaClamped.set(srcData.subarray(0, srcW * srcH * 4));
            } else if (ch === 3) {
              for (let p = 0, s = 0, d = 0; p < srcW * srcH; p++, s += 3, d += 4) {
                rgbaClamped[d] = srcData[s];
                rgbaClamped[d + 1] = srcData[s + 1];
                rgbaClamped[d + 2] = srcData[s + 2];
                rgbaClamped[d + 3] = 255;
              }
            } else {
              for (let p = 0, d = 0; p < srcW * srcH; p++, d += 4) {
                const g = srcData[p];
                rgbaClamped[d] = g;
                rgbaClamped[d + 1] = g;
                rgbaClamped[d + 2] = g;
                rgbaClamped[d + 3] = 255;
              }
            }

            if (pageNum === 3 && !detectedVectorHint) {
              const v = detectMidecisorVectorInBrowser(rgbaClamped, srcW, srcH);
              if (v) detectedVectorHint = `[VECTOR_PAGINA_3: ${v}]`;
            }

            const srcCanvas = document.createElement("canvas");
            srcCanvas.width = srcW;
            srcCanvas.height = srcH;
            const srcCtx = srcCanvas.getContext("2d");
            if (srcCtx) {
              srcCtx.putImageData(new ImageData(rgbaClamped, srcW, srcH), 0, 0);
              const scale = Math.min(1, MAX_DIM / Math.max(srcW, srcH, 1));
              const dstW = Math.max(1, Math.round(srcW * scale));
              const dstH = Math.max(1, Math.round(srcH * scale));
              const dstCanvas = document.createElement("canvas");
              dstCanvas.width = dstW;
              dstCanvas.height = dstH;
              const dstCtx = dstCanvas.getContext("2d");
              if (dstCtx) {
                dstCtx.drawImage(srcCanvas, 0, 0, dstW, dstH);
                const dataUrl = dstCanvas.toDataURL("image/jpeg", 0.72);
                const b64 = dataUrl.replace(/^data:image\/jpeg;base64,/, "");
                if (b64) {
                  imagesBase64.push(b64);
                  addedPageImage = true;
                }
              }
            }
          }
        } catch {
          // Respaldo: renderizar página completa abajo
        }

        // 2. Respaldo: renderizar la página con page.render()
        if (!addedPageImage) {
          const page = await doc.getPage(pageNum);
          const baseViewport = page.getViewport({ scale: 1 });
          const scale = Math.min(1.5, MAX_DIM / Math.max(baseViewport.width, baseViewport.height, 1));
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.round(viewport.width));
          canvas.height = Math.max(1, Math.round(viewport.height));
          const ctx = canvas.getContext("2d");
          if (ctx) {
            await page.render({
              canvasContext: ctx as unknown as CanvasRenderingContext2D,
              viewport,
            }).promise;
            if (pageNum === 3 && !detectedVectorHint) {
              try {
                const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                const v = detectMidecisorVectorInBrowser(imgData.data, canvas.width, canvas.height);
                if (v) detectedVectorHint = `[VECTOR_PAGINA_3: ${v}]`;
              } catch {
                // ignore
              }
            }
            const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
            const b64 = dataUrl.replace(/^data:image\/jpeg;base64,/, "");
            if (b64) imagesBase64.push(b64);
          }
        }
      } catch (renderErr) {
        console.warn(`[extractPdfInBrowser] Advertencia renderizando página ${pageNum}:`, renderErr);
      }
    }

    return { text: detectedVectorHint ? `${text} ${detectedVectorHint}`.trim() : text, imagesBase64 };
  } finally {
    if (savedDecompressionStream !== undefined) {
      (globalThis as Record<string, unknown>).DecompressionStream = savedDecompressionStream;
    }
    try {
      await doc.cleanup();
      await doc.destroy();
    } catch {
      // ignore cleanup errors
    }
  }
}

export interface LeadSummaryItem {
  id: string;
  nombre: string;
  cedula: string;
  telefono: string;
  capitalSolicitado?: number | null;
  tipoCredito?: string;
  estado?: string;
}

interface DataCreditoCruceModalProps {
  isOpen: boolean;
  onClose: () => void;
  selectedLeadIds?: string[];
  selectedAllInScope?: boolean;
  appliedFilters?: {
    q?: string;
    estado?: string;
    origen?: string;
    mes?: string;
  };
  availableLeads?: LeadSummaryItem[];
}

type TabFiltro = "todos" | "coincidencias" | "sin_reporte" | "no_en_formulario";

export function DataCreditoCruceModal({
  isOpen,
  onClose,
  selectedLeadIds = [],
  selectedAllInScope = false,
  appliedFilters,
  availableLeads = [],
}: DataCreditoCruceModalProps) {
  // Modo de origen de solicitudes: 'coodelsur' (solicitudes del sistema) o 'excel' (archivo externo)
  const [sourceMode, setSourceMode] = useState<"coodelsur" | "excel">("coodelsur");
  const [selectedPersonIds, setSelectedPersonIds] = useState<string[]>([]);
  const [personSearchQuery, setPersonSearchQuery] = useState("");
  const [remoteSearchResults, setRemoteSearchResults] = useState<LeadSummaryItem[]>([]);
  const [isSearchingRemote, setIsSearchingRemote] = useState(false);

  // Estado de archivos
  const [excelFile, setExcelFile] = useState<File | null>(null);
  const [pdfFiles, setPdfFiles] = useState<File[]>([]);

  // Configuración opcional
  const [openaiApiKey, setOpenaiApiKey] = useState("");
  const [pdfPassword, setPdfPassword] = useState("");
  const [showConfig, setShowConfig] = useState(false);

  // Estados del proceso
  const [step, setStep] = useState<"upload" | "processing" | "results">("upload");
  const [progressPercent, setProgressPercent] = useState(0);
  const [currentFileMsg, setCurrentFileMsg] = useState("");
  const [logs, setLogs] = useState<CruceLogEvent[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Resultados
  const [kpis, setKpis] = useState<CruceKPIs | null>(null);
  const [records, setRecords] = useState<CruceItemResult[]>([]);
  const [excelBase64, setExcelBase64] = useState<string | null>(null);
  const [downloadFilename, setDownloadFilename] = useState("");

  // Filtros en la vista de resultados
  const [activeTab, setActiveTab] = useState<TabFiltro>("todos");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedRecordForDetail, setSelectedRecordForDetail] = useState<CruceItemResult | null>(null);

  // Referencias para auto-scroll de la consola
  const logTerminalRef = useRef<HTMLDivElement>(null);

  // Cache de datos de personas seleccionadas (persiste siempre y nunca borra personas)
  const [selectedPersonsCache, setSelectedPersonsCache] = useState<Record<string, LeadSummaryItem>>({});
  const wasOpenRef = useRef(false);

  // Búsqueda en vivo en TODAS las solicitudes del sistema (por nombre o cédula)
  useEffect(() => {
    const rawQuery = personSearchQuery.trim();
    const isNumeric = /^[\d.\-\s]+$/.test(rawQuery);
    const effectiveQuery = isNumeric ? rawQuery.replace(/\D/g, "").replace(/^0+/, "") : rawQuery;

    if (!effectiveQuery || effectiveQuery.length < 2) {
      setRemoteSearchResults([]);
      setIsSearchingRemote(false);
      return;
    }

    const abortController = new AbortController();
    setIsSearchingRemote(true);

    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/admin/leads?q=${encodeURIComponent(effectiveQuery)}&take=80`,
          {
            cache: "no-store",
            signal: abortController.signal,
          },
        );
        if (!res.ok) throw new Error("Search failed");
        const data = (await res.json()) as { leads?: LeadSummaryItem[] };
        if (!abortController.signal.aborted) {
          const fetched = Array.isArray(data.leads) ? data.leads : [];
          setRemoteSearchResults(fetched);
        }
      } catch (err) {
        if ((err as Error)?.name !== "AbortError") {
          console.warn("[DataCreditoCruceModal] Error buscando solicitudes remotas:", err);
        }
      } finally {
        if (!abortController.signal.aborted) {
          setIsSearchingRemote(false);
        }
      }
    }, 200);

    return () => {
      clearTimeout(timer);
      abortController.abort();
    };
  }, [personSearchQuery]);

  // Sincronizar selección de personas al abrir el modal fusionando sin sobreescribir personas agregadas
  useEffect(() => {
    if (isOpen) {
      const initialIds = selectedLeadIds ?? [];
      setSelectedPersonIds((prev) => Array.from(new Set([...prev, ...initialIds])));
      setSelectedPersonsCache((prev) => {
        const next = { ...prev };
        for (const lead of availableLeads ?? []) {
          if (lead?.id) next[lead.id] = lead;
        }
        return next;
      });
      if (!wasOpenRef.current) {
        setSourceMode("coodelsur");
      }
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, selectedLeadIds, availableLeads]);

  // Asegurar que cualquier persona seleccionada tenga sus datos cargados en cache
  useEffect(() => {
    const missingIds = selectedPersonIds.filter((id) => !selectedPersonsCache[id]);
    if (missingIds.length === 0) return;

    // Buscar primero en availableLeads
    const foundNow: Record<string, LeadSummaryItem> = {};
    const stillMissing: string[] = [];
    for (const id of missingIds) {
      const found = availableLeads?.find((l) => l.id === id);
      if (found) foundNow[id] = found;
      else stillMissing.push(id);
    }
    if (Object.keys(foundNow).length > 0) {
      setSelectedPersonsCache((prev) => ({ ...prev, ...foundNow }));
    }

    if (stillMissing.length > 0) {
      void (async () => {
        try {
          const res = await fetch(`/api/admin/leads?ids=${encodeURIComponent(stillMissing.join(","))}`);
          if (res.ok) {
            const data = (await res.json()) as { leads?: LeadSummaryItem[] };
            if (Array.isArray(data.leads)) {
              const map: Record<string, LeadSummaryItem> = {};
              for (const l of data.leads) map[l.id] = l;
              setSelectedPersonsCache((prev) => ({ ...prev, ...map }));
            }
          }
        } catch {
          // ignore
        }
      })();
    }
  }, [selectedPersonIds, availableLeads, selectedPersonsCache]);

  const addPerson = (lead: LeadSummaryItem) => {
    setSelectedPersonIds((prev) => (prev.includes(lead.id) ? prev : [...prev, lead.id]));
    setSelectedPersonsCache((prev) => ({ ...prev, [lead.id]: lead }));
    setPersonSearchQuery("");
    setRemoteSearchResults([]);
  };

  // Lista de personas seleccionadas para visualización (nunca se borran)
  const selectedPersonsList = useMemo(() => {
    return selectedPersonIds.map((id) => {
      return (
        selectedPersonsCache[id] ??
        availableLeads?.find((l) => l.id === id) ?? {
          id,
          nombre: `Solicitud #${id.slice(-6)}`,
          cedula: "Registrada",
          telefono: "",
        }
      );
    });
  }, [availableLeads, selectedPersonIds, selectedPersonsCache]);

  // Búsqueda interactiva de personas con filtrado estricto y priorización por prefijo de cédula o nombre
  const searchResults = useMemo(() => {
    const rawQuery = personSearchQuery.trim();
    if (!rawQuery) return [];

    // Reunir candidatos únicos (locales + cache + remotos) que no estén ya seleccionados
    const candidatesMap = new Map<string, LeadSummaryItem>();
    for (const lead of availableLeads ?? []) {
      if (lead?.id && !selectedPersonIds.includes(lead.id)) {
        candidatesMap.set(lead.id, lead);
      }
    }
    for (const lead of Object.values(selectedPersonsCache)) {
      if (lead?.id && !selectedPersonIds.includes(lead.id)) {
        candidatesMap.set(lead.id, lead);
      }
    }
    for (const lead of remoteSearchResults) {
      if (lead?.id && !selectedPersonIds.includes(lead.id)) {
        candidatesMap.set(lead.id, lead);
      }
    }

    const candidates = Array.from(candidatesMap.values());
    const isNumericQuery = /^[\d.\-\s]+$/.test(rawQuery);

    if (isNumericQuery) {
      const qDigits = rawQuery.replace(/\D/g, "").replace(/^0+/, "") || rawQuery.replace(/\D/g, "");
      if (!qDigits) return [];

      const prefixMatches: Array<{ lead: LeadSummaryItem; score: number }> = [];
      const substringMatches: Array<{ lead: LeadSummaryItem; score: number }> = [];

      for (const lead of candidates) {
        const rawCed = (lead.cedula || "").replace(/\D/g, "");
        const cedNoZero = rawCed.replace(/^0+/, "") || rawCed;
        if (!cedNoZero) continue;

        if (cedNoZero === qDigits || rawCed === qDigits) {
          prefixMatches.push({ lead, score: 100 });
        } else if (cedNoZero.startsWith(qDigits) || rawCed.startsWith(qDigits)) {
          prefixMatches.push({ lead, score: 85 - Math.min(20, Math.abs(cedNoZero.length - qDigits.length)) });
        } else if (cedNoZero.includes(qDigits)) {
          substringMatches.push({ lead, score: 40 });
        }
      }

      // Si hay cédulas que empiezan por los dígitos buscados (ej. "1075"), mostrar ÚNICAMENTE esas
      // y nunca mezclar con cédulas que empiecen por otros números (ej. "1234...")
      const finalPool = prefixMatches.length > 0 ? prefixMatches : substringMatches;
      return finalPool
        .sort((a, b) => b.score - a.score || a.lead.cedula.localeCompare(b.lead.cedula))
        .slice(0, 10)
        .map((item) => item.lead);
    }

    // Búsqueda por nombre (insensible a tildes y mayúsculas, soporta nombre + apellido)
    const normalizeText = (s: string) =>
      s
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim();

    const normQuery = normalizeText(rawQuery);
    const queryWords = normQuery.split(/\s+/).filter(Boolean);
    if (queryWords.length === 0) return [];

    const scored: Array<{ lead: LeadSummaryItem; score: number }> = [];

    for (const lead of candidates) {
      const normName = normalizeText(lead.nombre || "");
      const normCed = (lead.cedula || "").replace(/\D/g, "");

      const allWordsMatch = queryWords.every((w) => normName.includes(w) || normCed.startsWith(w));
      if (!allWordsMatch) continue;

      let score = 50;
      if (normName === normQuery) score = 100;
      else if (normName.startsWith(normQuery)) score = 85;
      else if (normName.split(/\s+/).some((part) => part.startsWith(queryWords[0]))) score = 70;

      scored.push({ lead, score });
    }

    return scored
      .sort((a, b) => b.score - a.score || a.lead.nombre.localeCompare(b.lead.nombre))
      .slice(0, 10)
      .map((item) => item.lead);
  }, [personSearchQuery, availableLeads, selectedPersonsCache, remoteSearchResults, selectedPersonIds]);

  // Cargar clave guardada en localStorage si existe
  useEffect(() => {
    if (typeof window !== "undefined") {
      const savedKey = localStorage.getItem("coodel_openai_key") || "";
      if (savedKey) setOpenaiApiKey(savedKey);
    }
  }, []);

  const handleSaveApiKey = (key: string) => {
    setOpenaiApiKey(key);
    if (typeof window !== "undefined") {
      localStorage.setItem("coodel_openai_key", key.trim());
    }
  };

  // Auto-scroll del log terminal
  useEffect(() => {
    if (logTerminalRef.current) {
      logTerminalRef.current.scrollTop = logTerminalRef.current.scrollHeight;
    }
  }, [logs]);

  // Limpiar estados al cerrar o resetear
  const handleReset = useCallback(() => {
    setStep("upload");
    setExcelFile(null);
    setPdfFiles([]);
    setSelectedPersonIds(selectedLeadIds ?? []);
    setPersonSearchQuery("");
    setProgressPercent(0);
    setCurrentFileMsg("");
    setLogs([]);
    setErrorMsg(null);
    setKpis(null);
    setRecords([]);
    setExcelBase64(null);
    setActiveTab("todos");
    setSearchQuery("");
    setSelectedRecordForDetail(null);
  }, [selectedLeadIds]);

  // Manejo de drag & drop para Excel
  const handleExcelDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const file = e.dataTransfer.files[0];
      if (file.name.endsWith(".xlsx") || file.name.endsWith(".xls")) {
        setExcelFile(file);
      }
    }
  };

  // Manejo de drag & drop para PDFs
  const handlePdfDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const newFiles = Array.from(e.dataTransfer.files).filter((f) =>
        f.name.toLowerCase().endsWith(".pdf"),
      );
      if (newFiles.length > 0) {
        setPdfFiles((prev) => [...prev, ...newFiles]);
      }
    }
  };

  // Descargar el archivo Excel generado
  const handleDownloadExcel = () => {
    if (!excelBase64) return;
    try {
      const binaryStr = atob(excelBase64);
      const len = binaryStr.length;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
      }
      const blob = new Blob([bytes], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      });

      // Asegurar que el nombre de archivo siempre lleve fecha y hora
      const filename = downloadFilename && downloadFilename.includes("_")
        ? downloadFilename
        : getTimestampedFilename();

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (err) {
      console.error("Error al descargar Excel:", err);
    }
  };

  // Ejecución del cruce por pasos JSON (1 petición por PDF + 1 petición final de cruce)
  // Evita buffering de SSE y límites de memoria/tiempo (503) en LiteSpeed/Passenger de cPanel
  const handleStartCruce = async () => {
    if (sourceMode === "excel" && !excelFile) {
      setErrorMsg("Debe seleccionar un archivo Excel de solicitudes (.xlsx o .xls).");
      return;
    }
    if (pdfFiles.length === 0) {
      setErrorMsg("Debe seleccionar al menos un archivo PDF de DataCrédito.");
      return;
    }

    setStep("processing");
    setProgressPercent(5);
    setLogs([]);
    setErrorMsg(null);

    const addLog = (message: string, type: CruceLogEvent["type"] = "info") => {
      const now = new Date().toLocaleTimeString("es-CO");
      setLogs((prev) => [...prev, { time: now, message, type }]);
    };

    if (sourceMode === "coodelsur") {
      const targetCount =
        selectedPersonIds.length > 0
          ? `${selectedPersonIds.length} persona(s) seleccionada(s)`
          : "todas las solicitudes registradas";
      addLog(
        `Iniciando cruce de ${pdfFiles.length} reporte(s) contra solicitudes de Coodelsur (${targetCount})...`,
        "info",
      );
    } else {
      addLog(`Iniciando envío de ${excelFile?.name} y ${pdfFiles.length} reporte(s)...`, "info");
    }

    try {
      const extractedPdfs: Array<{ extracted: DataCreditoExtracted; filename: string }> = [];

      for (let i = 0; i < pdfFiles.length; i++) {
        const pdf = pdfFiles[i];
        const currentIdx = i + 1;
        const pct = Math.max(10, Math.round((currentIdx / (pdfFiles.length + 1)) * 85));
        setProgressPercent(pct);
        setCurrentFileMsg(`Analizando [${currentIdx}/${pdfFiles.length}]: ${pdf.name}...`);
        addLog(`Analizando [${currentIdx}/${pdfFiles.length}]: ${pdf.name}...`, "info");

        const singlePayload: Record<string, unknown> = {
          mode: "extract-single",
          filename: pdf.name,
        };
        if (openaiApiKey.trim()) {
          singlePayload.apiKey = openaiApiKey.trim();
        }
        if (pdfPassword.trim()) {
          singlePayload.pdfPassword = pdfPassword.trim();
        }

        try {
          // 1. Desencriptar y extraer texto/imágenes directamente en el navegador (0 MB de RAM en cPanel)
          const extraCedulas = selectedPersonsList.map((p) => p.cedula).filter(Boolean);
          try {
            const localExtracted = await extractPdfInBrowser(pdf, pdfPassword, extraCedulas);
            singlePayload.pdfText = localExtracted.text;
            if (localExtracted.imagesBase64.length > 0) {
              singlePayload.pdfImages = localExtracted.imagesBase64;
            }
            addLog(
              `[${currentIdx}/${pdfFiles.length}] PDF leído en navegador (${localExtracted.text.length >= 50 ? `${localExtracted.text.length} caracteres` : `${localExtracted.imagesBase64.length} página(s) en imagen`}). Consultando IA...`,
              "info",
            );
          } catch (localErr) {
            const localMsg = localErr instanceof Error ? localErr.message : "";
            if (localMsg.startsWith("No se pudo abrir")) {
              throw localErr;
            }
            // Respaldo: enviar archivo en Base64 dentro de JSON (sin multipart/form-data en Node 18)
            singlePayload.pdfBase64 = arrayBufferToBase64(await pdf.arrayBuffer());
          }

          const singleRes = await postCruceJson(singlePayload, 65000);

          if (!singleRes.ok) {
            const errText = await singleRes.text().catch(() => "");
            let cleanErr = errText || `HTTP ${singleRes.status}`;
            try {
              const errJson = JSON.parse(errText) as { error?: string };
              if (errJson.error) cleanErr = errJson.error;
            } catch {
              if (cleanErr.includes("<html") || cleanErr.includes("<!DOCTYPE html>")) {
                cleanErr = `El servidor tardó demasiado o rechazó la petición (HTTP ${singleRes.status})`;
              }
            }
            throw new Error(cleanErr);
          }

          const singleData = (await singleRes.json()) as {
            extracted?: DataCreditoExtracted;
            filename?: string;
            error?: string;
          };

          if (!singleData.extracted) {
            throw new Error(singleData.error || "No fue posible extraer datos del PDF");
          }

          const ext = singleData.extracted;
          extractedPdfs.push({ extracted: ext, filename: singleData.filename || pdf.name });
          addLog(
            `[OK] ${pdf.name} -> C.C. ${ext.documento_identidad || "S/D"} | ${ext.nombre_titular} | Score: ${ext.puntaje} (${ext.nivel_riesgo})`,
            "success",
          );
        } catch (fileErr) {
          const errMsg =
            fileErr instanceof Error && fileErr.name === "AbortError"
              ? "Tiempo de espera agotado al consultar la IA (65s)"
              : fileErr instanceof Error
                ? fileErr.message
                : "Error desconocido";
          addLog(`[AVISO] Error procesando ${pdf.name}: ${errMsg}`, "warn");
        }
      }

      if (extractedPdfs.length === 0) {
        throw new Error(
          "No se pudo procesar ninguno de los archivos PDF adjuntos. Verifica que no estén dañados o protegidos con una clave diferente.",
        );
      }

      setProgressPercent(90);
      setCurrentFileMsg("Cruzando información y generando plantilla Excel...");
      addLog("Cruzando información con las solicitudes y generando archivo Excel...", "info");

      const crucePayload: Record<string, unknown> = {
        extractedPdfs,
      };

      if (sourceMode === "excel" && excelFile) {
        crucePayload.excelBase64 = arrayBufferToBase64(await excelFile.arrayBuffer());
      } else if (selectedPersonIds.length > 0) {
        crucePayload.leadIds = selectedPersonIds;
      }

      const res = await postCruceJson(crucePayload, 40000);

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        let cleanErr = text || `Error del servidor HTTP ${res.status}`;
        try {
          const errJson = JSON.parse(text) as { error?: string };
          if (errJson.error) cleanErr = errJson.error;
        } catch {
          if (cleanErr.includes("<html") || cleanErr.includes("<!DOCTYPE html>")) {
            cleanErr = `Error temporal del servidor (HTTP ${res.status})`;
          }
        }
        throw new Error(cleanErr);
      }

      const data = (await res.json()) as {
        kpis?: CruceKPIs;
        records?: CruceItemResult[];
        excelBase64?: string;
        downloadFilename?: string;
        error?: string;
      };

      if (data.error) {
        throw new Error(data.error);
      }

      setProgressPercent(100);
      setCurrentFileMsg("Cruce completado con éxito");
      addLog(
        `Cruce completado con éxito. ${data.kpis?.coincidencias ?? 0} coincidencias encontradas (${data.kpis?.tasaCoincidencia ?? 0}%).`,
        "success",
      );

      if (data.kpis) setKpis(data.kpis);
      if (data.records) setRecords(data.records);
      if (data.excelBase64) setExcelBase64(data.excelBase64);
      if (data.downloadFilename) setDownloadFilename(data.downloadFilename);

      setTimeout(() => {
        setStep("results");
      }, 900);
    } catch (err) {
      console.error("[DataCreditoCruceModal] Error:", err);
      const msg = err instanceof Error ? err.message : "Error durante el cruce de datos";
      setErrorMsg(msg);
      addLog(`Error fatal: ${msg}`, "error");
    }
  };

  // Filtrado de registros en la vista de resultados
  const filteredRecords = useMemo(() => {
    let list = records;

    // Filtro por pestaña
    if (activeTab === "coincidencias") {
      list = list.filter((r) => r.estadoCruce === "coincidencia");
    } else if (activeTab === "sin_reporte") {
      list = list.filter((r) => r.estadoCruce === "sin_reporte");
    } else if (activeTab === "no_en_formulario") {
      list = list.filter((r) => r.estadoCruce === "no_en_formulario");
    }

    // Buscador de la tabla de resultados
    if (searchQuery.trim()) {
      const rawQ = searchQuery.trim();
      const isNumeric = /^[\d.\-\s]+$/.test(rawQ);
      if (isNumeric) {
        const qDigits = rawQ.replace(/\D/g, "").replace(/^0+/, "") || rawQ.replace(/\D/g, "");
        const prefixList = list.filter((r) => {
          const ced = (r.cedula || "").replace(/\D/g, "").replace(/^0+/, "");
          return ced.startsWith(qDigits) || (r.cedula || "").replace(/\D/g, "").startsWith(qDigits);
        });
        list =
          prefixList.length > 0
            ? prefixList
            : list.filter((r) => (r.cedula || "").replace(/\D/g, "").includes(qDigits));
      } else {
        const normText = (s: string) =>
          s
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .trim();
        const words = normText(rawQ).split(/\s+/).filter(Boolean);
        list = list.filter((r) => {
          const name = normText(r.nombre || "");
          const ced = (r.cedula || "").toLowerCase();
          return words.every((w) => name.includes(w) || ced.includes(w));
        });
      }
    }

    return list;
  }, [records, activeTab, searchQuery]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3 sm:p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-datacredito-title"
    >
      <div className="relative flex max-h-[94vh] w-full max-w-5xl flex-col rounded-2xl bg-white shadow-2xl overflow-hidden border border-gray-100">
        {/* Encabezado */}
        <div className="flex items-center justify-between border-b border-gray-100 bg-white px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-coodel-primary/10 text-coodel-primary">
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                />
              </svg>
            </div>
            <div>
              <h2 id="modal-datacredito-title" className="text-lg font-bold text-coodel-primary">
                Cruce de Solicitudes y DataCrédito con IA
              </h2>
              <p className="text-xs text-gray-500">
                Extracción automática y consolidación de reportes de buró crediticio en Excel
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {step === "results" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleReset}
                className="text-xs"
              >
                Nuevo Cruce
              </Button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-600 transition-colors"
              aria-label="Cerrar modal"
            >
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>

        {/* ─── VISTA 1: CARGA DE ARCHIVOS ─── */}
        {step === "upload" && (
          <div className="flex-1 overflow-y-auto p-6 space-y-6">
            {errorMsg && (
              <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 flex items-start gap-3">
                <svg className="h-5 w-5 text-red-500 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
                <div className="flex-1">
                  <p className="font-semibold">Atención</p>
                  <p className="text-xs mt-0.5">{errorMsg}</p>
                </div>
              </div>
            )}

            {/* Selector de Origen de Solicitudes */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl bg-coodel-primary/5 border border-coodel-primary/15">
              <div>
                <p className="text-xs font-bold text-coodel-primary uppercase tracking-wide">
                  Origen de las Solicitudes
                </p>
                <p className="text-[11px] text-gray-600">
                  {sourceMode === "coodelsur"
                    ? "Genera automáticamente el formato oficial con las solicitudes del sistema (sin necesidad de Excel)."
                    : "Carga tu propio archivo Excel (.xlsx o .xls) con las solicitudes a evaluar."}
                </p>
              </div>

              <div className="flex items-center gap-1 bg-white p-1 rounded-lg border border-gray-200 text-xs font-semibold shrink-0">
                <button
                  type="button"
                  onClick={() => setSourceMode("coodelsur")}
                  className={`px-3 py-1.5 rounded-md transition-all ${
                    sourceMode === "coodelsur"
                      ? "bg-coodel-primary text-white shadow-xs font-bold"
                      : "text-gray-600 hover:text-gray-900"
                  }`}
                >
                  Solicitudes Coodelsur
                  {selectedPersonIds.length > 0 && (
                    <span className="ml-1.5 inline-block bg-white/20 text-white rounded-full px-1.5 py-0.2 text-[10px]">
                      {selectedPersonIds.length}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setSourceMode("excel")}
                  className={`px-3 py-1.5 rounded-md transition-all ${
                    sourceMode === "excel"
                      ? "bg-coodel-primary text-white shadow-xs font-bold"
                      : "text-gray-600 hover:text-gray-900"
                  }`}
                >
                  Subir Excel externo
                  {excelFile && <span className="ml-1 text-emerald-500 font-bold">✓</span>}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              {/* Opción 1: Solicitudes de Coodelsur */}
              {sourceMode === "coodelsur" ? (
                <div className="flex flex-col justify-between rounded-xl border border-gray-200 bg-white p-5 shadow-xs text-left">
                  <div>
                    <div className="flex items-center justify-between mb-3">
                      <div className="flex items-center gap-2">
                        <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-coodel-primary/10 text-coodel-primary">
                          <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z"
                            />
                          </svg>
                        </div>
                        <div>
                          <h3 className="text-sm font-bold text-gray-900">1. Solicitudes Seleccionadas</h3>
                          <p className="text-[11px] text-gray-500">
                            Formato oficial de 20 columnas Coodelsur
                          </p>
                        </div>
                      </div>
                      {selectedPersonIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setSelectedPersonIds([])}
                          className="text-[11px] text-gray-400 hover:text-red-600 font-medium"
                        >
                          Deseleccionar
                        </button>
                      )}
                    </div>

                    {selectedPersonIds.length > 0 ? (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-1.5 text-xs text-emerald-900 font-medium">
                          <span>{selectedPersonIds.length} persona(s) seleccionada(s)</span>
                          <span className="font-mono font-bold text-emerald-800">Listo</span>
                        </div>

                        <div className="max-h-36 overflow-y-auto space-y-1.5 pr-1 border border-gray-100 rounded-lg p-2 bg-gray-50/60">
                          {selectedPersonsList.map((person) => (
                            <div
                              key={person.id}
                              className="flex items-center justify-between rounded-md bg-white border border-gray-200 px-2.5 py-1.5 text-xs shadow-2xs"
                            >
                              <div className="truncate pr-2">
                                <p className="font-semibold text-gray-900 truncate">{person.nombre}</p>
                                <p className="text-[11px] text-gray-500 font-mono">
                                  C.C. {person.cedula} · Tel: {person.telefono}
                                  {person.capitalSolicitado ? ` · ${formatMoney(person.capitalSolicitado)}` : ""}
                                </p>
                              </div>
                              <button
                                type="button"
                                onClick={() => setSelectedPersonIds((prev) => prev.filter((id) => id !== person.id))}
                                className="text-gray-400 hover:text-red-500 p-1 text-xs font-bold"
                                title="Quitar de este cruce"
                              >
                                ✕
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-lg border border-dashed border-gray-200 bg-gray-50 p-3 text-center my-1">
                        <p className="text-xs font-semibold text-gray-700">
                          Todas las solicitudes de Coodelsur
                        </p>
                        <p className="text-[11px] text-gray-500 mt-0.5">
                          Se cruzará automáticamente contra las solicitudes registradas que coincidan con los PDFs.
                        </p>
                      </div>
                    )}

                    <div className="mt-3 relative">
                      <div className="relative">
                        <input
                          type="text"
                          placeholder="Buscar en todas las solicitudes por nombre o cédula..."
                          value={personSearchQuery}
                          onChange={(e) => setPersonSearchQuery(e.target.value)}
                          className="w-full rounded-lg border border-gray-300 bg-white pl-8 pr-8 py-1.5 text-xs focus:border-coodel-primary focus:outline-none"
                        />
                        <svg
                          className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-gray-400"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth={2}
                            d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                          />
                        </svg>
                        {isSearchingRemote && (
                          <div className="absolute right-2.5 top-2.5">
                            <svg className="animate-spin h-3.5 w-3.5 text-coodel-primary" fill="none" viewBox="0 0 24 24">
                              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                            </svg>
                          </div>
                        )}
                        {!isSearchingRemote && personSearchQuery && (
                          <button
                            type="button"
                            onClick={() => {
                              setPersonSearchQuery("");
                              setRemoteSearchResults([]);
                            }}
                            className="absolute right-2.5 top-2 text-gray-400 hover:text-gray-600 text-xs font-bold"
                          >
                            ✕
                          </button>
                        )}
                      </div>

                      {personSearchQuery.trim().length >= 2 && (
                        <div className="absolute top-full left-0 right-0 mt-1 z-30 rounded-lg border border-gray-200 bg-white shadow-xl overflow-hidden divide-y divide-gray-100 max-h-56 overflow-y-auto">
                          {searchResults.length > 0 ? (
                            searchResults.map((lead) => (
                              <button
                                key={lead.id}
                                type="button"
                                onClick={() => addPerson(lead)}
                                className="w-full text-left px-3 py-2 text-xs hover:bg-emerald-50/60 flex items-center justify-between transition-colors group"
                              >
                                <div className="truncate pr-2">
                                  <p className="font-semibold text-gray-800 group-hover:text-coodel-primary truncate">
                                    {lead.nombre}
                                  </p>
                                  <p className="text-[10px] text-gray-500 font-mono">
                                    C.C. {lead.cedula} · Tel: {lead.telefono}
                                    {lead.capitalSolicitado ? ` · ${formatMoney(lead.capitalSolicitado)}` : ""}
                                  </p>
                                </div>
                                <span className="text-[11px] font-bold text-coodel-primary shrink-0 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200 group-hover:bg-coodel-primary group-hover:text-white transition-colors">
                                  + Agregar
                                </span>
                              </button>
                            ))
                          ) : (
                            <div className="px-3 py-3 text-center text-[11px] text-gray-500">
                              {isSearchingRemote ? (
                                <span className="inline-flex items-center gap-1.5 text-coodel-primary font-medium">
                                  <svg className="animate-spin h-3 w-3" fill="none" viewBox="0 0 24 24">
                                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z" />
                                  </svg>
                                  Buscando en todas las solicitudes...
                                </span>
                              ) : (
                                <span>No se encontraron solicitudes registradas para &quot;{personSearchQuery}&quot;</span>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  <p className="mt-3 text-[11px] text-gray-400">
                    Solo sube los PDFs en el panel derecho y haz clic en Iniciar Cruce.
                  </p>
                </div>
              ) : (
                /* Dropzone 1: Archivo Excel */
                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={handleExcelDrop}
                  className="flex flex-col justify-between rounded-xl border-2 border-dashed border-gray-200 hover:border-coodel-primary/40 p-5 bg-gray-50/50 transition-all text-center"
                >
                  <div>
                    <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600 mx-auto mb-2">
                      <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                        />
                      </svg>
                    </div>
                    <h3 className="text-sm font-bold text-gray-800">1. Archivo Excel de Solicitudes</h3>
                    <p className="text-xs text-gray-500 mt-1 mb-3">
                      Arrastra aquí tu archivo .xlsx o selecciónalo de tu equipo
                    </p>

                    {excelFile ? (
                      <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50/60 p-3 text-left">
                        <div className="truncate pr-2">
                          <p className="text-xs font-semibold text-emerald-900 truncate">{excelFile.name}</p>
                          <p className="text-[11px] text-emerald-700">{(excelFile.size / 1024).toFixed(1)} KB</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setExcelFile(null)}
                          className="text-xs font-bold text-red-600 hover:text-red-800 p-1"
                        >
                          Quitar
                        </button>
                      </div>
                    ) : (
                      <label className="inline-flex items-center justify-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-100 cursor-pointer shadow-sm transition-colors mx-auto">
                        <span>Seleccionar Excel (.xlsx)</span>
                        <input
                          type="file"
                          accept=".xlsx,.xls"
                          className="hidden"
                          onChange={(e) => {
                            if (e.target.files && e.target.files[0]) {
                              setExcelFile(e.target.files[0]);
                            }
                          }}
                        />
                      </label>
                    )}
                  </div>

                  <p className="mt-3 text-[11px] text-gray-400 italic">
                    Archivo Excel con las solicitudes de crédito a cruzar.
                  </p>
                </div>
              )}

              {/* Dropzone 2: Lote de PDFs DataCrédito */}
              <div
                onDragOver={(e) => e.preventDefault()}
                onDrop={handlePdfDrop}
                className="flex flex-col rounded-xl border-2 border-dashed border-gray-200 hover:border-coodel-primary/40 p-5 bg-gray-50/50 transition-all text-center"
              >
                <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-50 text-rose-600 mx-auto mb-3">
                  <svg className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z"
                    />
                  </svg>
                </div>
                <h3 className="text-sm font-bold text-gray-800">2. Lote de PDFs de DataCrédito</h3>
                <p className="text-xs text-gray-500 mt-1 mb-4">
                  Arrastra uno o varios reportes en PDF (Persona Natural / Historia de Crédito)
                </p>

                {pdfFiles.length > 0 ? (
                  <div className="space-y-2 text-left">
                    <div className="flex items-center justify-between text-xs font-semibold text-coodel-primary px-1">
                      <span>{pdfFiles.length} reporte(s) seleccionado(s)</span>
                      <button
                        type="button"
                        onClick={() => setPdfFiles([])}
                        className="text-red-600 hover:underline text-[11px]"
                      >
                        Limpiar todos
                      </button>
                    </div>
                    <div className="max-h-24 overflow-y-auto space-y-1 pr-1 border border-gray-200 rounded-lg p-2 bg-white">
                      {pdfFiles.map((f, idx) => (
                        <div key={idx} className="flex items-center justify-between text-[11px] text-gray-600 truncate py-0.5">
                          <span className="truncate pr-2">{f.name}</span>
                          <span className="text-gray-400 shrink-0">{(f.size / 1024).toFixed(0)} KB</span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <label className="inline-flex items-center justify-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-100 cursor-pointer shadow-sm transition-colors mx-auto">
                    <span>Seleccionar PDFs (.pdf)</span>
                    <input
                      type="file"
                      accept=".pdf"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files) {
                          setPdfFiles(Array.from(e.target.files));
                        }
                      }}
                    />
                  </label>
                )}

                <p className="mt-3 text-[11px] text-gray-400">
                  Desencriptación automática para PDFs protegidos con la cédula del titular.
                </p>
              </div>
            </div>

            {/* Ajustes avanzados opcionales */}
            <div className="rounded-xl border border-gray-200 bg-white p-4">
              <button
                type="button"
                onClick={() => setShowConfig(!showConfig)}
                className="flex items-center justify-between w-full text-xs font-semibold text-gray-700 hover:text-coodel-primary transition-colors"
              >
                <div className="flex items-center gap-2">
                  <svg className="h-4 w-4 text-coodel-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
                    />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  </svg>
                  <span>Configuración de Inteligencia Artificial (opcional)</span>
                </div>
                <span className="text-xs text-gray-400">{showConfig ? "Ocultar" : "Configurar"}</span>
              </button>

              {showConfig && (
                <div className="mt-3 pt-3 border-t border-gray-100 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div>
                    <label className="block font-semibold text-gray-600 mb-1">
                      OpenAI API Key
                    </label>
                    <input
                      type="password"
                      placeholder="sk-... (o dejar vacío para usar clave del servidor)"
                      value={openaiApiKey}
                      onChange={(e) => handleSaveApiKey(e.target.value)}
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-xs focus:border-coodel-primary focus:outline-none"
                    />
                    <p className="mt-1 text-[10px] text-gray-400">
                      Guarda automáticamente en tu navegador para futuros análisis.
                    </p>
                  </div>
                  <div>
                    <label className="block font-semibold text-gray-600 mb-1">
                      Contraseña maestra de PDFs (opcional)
                    </label>
                    <input
                      type="password"
                      placeholder="Si los PDFs tienen una clave fija"
                      value={pdfPassword}
                      onChange={(e) => setPdfPassword(e.target.value)}
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-xs focus:border-coodel-primary focus:outline-none"
                    />
                    <p className="mt-1 text-[10px] text-gray-400">
                      Por defecto se prueban los dígitos de la cédula en el nombre.
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ─── VISTA 2: PROCESAMIENTO EN VIVO (SSE) ─── */}
        {step === "processing" && (
          <div className="flex-1 overflow-y-auto p-6 space-y-5 flex flex-col justify-center">
            <div className="text-center space-y-2">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-coodel-primary/10 text-coodel-primary mx-auto animate-pulse">
                <span className="h-6 w-6 animate-spin rounded-full border-2 border-coodel-primary border-t-transparent" />
              </div>
              <h3 className="text-base font-bold text-coodel-primary">
                Cruzando Información con Inteligencia Artificial
              </h3>
              <p className="text-xs text-gray-500 max-w-md mx-auto">{currentFileMsg}</p>
            </div>

            {/* Barra de progreso */}
            <div className="w-full max-w-lg mx-auto space-y-1">
              <div className="flex justify-between text-xs font-semibold text-gray-600">
                <span>Progreso general</span>
                <span>{progressPercent}%</span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-gray-100 border border-gray-200">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-coodel-primary to-coodel-accent transition-all duration-300"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
            </div>

            {/* Consola de terminal en tiempo real */}
            <div className="w-full max-w-2xl mx-auto rounded-xl border border-gray-800 bg-gray-900 p-4 text-left shadow-inner">
              <div className="flex items-center justify-between border-b border-gray-800 pb-2 mb-2">
                <span className="text-[11px] font-mono text-gray-400">Registro de extracción en vivo</span>
                <span className="flex h-2 w-2 rounded-full bg-emerald-400 animate-ping" />
              </div>
              <div
                ref={logTerminalRef}
                className="h-44 overflow-y-auto font-mono text-[11px] space-y-1 pr-1 text-gray-300"
              >
                {logs.map((log, i) => (
                  <div
                    key={i}
                    className={`leading-relaxed ${
                      log.type === "success"
                        ? "text-emerald-400"
                        : log.type === "warn"
                        ? "text-amber-300"
                        : log.type === "error"
                        ? "text-rose-400 font-bold"
                        : "text-gray-300"
                    }`}
                  >
                    <span className="text-gray-500 mr-2">[{log.time}]</span>
                    {log.message}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ─── VISTA 3: TABLERO DE RESULTADOS ─── */}
        {step === "results" && kpis && (
          <div className="flex-1 overflow-y-auto p-6 space-y-5">
            {/* 6 KPIs */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              <div className="rounded-xl border border-gray-200 bg-white p-3 shadow-sm text-center">
                <p className="text-[10px] font-bold uppercase tracking-wider text-gray-500">Solicitudes Excel</p>
                <p className="text-xl font-extrabold text-coodel-dark mt-0.5">{kpis.totalExcel}</p>
              </div>

              <div className="rounded-xl border border-gray-200 bg-white p-3 shadow-sm text-center">
                <p className="text-[10px] font-bold uppercase tracking-wider text-gray-500">PDFs Analizados</p>
                <p className="text-xl font-extrabold text-coodel-primary mt-0.5">{kpis.totalPdfs}</p>
              </div>

              <div className="rounded-xl border border-emerald-100 bg-emerald-50/50 p-3 shadow-sm text-center">
                <p className="text-[10px] font-bold uppercase tracking-wider text-emerald-700">Cruces Exitosos</p>
                <p className="text-xl font-extrabold text-emerald-700 mt-0.5">
                  {kpis.coincidencias} <span className="text-xs font-semibold">({kpis.tasaCoincidencia}%)</span>
                </p>
              </div>

              <div className="rounded-xl border border-gray-200 bg-white p-3 shadow-sm text-center">
                <p className="text-[10px] font-bold uppercase tracking-wider text-gray-500">Score Promedio</p>
                <p
                  className={`text-xl font-extrabold mt-0.5 ${
                    kpis.scorePromedio >= 700
                      ? "text-emerald-600"
                      : kpis.scorePromedio >= 550
                      ? "text-amber-600"
                      : "text-rose-600"
                  }`}
                >
                  {kpis.scorePromedio || "—"}
                </p>
              </div>

              <div className="rounded-xl border border-amber-100 bg-amber-50/50 p-3 shadow-sm text-center">
                <p className="text-[10px] font-bold uppercase tracking-wider text-amber-800">Pendiente Reporte</p>
                <p className="text-xl font-extrabold text-amber-700 mt-0.5">{kpis.pendientes}</p>
              </div>

              <div className="rounded-xl border border-purple-100 bg-purple-50/50 p-3 shadow-sm text-center">
                <p className="text-[10px] font-bold uppercase tracking-wider text-purple-800">No en Formulario</p>
                <p className="text-xl font-extrabold text-purple-700 mt-0.5">{kpis.noEnFormulario}</p>
              </div>
            </div>

            {/* Barra de Filtros y Búsqueda */}
            <div className="flex flex-col sm:flex-row items-center justify-between gap-3 border-b border-gray-100 pb-3">
              <div className="flex items-center gap-1.5 overflow-x-auto w-full sm:w-auto">
                <button
                  type="button"
                  onClick={() => setActiveTab("todos")}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    activeTab === "todos"
                      ? "bg-coodel-primary text-white"
                      : "bg-gray-100 text-gray-600 hover:bg-gray-200"
                  }`}
                >
                  Todos ({records.length})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("coincidencias")}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    activeTab === "coincidencias"
                      ? "bg-emerald-600 text-white"
                      : "bg-gray-100 text-gray-600 hover:bg-gray-200"
                  }`}
                >
                  Coincidencias ({kpis.coincidencias})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("sin_reporte")}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    activeTab === "sin_reporte"
                      ? "bg-amber-600 text-white"
                      : "bg-gray-100 text-gray-600 hover:bg-gray-200"
                  }`}
                >
                  Sin Reporte ({kpis.pendientes})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("no_en_formulario")}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                    activeTab === "no_en_formulario"
                      ? "bg-purple-600 text-white"
                      : "bg-gray-100 text-gray-600 hover:bg-gray-200"
                  }`}
                >
                  No en Formulario ({kpis.noEnFormulario})
                </button>
              </div>

              <div className="w-full sm:w-64">
                <input
                  type="text"
                  placeholder="Buscar por cédula o nombre..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs focus:border-coodel-primary focus:outline-none"
                />
              </div>
            </div>

            {/* Tabla Detallada con Semáforos */}
            <div className="overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm">
              <div className="max-h-72 overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-[#002446] text-white font-semibold">
                    <tr>
                      <th className="px-3 py-2.5">Documento</th>
                      <th className="px-3 py-2.5">Solicitante</th>
                      <th className="px-3 py-2.5 text-center">Score</th>
                      <th className="px-3 py-2.5 text-center">Riesgo</th>
                      <th className="px-3 py-2.5 text-center">Mora</th>
                      <th className="px-3 py-2.5 text-center">Vectores</th>
                      <th className="px-3 py-2.5 text-center">Créd. Vigentes</th>
                      <th className="px-3 py-2.5 text-right">Deuda Total</th>
                      <th className="px-3 py-2.5 text-right">Cuotas</th>
                      <th className="px-3 py-2.5 text-center">Estado Cruce</th>
                      <th className="px-3 py-2.5 text-center">Ficha</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {filteredRecords.length === 0 ? (
                      <tr>
                        <td colSpan={11} className="px-4 py-8 text-center text-gray-400">
                          No se encontraron registros con los filtros seleccionados
                        </td>
                      </tr>
                    ) : (
                      filteredRecords.map((r, idx) => {
                        const scoreNum = typeof r.puntaje === "number" ? r.puntaje : 0;
                        const scoreTone =
                          scoreNum >= 700
                            ? "bg-emerald-100 text-emerald-800"
                            : scoreNum >= 550
                            ? "bg-amber-100 text-amber-800"
                            : scoreNum > 0
                            ? "bg-rose-100 text-rose-800"
                            : "bg-gray-100 text-gray-500";

                        const isRiesgoBajo = r.nivelRiesgo === "Bajo";
                        const isRiesgoMedio = r.nivelRiesgo === "Medio";
                        const isRiesgoAlto = r.nivelRiesgo === "Alto";

                        const riesgoCellBg = isRiesgoBajo
                          ? "bg-emerald-50/50"
                          : isRiesgoMedio
                          ? "bg-amber-50/50"
                          : isRiesgoAlto
                          ? "bg-rose-50/50"
                          : "";

                        const riesgoBadgeTone = isRiesgoBajo
                          ? "bg-emerald-100 text-emerald-900 border-emerald-400 font-bold"
                          : isRiesgoMedio
                          ? "bg-amber-100 text-amber-950 border-amber-400 font-bold"
                          : isRiesgoAlto
                          ? "bg-rose-100 text-rose-950 border-rose-400 font-bold"
                          : "bg-gray-100 text-gray-500 border-gray-200 font-normal";

                        const vInfo = r.vectores && r.vectores !== "Pendiente reporte" ? analyzeVector(r.vectores) : null;

                        return (
                          <tr key={idx} className="hover:bg-gray-50 transition-colors">
                            <td className="px-3 py-2 font-mono font-medium text-gray-900">{r.cedula}</td>
                            <td className="px-3 py-2 font-medium text-gray-800 truncate max-w-[150px]">{r.nombre}</td>
                            <td className="px-3 py-2 text-center">
                              <span className={`inline-block rounded-md px-2 py-0.5 font-bold font-mono text-[11px] ${scoreTone}`}>
                                {r.puntaje ?? "—"}
                              </span>
                            </td>
                            <td className={`px-3 py-2 text-center transition-colors ${riesgoCellBg}`}>
                              <span className={`inline-block rounded border px-2 py-0.5 text-[11px] shadow-xs ${riesgoBadgeTone}`}>
                                {r.nivelRiesgo}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-center">
                              <span
                                className={`inline-block rounded px-2 py-0.5 text-[10px] font-medium ${
                                  r.peorMora === "Al día"
                                    ? "bg-emerald-50 text-emerald-700"
                                    : r.peorMora === "Pendiente reporte"
                                    ? "bg-gray-100 text-gray-500"
                                    : "bg-rose-50 text-rose-700"
                                }`}
                              >
                                {r.peorMora}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-center">
                              {vInfo ? (
                                <div className="inline-flex flex-col items-center max-w-[130px]">
                                  <span className="font-mono text-[10px] tracking-wider font-bold text-gray-900 bg-gray-100 rounded px-1.5 py-0.5">
                                    {r.vectores}
                                  </span>
                                  <span
                                    title={vInfo.detalle}
                                    className={`text-[9px] font-semibold mt-0.5 truncate w-full text-center ${
                                      vInfo.estado === "critico"
                                        ? "text-rose-600"
                                        : vInfo.estado === "alerta"
                                        ? "text-amber-600"
                                        : "text-emerald-700"
                                    }`}
                                  >
                                    {vInfo.resumen}
                                  </span>
                                </div>
                              ) : (
                                <span className="text-gray-400 text-[10px] font-mono">Pendiente</span>
                              )}
                            </td>
                            <td className="px-3 py-2 text-center font-mono text-gray-800 font-semibold">
                              {r.creditosVigentes ?? "—"}
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-gray-800 font-medium">
                              {formatMoney(r.totalDeuda)}
                            </td>
                            <td className="px-3 py-2 text-right font-mono text-gray-800 font-medium">
                              {formatMoney(r.valorCuotas)}
                            </td>
                            <td className="px-3 py-2 text-center">
                              <span
                                className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                  r.estadoCruce === "coincidencia"
                                    ? "bg-emerald-100 text-emerald-800"
                                    : r.estadoCruce === "sin_reporte"
                                    ? "bg-amber-100 text-amber-800"
                                    : "bg-purple-100 text-purple-800"
                                }`}
                              >
                                {r.estadoCruceLabel}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-center">
                              <button
                                type="button"
                                onClick={() => setSelectedRecordForDetail(r)}
                                className="rounded bg-gray-100 hover:bg-coodel-primary hover:text-white px-2 py-1 text-[11px] font-semibold text-coodel-primary transition-colors"
                              >
                                Ver Ficha
                              </button>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ─── BARRA INFERIOR DE ACCIONES ─── */}
        <div className="flex items-center justify-between border-t border-gray-100 bg-gray-50 px-6 py-4">
          <div>
            {step === "upload" && (
              <p className="text-xs text-gray-500">
                {pdfFiles.length > 0
                  ? sourceMode === "coodelsur"
                    ? `${pdfFiles.length} reporte(s) listo(s) para cruzar con solicitudes de Coodelsur`
                    : `${pdfFiles.length} reporte(s) listos para análisis con IA`
                  : "Selecciona los PDFs de DataCrédito para continuar"}
              </p>
            )}
            {step === "results" && kpis && (
              <p className="text-xs text-gray-500">
                Total procesado: <strong className="text-gray-800">{records.length}</strong> solicitudes consolidadas
              </p>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              {step === "results" ? "Cerrar" : "Cancelar"}
            </Button>

            {step === "upload" && (
              <Button
                type="button"
                size="sm"
                disabled={pdfFiles.length === 0 || (sourceMode === "excel" && !excelFile)}
                onClick={() => void handleStartCruce()}
                className="flex items-center gap-1.5 bg-coodel-primary hover:bg-coodel-primary-light text-white"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
                <span>Iniciar Cruce con IA</span>
              </Button>
            )}

            {step === "results" && (
              <Button
                type="button"
                size="sm"
                onClick={handleDownloadExcel}
                className="flex items-center gap-1.5 bg-[#708238] hover:bg-[#5f6e30] text-white"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                  />
                </svg>
                <span>Descargar Excel Enriquecido (.xlsx)</span>
              </Button>
            )}
          </div>
        </div>

        {/* ─── MODAL SECUNDARIO: FICHA DETALLADA DEL SOLICITANTE ─── */}
        {selectedRecordForDetail && (
          <div className="fixed inset-0 z-60 flex items-center justify-center bg-black/50 p-4">
            <div className="relative w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl space-y-4 border border-gray-100">
              <div className="flex items-center justify-between border-b border-gray-100 pb-3">
                <div>
                  <h3 className="text-base font-bold text-coodel-primary">{selectedRecordForDetail.nombre}</h3>
                  <p className="text-xs text-gray-500 font-mono">C.C. {selectedRecordForDetail.cedula}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedRecordForDetail(null)}
                  className="rounded-lg p-1 text-gray-400 hover:bg-gray-100"
                >
                  ✕
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="rounded-lg bg-gray-50 p-2.5">
                  <span className="text-gray-500 block text-[10px] uppercase font-bold">Score de Crédito</span>
                  <span className="text-lg font-bold text-coodel-dark font-mono">{selectedRecordForDetail.puntaje ?? "—"}</span>
                </div>
                <div
                  className={`rounded-xl p-2.5 border transition-colors ${
                    selectedRecordForDetail.nivelRiesgo === "Bajo"
                      ? "bg-emerald-50/70 border-emerald-300"
                      : selectedRecordForDetail.nivelRiesgo === "Medio"
                      ? "bg-amber-50/70 border-amber-300"
                      : selectedRecordForDetail.nivelRiesgo === "Alto"
                      ? "bg-rose-50/70 border-rose-300"
                      : "bg-gray-50 border-gray-200"
                  }`}
                >
                  <span className="text-gray-500 block text-[10px] uppercase font-bold tracking-wider">
                    Nivel de Riesgo
                  </span>
                  <span
                    className={`inline-block mt-1 px-2.5 py-0.5 rounded text-xs font-bold border shadow-xs ${
                      selectedRecordForDetail.nivelRiesgo === "Bajo"
                        ? "bg-emerald-100 text-emerald-900 border-emerald-400"
                        : selectedRecordForDetail.nivelRiesgo === "Medio"
                        ? "bg-amber-100 text-amber-950 border-amber-400"
                        : selectedRecordForDetail.nivelRiesgo === "Alto"
                        ? "bg-rose-100 text-rose-950 border-rose-400"
                        : "bg-gray-100 text-gray-600 border-gray-300"
                    }`}
                  >
                    {selectedRecordForDetail.nivelRiesgo}
                  </span>
                </div>
                {selectedRecordForDetail.montoSolicitado !== undefined && (
                  <div className="rounded-lg bg-gray-50 p-2.5">
                    <span className="text-gray-500 block text-[10px] uppercase font-bold">Monto Solicitado</span>
                    <span className="text-sm font-semibold text-gray-900 font-mono">
                      {formatMoney(selectedRecordForDetail.montoSolicitado)}
                    </span>
                  </div>
                )}
                <div className="rounded-lg bg-gray-50 p-2.5">
                  <span className="text-gray-500 block text-[10px] uppercase font-bold">Monto Sugerido</span>
                  <span className="text-sm font-semibold text-gray-900 font-mono">
                    {formatMoney(selectedRecordForDetail.montoSugerido)}
                  </span>
                </div>
                <div className="rounded-lg bg-gray-50 p-2.5">
                  <span className="text-gray-500 block text-[10px] uppercase font-bold">Ingreso DataCrédito</span>
                  <span className="text-sm font-semibold text-gray-900 font-mono">
                    {formatMoney(selectedRecordForDetail.ingresoData)}
                  </span>
                </div>
                <div className="rounded-lg bg-gray-50 p-2.5">
                  <span className="text-gray-500 block text-[10px] uppercase font-bold">Créditos Vigentes</span>
                  <span className="text-sm font-semibold text-gray-900 font-mono">
                    {selectedRecordForDetail.creditosVigentes ?? "—"}
                  </span>
                </div>
                <div className="rounded-lg bg-gray-50 p-2.5">
                  <span className="text-gray-500 block text-[10px] uppercase font-bold">Total Deuda Actual</span>
                  <span className="text-sm font-semibold text-gray-900 font-mono">
                    {formatMoney(selectedRecordForDetail.totalDeuda)}
                  </span>
                </div>
                <div className="rounded-lg bg-gray-50 p-2.5">
                  <span className="text-gray-500 block text-[10px] uppercase font-bold">Valor Cuotas Mensuales</span>
                  <span className="text-sm font-semibold text-gray-900 font-mono">
                    {formatMoney(selectedRecordForDetail.valorCuotas)}
                  </span>
                </div>
                <div className="rounded-lg bg-gray-50 p-2.5">
                  <span className="text-gray-500 block text-[10px] uppercase font-bold">Peor Mora</span>
                  <span className="text-xs font-semibold text-gray-800">{selectedRecordForDetail.peorMora}</span>
                </div>
                <div className="rounded-lg bg-gray-50 p-2.5">
                  <span className="text-gray-500 block text-[10px] uppercase font-bold">Endeudamiento</span>
                  <span className="text-xs font-semibold text-gray-800">{selectedRecordForDetail.endeudamiento}</span>
                </div>
              </div>

              {/* Sección de Vectores y Análisis Detallado */}
              {(() => {
                const vectorInfo = analyzeVector(selectedRecordForDetail.vectores);
                const isPendiente =
                  selectedRecordForDetail.vectores === "Pendiente reporte" ||
                  !selectedRecordForDetail.vectores;

                const badgeColor =
                  vectorInfo.estado === "optimo"
                    ? "bg-emerald-100 text-emerald-800 border-emerald-200"
                    : vectorInfo.estado === "alerta"
                    ? "bg-amber-100 text-amber-800 border-amber-200"
                    : vectorInfo.estado === "critico"
                    ? "bg-rose-100 text-rose-800 border-rose-200"
                    : "bg-gray-100 text-gray-600 border-gray-200";

                return (
                  <div className="rounded-xl border border-gray-200 bg-white p-3.5 space-y-3">
                    <div className="flex items-center justify-between border-b border-gray-100 pb-2">
                      <div>
                        <span className="text-[11px] font-bold text-gray-800 uppercase tracking-wide block">
                          Vector Histórico de Pagos (12 meses)
                        </span>
                        <span className="text-[10px] text-gray-500">
                          Comportamiento mensual reportado en DataCrédito Experian
                        </span>
                      </div>
                      <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${badgeColor}`}>
                        {vectorInfo.resumen}
                      </span>
                    </div>

                    {/* Cadena y desglose mes a mes */}
                    {!isPendiente && vectorInfo.desglose.length > 0 && (
                      <div>
                        <div className="flex items-center justify-between text-[10px] text-gray-400 mb-1 px-1">
                          <span>Hace 12 meses</span>
                          <span className="font-mono text-gray-700 font-bold tracking-widest bg-gray-100 px-2 py-0.5 rounded">
                            {selectedRecordForDetail.vectores}
                          </span>
                          <span>Mes actual</span>
                        </div>
                        <div className="grid grid-cols-6 sm:grid-cols-12 gap-1.5">
                          {vectorInfo.desglose.map((m) => {
                            const sym = m.simbolo.toUpperCase();
                            const pillBg =
                              sym === "N"
                                ? "bg-[#009e3c] text-white"
                                : sym === "1"
                                ? "bg-[#99bf13] text-white"
                                : sym === "2"
                                ? "bg-[#e3d828] text-gray-900"
                                : sym === "3"
                                ? "bg-[#fcda0a] text-gray-900"
                                : sym === "4"
                                ? "bg-[#fb8d00] text-white"
                                : sym === "5"
                                ? "bg-[#f22e82] text-white"
                                : sym === "6"
                                ? "bg-[#f8062a] text-white"
                                : sym === "D"
                                ? "bg-[#003e7a] text-white"
                                : sym === "C" || sym === "K"
                                ? "bg-[#7d2073] text-white"
                                : "bg-white text-gray-600 border border-gray-400";

                            const shortLabel =
                              sym === "N"
                                ? "Al día"
                                : sym === "1"
                                ? "Mora 30"
                                : sym === "2"
                                ? "Mora 60"
                                : sym === "3"
                                ? "Mora 90"
                                : sym === "4"
                                ? "Mora 120"
                                : sym === "5"
                                ? "Mora 150"
                                : sym === "6"
                                ? "Mora 180"
                                : sym === "D"
                                ? "Dudoso"
                                : sym === "C" || sym === "K"
                                ? "Castigada"
                                : "Sin info";

                            return (
                              <div
                                key={m.mes}
                                title={`Mes ${m.mes}: ${m.simbolo} (${m.significado})`}
                                className="flex flex-col items-center justify-center rounded-lg border border-gray-100 bg-gray-50 p-1 text-center"
                              >
                                <span className="text-[9px] text-gray-400 font-medium">M{m.mes}</span>
                                <span className={`h-6 w-6 rounded-full flex items-center justify-center font-mono font-bold text-[11px] my-0.5 ${pillBg}`}>
                                  {sym === "0" ? "-" : m.simbolo}
                                </span>
                                <span className="text-[8px] text-gray-600 truncate w-full font-medium">
                                  {shortLabel}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Explicación y Análisis Detallado */}
                    <div
                      className={`rounded-lg border p-2.5 text-xs ${
                        vectorInfo.estado === "critico"
                          ? "bg-rose-50/70 border-rose-200"
                          : vectorInfo.estado === "alerta"
                          ? "bg-amber-50/70 border-amber-200"
                          : "bg-emerald-50/60 border-emerald-100"
                      }`}
                    >
                      <span
                        className={`text-[11px] font-bold block mb-1 ${
                          vectorInfo.estado === "critico"
                            ? "text-rose-950"
                            : vectorInfo.estado === "alerta"
                            ? "text-amber-950"
                            : "text-emerald-950"
                        }`}
                      >
                        Explicación y Análisis del Vector:
                      </span>
                      <p className="text-gray-700 leading-relaxed text-[11px]">
                        {vectorInfo.detalle}
                      </p>
                    </div>

                    {/* Guía de Simbología Oficial DataCrédito (10 criterios oficiales) */}
                    <div className="border-t border-gray-100 pt-2.5 text-[10px] text-gray-600 space-y-1.5">
                      <span className="font-semibold text-gray-800 block">
                        Comportamiento de pago de las obligaciones (Simbología oficial DataCrédito):
                      </span>
                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-x-2 gap-y-1.5">
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#009e3c] font-mono text-[9px] font-bold text-white">N</span>
                          <span>Al día</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#99bf13] font-mono text-[9px] font-bold text-white">1</span>
                          <span>Mora 30</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#e3d828] font-mono text-[9px] font-bold text-gray-900">2</span>
                          <span>Mora 60</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#fcda0a] font-mono text-[9px] font-bold text-gray-900">3</span>
                          <span>Mora 90</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#fb8d00] font-mono text-[9px] font-bold text-white">4</span>
                          <span>Mora 120</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#f22e82] font-mono text-[9px] font-bold text-white">5</span>
                          <span>Mora 150</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#f8062a] font-mono text-[9px] font-bold text-white">6</span>
                          <span>Mora 180</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#003e7a] font-mono text-[9px] font-bold text-white">D</span>
                          <span className="leading-tight">Dudoso Recaudo</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#7d2073] font-mono text-[9px] font-bold text-white">C</span>
                          <span className="leading-tight">Cartera castigada</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-gray-400 bg-white font-mono text-[9px] font-bold text-gray-600">-</span>
                          <span className="leading-tight">Sin información</span>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()}

              <div className="rounded-lg border border-blue-100 bg-blue-50/40 p-3 text-xs">
                <span className="text-blue-900 block font-bold mb-1">Diagnóstico de Inteligencia Artificial</span>
                <p className="text-gray-700 leading-relaxed">{selectedRecordForDetail.diagnosticoIA}</p>
              </div>

              <div className="flex justify-end pt-2">
                <Button size="sm" variant="outline" onClick={() => setSelectedRecordForDetail(null)}>
                  Cerrar Ficha
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
