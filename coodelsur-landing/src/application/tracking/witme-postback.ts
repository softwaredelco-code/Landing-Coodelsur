/**
 * Servicio de Postbacks de conversión para Witme.
 *
 * Especificaciones acordadas con Witme:
 * 1. Método: GET.
 * 2. Evento: Crédito desembolsado por payout fijo (estado "desembolsado").
 * 3. Parámetro: witme_id.
 * 4. Autenticación: No hace falta token.
 * 5. Reintentos: Hasta 3 intentos si no responde o devuelve 5xx (500).
 *    En errores 4xx (400, 404, etc.) solo 1 intento (no se reintenta).
 * 6. Dos postbacks independientes: Nanocrédito vs Microcrédito (payouts distintos).
 */

import https from "node:https";
import http from "node:http";
import { prisma } from "@/infrastructure/database/prisma";
import { getLeadFromFile, listLeadsFromFile, updateLeadInFile } from "@/infrastructure/persistence/file-store";
import { normalizeDocumentNumber } from "@/domain/identity/cedula";

export type WitmeReincidenciaTier = "inicial" | "primera_reincidencia" | "segunda_reincidencia";

export interface PostbackResult {
  success: boolean;
  status: "success" | "error" | "pending_url";
  attempts: number;
  httpStatus?: number | null;
  error?: string | null;
  url?: string | null;
  product: "nanocredito" | "microcredito";
  witmeId: string;
  payout?: string;
  tier?: WitmeReincidenciaTier;
  tierLabel?: string;
  triggeredAt: string;
}

export interface CalculatedPayout {
  payout: string;
  tier: WitmeReincidenciaTier;
  tierLabel: string;
  previousDisbursementsCount: number;
}

/**
 * Calcula el payout exacto en USD según la tabla comercial de Witme:
 *
 * | Producto     | Lead inicial | Primera reincidencia | Segunda reincidencia |
 * | Nanocrédito  | 1.5 USD      | 1.0 USD              | 0.5 USD              |
 * | Microcrédito | 2.5 USD      | 1.5 USD              | 1.0 USD              |
 */
export async function calculateWitmePayout(
  cedula: string,
  tipoCredito: string,
  currentLeadId?: string,
): Promise<CalculatedPayout> {
  const normalizedCedula = normalizeDocumentNumber(cedula) || cedula.trim();
  const product = resolvePostbackProduct(tipoCredito);

  // Si hay una variable de entorno fija para sobreescribir, se respeta
  const envOverride =
    product === "nanocredito"
      ? process.env.WITME_PAYOUT_NANOCREDITO?.trim()
      : process.env.WITME_PAYOUT_MICROCREDITO?.trim();

  let previousDisbursementsCount = 0;
  if (normalizedCedula) {
    try {
      previousDisbursementsCount = await prisma.lead.count({
        where: {
          cedula: normalizedCedula,
          estado: "desembolsado",
          ...(currentLeadId ? { id: { not: currentLeadId } } : {}),
        },
      });
    } catch {
      const fileLeads = listLeadsFromFile();
      previousDisbursementsCount = fileLeads.filter(
        (l) =>
          normalizeDocumentNumber(l.cedula) === normalizedCedula &&
          l.estado === "desembolsado" &&
          (currentLeadId ? l.id !== currentLeadId : true),
      ).length;
    }
  }

  let tier: WitmeReincidenciaTier = "inicial";
  let tierLabel = "Lead inicial (1er crédito)";
  let payout = product === "nanocredito" ? "1.5" : "2.5";

  if (previousDisbursementsCount === 1) {
    tier = "primera_reincidencia";
    tierLabel = "Primera reincidencia (2do crédito)";
    payout = product === "nanocredito" ? "1.0" : "1.5";
  } else if (previousDisbursementsCount >= 2) {
    tier = "segunda_reincidencia";
    tierLabel = "Segunda reincidencia (3er crédito o más)";
    payout = product === "nanocredito" ? "0.5" : "1.0";
  }

  if (envOverride) {
    payout = envOverride;
  }

  return {
    payout,
    tier,
    tierLabel,
    previousDisbursementsCount,
  };
}

/**
 * Extrae el ID de seguimiento de Witme guardado en el lead.
 */
export function extractWitmeId(datosFormulario: unknown): string | null {
  if (!datosFormulario || typeof datosFormulario !== "object") return null;
  const d = datosFormulario as Record<string, unknown>;
  const candidate =
    d.witmeLeadId ||
    d.witme_id ||
    d.witmeId ||
    d.click_id ||
    d.cid ||
    d.clickid ||
    d.id_externo ||
    d.external_id ||
    d.transaction_id ||
    d.subid ||
    d.aff_sub;

  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  return null;
}

/**
 * Determina si el tipo de crédito corresponde a Nanocrédito o Microcrédito.
 */
export function resolvePostbackProduct(tipoCredito: string): "nanocredito" | "microcredito" {
  const normalized = (tipoCredito || "").toLowerCase();
  if (
    normalized === "microcredito_small" ||
    normalized === "nanocredito" ||
    normalized.includes("small") ||
    normalized.includes("nano")
  ) {
    return "nanocredito";
  }
  return "microcredito";
}

const DEFAULT_POSTBACK_URL_NANO =
  "https://go.servy.es/postback?cid=%7Bwitme_id%7D&payout=%7Bsum%7D&currency=USD&param1=COODELSUR_CO_API_NANO";
const DEFAULT_POSTBACK_URL_MICRO =
  "https://go.servy.es/postback?cid=%7Bwitme_id%7D&payout=%7Bsum%7D&currency=USD&param1=COODELSUR_CO_API_MICRO";

/**
 * Obtiene la URL base configurada según el producto.
 */
export function getPostbackBaseUrl(product: "nanocredito" | "microcredito"): string {
  if (product === "nanocredito") {
    return (
      process.env.WITME_POSTBACK_URL_NANOCREDITO?.trim() ||
      process.env.WITME_POSTBACK_URL_SMALL?.trim() ||
      DEFAULT_POSTBACK_URL_NANO
    );
  }
  return (
    process.env.WITME_POSTBACK_URL_MICROCREDITO?.trim() ||
    process.env.WITME_POSTBACK_URL_LIBRANZA?.trim() ||
    DEFAULT_POSTBACK_URL_MICRO
  );
}

/**
 * Obtiene el payout acordado en USD para enviar a Servy/Witme.
 */
export function getPostbackPayout(product: "nanocredito" | "microcredito"): string {
  if (product === "nanocredito") {
    return process.env.WITME_PAYOUT_NANOCREDITO?.trim() || "";
  }
  return process.env.WITME_PAYOUT_MICROCREDITO?.trim() || "";
}

/**
 * Construye la URL final inyectando el parámetro `witme_id` (en cid) y el payout (en {sum}).
 */
export function buildPostbackUrl(
  baseUrl: string,
  witmeId: string,
  payout?: string | null,
): string {
  let cleanBase = baseUrl.trim();

  // Reemplazar placeholders de witme_id (tanto literales {witme_id} como URL-encoded %7Bwitme_id%7D)
  cleanBase = cleanBase
    .replace(/(?:\{witme_id\}|%7Bwitme_id%7D)/gi, encodeURIComponent(witmeId))
    .replace(/(?:\{click_id\}|%7Bclick_id%7D)/gi, encodeURIComponent(witmeId))
    .replace(/(?:\{cid\}|%7Bcid%7D)/gi, encodeURIComponent(witmeId));

  // Reemplazar placeholder de payout / sum si viene en la URL
  if (payout != null && payout !== "") {
    cleanBase = cleanBase
      .replace(/(?:\{sum\}|%7Bsum%7D)/gi, encodeURIComponent(payout))
      .replace(/(?:\{payout\}|%7Bpayout%7D)/gi, encodeURIComponent(payout));
  }

  // Si no tenía placeholder y tampoco tiene parámetro cid ni witme_id, agregarlo
  if (!cleanBase.includes("cid=") && !cleanBase.includes("witme_id=")) {
    try {
      const url = new URL(cleanBase);
      url.searchParams.set("cid", witmeId);
      return url.toString();
    } catch {
      const sep = cleanBase.includes("?") ? "&" : "?";
      return `${cleanBase}${sep}cid=${encodeURIComponent(witmeId)}`;
    }
  }

  return cleanBase;
}

/**
 * Cliente HTTP/HTTPS nativo con IPv4 estricto (`family: 4`) y sin keep-alive zombie.
 * Evita los cuelgues de `undici` (`globalThis.fetch`) e IPv6 AAAA en Node.js 18 bajo Phusion Passenger (cPanel).
 */
function httpGetIpv4(
  urlStr: string,
  timeoutMs = 8000,
  redirectsLeft = 3,
): Promise<{ status: number; bodyText: string }> {
  return new Promise((resolve, reject) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(urlStr);
    } catch {
      reject(new Error(`URL de postback inválida: ${urlStr}`));
      return;
    }

    const isHttps = parsedUrl.protocol === "https:";
    const transport = isHttps ? https : http;
    let settled = false;

    const finishResolve = (val: { status: number; bodyText: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(val);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      reject(err);
    };

    const req = transport.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "GET",
        family: 4,
        agent: false,
        headers: {
          "User-Agent": "Coodelsur-Postback/2.0",
          Accept: "application/json, text/plain, */*",
          Connection: "close",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;

        // Seguir redirecciones 3xx si aplica
        if (
          location &&
          redirectsLeft > 0 &&
          [301, 302, 303, 307, 308].includes(status)
        ) {
          res.resume();
          const nextUrl = new URL(location, parsedUrl).toString();
          httpGetIpv4(nextUrl, timeoutMs, redirectsLeft - 1)
            .then(finishResolve)
            .catch(finishReject);
          return;
        }

        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          finishResolve({
            status,
            bodyText: Buffer.concat(chunks).toString("utf-8").slice(0, 500),
          });
        });
        res.on("error", (err) => finishReject(err));
      },
    );

    const hardTimer = setTimeout(() => {
      req.destroy(new Error(`Timeout de conexión (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    req.on("error", (err) => finishReject(err));
    req.end();
  });
}

/**
 * Ejecuta la llamada GET al postback con la política de reintentos de Witme:
 * - 3 intentos en errores 500 o fallos de red/timeout.
 * - 1 solo intento en errores 4xx (400, etc.).
 */
export async function executePostbackCall(
  targetUrl: string,
  witmeId: string,
  product: "nanocredito" | "microcredito",
  calculated?: CalculatedPayout,
): Promise<PostbackResult> {
  const maxAttempts = 3;
  let attempt = 0;
  let lastStatus: number | null = null;
  let lastError: string | null = null;
  const now = new Date().toISOString();

  while (attempt < maxAttempts) {
    attempt++;

    try {
      console.log(
        `[WitmePostback] Intento ${attempt}/${maxAttempts} (${product}, ${calculated?.tierLabel ?? "tier desconocido"} -> $${calculated?.payout ?? "—"} USD) -> ${targetUrl}`,
      );

      const res = await httpGetIpv4(targetUrl, 8000);
      lastStatus = res.status;

      if (res.status >= 200 && res.status < 300) {
        console.log(
          `[WitmePostback] Éxito HTTP ${res.status} en intento ${attempt} para ${witmeId} (payout $${calculated?.payout ?? "—"} USD)`,
        );
        return {
          success: true,
          status: "success",
          attempts: attempt,
          httpStatus: res.status,
          url: targetUrl,
          product,
          witmeId,
          payout: calculated?.payout,
          tier: calculated?.tier,
          tierLabel: calculated?.tierLabel,
          triggeredAt: now,
        };
      }

      // Regla 5: "error 400 u otros errores 4** solo 1 intento"
      if (res.status >= 400 && res.status < 500) {
        lastError = `HTTP ${res.status}: Respuesta de cliente 4xx recibida de Witme (no se reintenta)`;
        console.warn(`[WitmePostback] Detenido por error 4xx: ${lastError}`);
        break;
      }

      // Error 500 u otros 5xx: Reintentar
      lastError = `HTTP ${res.status}: Error del servidor Witme (5xx)`;
      console.warn(`[WitmePostback] Falló intento ${attempt}: ${lastError}`);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.warn(`[WitmePostback] Error de red en intento ${attempt}: ${lastError}`);
    }

    // Espera incremental entre reintentos para errores 500 (1s, 2s)
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }

  return {
    success: false,
    status: "error",
    attempts: attempt,
    httpStatus: lastStatus,
    error: lastError,
    url: targetUrl,
    product,
    witmeId,
    payout: calculated?.payout,
    tier: calculated?.tier,
    tierLabel: calculated?.tierLabel,
    triggeredAt: now,
  };
}

/**
 * Busca si existe un witme_id en otro registro/borrador reciente de la misma cédula.
 * Garantiza recuperación automática si el cliente creó un registro nuevo perdiendo cookies.
 */
export async function rescueWitmeIdByCedula(
  cedula: string,
  excludeLeadId?: string,
): Promise<string | null> {
  const normalizedCedula = normalizeDocumentNumber(cedula) || cedula.trim();
  if (!normalizedCedula || normalizedCedula === "pendiente") return null;

  try {
    const sixtyDaysAgo = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    const siblings = await prisma.lead.findMany({
      where: {
        cedula: normalizedCedula,
        fechaCreacion: { gte: sixtyDaysAgo },
        ...(excludeLeadId ? { id: { not: excludeLeadId } } : {}),
      },
      select: { datosFormulario: true },
      orderBy: { fechaCreacion: "desc" },
      take: 10,
    });

    for (const s of siblings) {
      const found = extractWitmeId(s.datosFormulario);
      if (found) return found;
    }
  } catch {
    // silencioso
  }
  return null;
}

/**
 * Dispara el postback de conversión para un lead determinado.
 * Si el lead no proviene de Witme o no tiene witme_id, no realiza llamada.
 */
export async function triggerWitmePostbackForLead(
  leadId: string,
  force = false,
): Promise<PostbackResult | null> {
  const now = new Date().toISOString();

  // 1. Cargar lead
  let lead: {
    id: string;
    cedula: string;
    tipoCredito: string;
    estado: string;
    origen: string;
    utmSource: string | null;
    datosFormulario: unknown;
  } | null = null;

  try {
    lead = await prisma.lead.findUnique({
      where: { id: leadId },
      select: {
        id: true,
        cedula: true,
        tipoCredito: true,
        estado: true,
        origen: true,
        utmSource: true,
        datosFormulario: true,
      },
    });
  } catch {
    const fileLead = getLeadFromFile(leadId);
    if (fileLead) {
      lead = {
        id: fileLead.id,
        cedula: fileLead.cedula,
        tipoCredito: fileLead.tipoCredito,
        estado: fileLead.estado,
        origen: fileLead.origen,
        utmSource: fileLead.utmSource ?? null,
        datosFormulario: fileLead.datosFormulario,
      };
    }
  }

  if (!lead) {
    console.warn(`[WitmePostback] Lead ${leadId} no encontrado.`);
    return null;
  }

  const datos = (lead.datosFormulario || {}) as Record<string, unknown>;
  let witmeId = extractWitmeId(datos);

  // Rescate automático desde otro borrador/lead reciente de la misma cédula
  if (!witmeId && (lead.origen === "witme" || (lead.utmSource || "").toLowerCase().includes("witme"))) {
    const rescued = await rescueWitmeIdByCedula(lead.cedula, lead.id);
    if (rescued) {
      witmeId = rescued;
      datos.witme_id = rescued;
      datos.witmeLeadId = rescued;
      console.log(`[WitmePostback] witme_id rescatado automáticamente por cédula (${lead.cedula}): ${rescued}`);
    }
  }

  if (!witmeId) {
    console.warn(`[WitmePostback] Lead ${leadId} (${lead.cedula}) no tiene witme_id, se omite postback.`);
    if (lead.origen === "witme" || (lead.utmSource || "").toLowerCase().includes("witme")) {
      const missingResult: PostbackResult = {
        success: false,
        status: "error",
        attempts: 0,
        httpStatus: null,
        error: "Lead marcado con origen Witme pero sin identificador witme_id asignado.",
        url: null,
        product: resolvePostbackProduct(lead.tipoCredito),
        witmeId: "",
        triggeredAt: now,
      };
      await persistPostbackResult(leadId, datos, missingResult);
    }
    return null;
  }

  const product = resolvePostbackProduct(lead.tipoCredito);
  const calculated = await calculateWitmePayout(lead.cedula, lead.tipoCredito, lead.id);

  // Evitar duplicar conversión si ya se envió con éxito previamente (a menos que se fuerce)
  const previousPostback = datos.witmePostback as PostbackResult | undefined;
  if (!force && previousPostback?.status === "success") {
    console.log(`[WitmePostback] Lead ${leadId} ya tiene postback exitoso registrado.`);
    return previousPostback;
  }

  const baseUrl = getPostbackBaseUrl(product);
  if (!baseUrl) {
    console.warn(
      `[WitmePostback] Pendiente: No hay URL configurada para producto ${product} (env: WITME_POSTBACK_URL_${product.toUpperCase()}). Lead: ${leadId}`,
    );
    const pendingResult: PostbackResult = {
      success: false,
      status: "pending_url",
      attempts: 0,
      httpStatus: null,
      error: `Falta configurar variable de entorno WITME_POSTBACK_URL_${product.toUpperCase()}`,
      url: null,
      product,
      witmeId,
      payout: calculated.payout,
      tier: calculated.tier,
      tierLabel: calculated.tierLabel,
      triggeredAt: now,
    };

    await persistPostbackResult(leadId, datos, pendingResult);
    return pendingResult;
  }

  const targetUrl = buildPostbackUrl(baseUrl, witmeId, calculated.payout);
  const result = await executePostbackCall(targetUrl, witmeId, product, calculated);

  await persistPostbackResult(leadId, datos, result);
  return result;
}

async function persistPostbackResult(
  leadId: string,
  datosActuales: Record<string, unknown>,
  result: PostbackResult,
) {
  const updatedDatos = {
    ...datosActuales,
    witmePostback: result,
  };

  try {
    await prisma.lead.update({
      where: { id: leadId },
      data: { datosFormulario: updatedDatos as any },
    });
  } catch {
    updateLeadInFile(leadId, { datosFormulario: updatedDatos });
  }
}
