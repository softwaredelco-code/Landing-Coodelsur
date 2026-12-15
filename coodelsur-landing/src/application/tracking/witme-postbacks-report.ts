import { prisma } from "@/infrastructure/database/prisma";
import { isDbConnectionError, listLeadsFromFile } from "@/infrastructure/persistence/file-store";
import { parseMonthRange } from "@/application/lead/fetch-leads-for-export";
import {
  extractWitmeId,
  resolvePostbackProduct,
  triggerWitmePostbackForLead,
  type PostbackResult,
} from "@/application/tracking/witme-postback";
import * as XLSX from "xlsx-js-style";

export type PostbackReportStatus = "enviado" | "pendiente" | "error" | "sin_id";

export interface PostbackReportRow {
  leadId: string;
  cedula: string;
  nombre: string;
  telefono: string;
  tipoCredito: string;
  producto: "Nanocrédito" | "Microcrédito";
  origen: string;
  fechaCreacion: string;
  fechaActualizacion: string;
  witmeId: string | null;
  postbackStatus: PostbackReportStatus;
  httpStatus: number | null;
  attempts: number;
  payoutUSD: number | null;
  tierLabel: string | null;
  triggeredAt: string | null;
  error: string | null;
  url: string | null;
}

export interface PostbackReportKPIs {
  totalDesembolsadosWitme: number;
  enviadosExito: number;
  pendientesConId: number;
  erroresConId: number;
  sinWitmeId: number;
  payoutTotalUSD: number;
  porProducto: {
    nanocredito: { total: number; enviados: number; payoutUSD: number };
    microcredito: { total: number; enviados: number; payoutUSD: number };
  };
}

export interface PostbackReportResponse {
  mes: string | null;
  kpis: PostbackReportKPIs;
  rows: PostbackReportRow[];
  availableMonths: string[];
}

function isWitmeLead(lead: {
  origen: string;
  utmSource: string | null;
  datosFormulario: unknown;
}): boolean {
  if ((lead.origen || "").toLowerCase() === "witme") return true;
  if ((lead.utmSource || "").toLowerCase().includes("witme")) return true;
  const datos = (lead.datosFormulario || {}) as Record<string, unknown>;
  if (extractWitmeId(datos)) return true;
  if (datos.witmePostback) return true;
  return false;
}

function toColombiaMonth(date: Date): string {
  const cot = new Date(date.getTime() - 5 * 60 * 60 * 1000);
  return cot.toISOString().slice(0, 7);
}

function formatDateCOT(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("es-CO", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function classifyRow(lead: {
  id: string;
  cedula: string;
  nombre: string;
  telefono: string;
  tipoCredito: string;
  origen: string;
  fechaCreacion: Date;
  fechaActualizacion: Date;
  datosFormulario: unknown;
}): PostbackReportRow {
  const datos = (lead.datosFormulario || {}) as Record<string, unknown>;
  const witmeId = extractWitmeId(datos);
  const pb = datos.witmePostback as PostbackResult | undefined;
  const prod = resolvePostbackProduct(lead.tipoCredito) === "nanocredito" ? "Nanocrédito" : "Microcrédito";

  let postbackStatus: PostbackReportStatus;
  if (pb?.status === "success") {
    postbackStatus = "enviado";
  } else if (!witmeId) {
    postbackStatus = "sin_id";
  } else if (pb?.status === "error" || pb?.status === "pending_url") {
    postbackStatus = "error";
  } else {
    postbackStatus = "pendiente";
  }

  const parsedPayout = pb?.payout ? Number.parseFloat(String(pb.payout)) : Number.NaN;

  return {
    leadId: lead.id,
    cedula: lead.cedula,
    nombre: lead.nombre,
    telefono: lead.telefono,
    tipoCredito: lead.tipoCredito,
    producto: prod,
    origen: lead.origen,
    fechaCreacion: lead.fechaCreacion.toISOString(),
    fechaActualizacion: lead.fechaActualizacion.toISOString(),
    witmeId,
    postbackStatus,
    httpStatus: pb?.httpStatus ?? null,
    attempts: pb?.attempts ?? 0,
    payoutUSD: Number.isFinite(parsedPayout) ? parsedPayout : null,
    tierLabel: pb?.tierLabel ?? null,
    triggeredAt: pb?.triggeredAt ?? null,
    error: pb?.error ?? (!witmeId ? "Sin identificador witme_id registrado" : null),
    url: pb?.url ?? null,
  };
}

export async function getWitmePostbacksReport(filters: {
  mes?: string | null;
  estadoPostback?: string | null;
  q?: string | null;
}): Promise<PostbackReportResponse> {
  const mes = filters.mes?.trim() || null;
  const estadoPostback = filters.estadoPostback?.trim() || null;
  const q = filters.q?.trim().toLowerCase() || null;

  let rawLeads: Array<{
    id: string;
    cedula: string;
    nombre: string;
    telefono: string;
    tipoCredito: string;
    origen: string;
    utmSource: string | null;
    fechaCreacion: Date;
    fechaActualizacion: Date;
    datosFormulario: unknown;
  }> = [];

  try {
    rawLeads = await prisma.lead.findMany({
      where: { estado: "desembolsado" },
      select: {
        id: true,
        cedula: true,
        nombre: true,
        telefono: true,
        tipoCredito: true,
        origen: true,
        utmSource: true,
        fechaCreacion: true,
        fechaActualizacion: true,
        datosFormulario: true,
      },
      orderBy: { fechaActualizacion: "desc" },
    });
  } catch (err) {
    if (!isDbConnectionError(err)) throw err;
    rawLeads = listLeadsFromFile()
      .filter((l) => l.estado === "desembolsado")
      .map((l) => ({
        id: l.id,
        cedula: l.cedula,
        nombre: l.nombre,
        telefono: l.telefono,
        tipoCredito: l.tipoCredito,
        origen: l.origen,
        utmSource: l.utmSource ?? null,
        fechaCreacion: new Date(l.fechaCreacion),
        fechaActualizacion: new Date(l.fechaActualizacion),
        datosFormulario: l.datosFormulario,
      }));
  }

  const witmeLeads = rawLeads.filter(isWitmeLead);

  const monthsSet = new Set<string>();
  for (const l of witmeLeads) {
    monthsSet.add(toColombiaMonth(l.fechaCreacion));
    const pb = (l.datosFormulario as Record<string, unknown> | null)?.witmePostback as PostbackResult | undefined;
    if (pb?.triggeredAt) {
      monthsSet.add(toColombiaMonth(new Date(pb.triggeredAt)));
    }
  }
  const availableMonths = Array.from(monthsSet).sort().reverse();

  // Filtrar por mes (hora Colombia)
  const monthRange = parseMonthRange(mes);
  const inMonthLeads = monthRange
    ? witmeLeads.filter((l) => {
        const createdInMonth = l.fechaCreacion >= monthRange.gte && l.fechaCreacion < monthRange.lt;
        const pb = (l.datosFormulario as Record<string, unknown> | null)?.witmePostback as PostbackResult | undefined;
        const triggeredDate = pb?.triggeredAt ? new Date(pb.triggeredAt) : null;
        const triggeredInMonth =
          triggeredDate && triggeredDate >= monthRange.gte && triggeredDate < monthRange.lt;
        return createdInMonth || Boolean(triggeredInMonth);
      })
    : witmeLeads;

  const allClassified = inMonthLeads.map(classifyRow);

  // KPIs calculados sobre el período (antes de filtrar por estado o búsqueda)
  const kpis: PostbackReportKPIs = {
    totalDesembolsadosWitme: allClassified.length,
    enviadosExito: 0,
    pendientesConId: 0,
    erroresConId: 0,
    sinWitmeId: 0,
    payoutTotalUSD: 0,
    porProducto: {
      nanocredito: { total: 0, enviados: 0, payoutUSD: 0 },
      microcredito: { total: 0, enviados: 0, payoutUSD: 0 },
    },
  };

  for (const r of allClassified) {
    const bucket = r.producto === "Nanocrédito" ? kpis.porProducto.nanocredito : kpis.porProducto.microcredito;
    bucket.total++;

    if (r.postbackStatus === "enviado") {
      kpis.enviadosExito++;
      bucket.enviados++;
      if (r.payoutUSD) {
        kpis.payoutTotalUSD += r.payoutUSD;
        bucket.payoutUSD += r.payoutUSD;
      }
    } else if (r.postbackStatus === "pendiente") {
      kpis.pendientesConId++;
    } else if (r.postbackStatus === "error") {
      kpis.erroresConId++;
    } else {
      kpis.sinWitmeId++;
    }
  }

  kpis.payoutTotalUSD = Number(kpis.payoutTotalUSD.toFixed(2));
  kpis.porProducto.nanocredito.payoutUSD = Number(kpis.porProducto.nanocredito.payoutUSD.toFixed(2));
  kpis.porProducto.microcredito.payoutUSD = Number(kpis.porProducto.microcredito.payoutUSD.toFixed(2));

  // Aplicar filtros de tabla
  let rows = allClassified;
  if (estadoPostback && estadoPostback !== "todos") {
    rows = rows.filter((r) => r.postbackStatus === estadoPostback);
  }
  if (q) {
    rows = rows.filter(
      (r) =>
        r.cedula.toLowerCase().includes(q) ||
        r.nombre.toLowerCase().includes(q) ||
        (r.witmeId || "").toLowerCase().includes(q),
    );
  }

  // Ordenar: enviados recientes arriba, luego pendientes/error/sin_id por fecha
  rows.sort((a, b) => {
    const da = new Date(a.triggeredAt || a.fechaActualizacion).getTime();
    const db = new Date(b.triggeredAt || b.fechaActualizacion).getTime();
    return db - da;
  });

  return {
    mes,
    kpis,
    rows,
    availableMonths,
  };
}

/**
 * Reintenta automáticamente todos los leads desembolsados que SÍ cuentan con witme_id
 * pero cuyo postback aún no figura como exitoso (pendiente o error de red).
 */
export async function syncPendingWitmePostbacks(): Promise<{
  procesados: number;
  enviadosOk: number;
  fallidos: number;
}> {
  const leads = await prisma.lead.findMany({
    where: { estado: "desembolsado" },
    select: { id: true, origen: true, utmSource: true, datosFormulario: true },
  });

  const candidatos = leads.filter((l) => {
    const datos = (l.datosFormulario || {}) as Record<string, unknown>;
    const witmeId = extractWitmeId(datos);
    const pb = datos.witmePostback as PostbackResult | undefined;
    return Boolean(witmeId) && pb?.status !== "success";
  });

  let enviadosOk = 0;
  let fallidos = 0;

  for (const lead of candidatos) {
    const res = await triggerWitmePostbackForLead(lead.id, true);
    if (res?.status === "success") enviadosOk++;
    else fallidos++;
  }

  return {
    procesados: candidatos.length,
    enviadosOk,
    fallidos,
  };
}

const STATUS_LABELS_EXCEL: Record<PostbackReportStatus, string> = {
  enviado: "ENVIADO CON ÉXITO",
  pendiente: "PENDIENTE DE ENVÍO",
  error: "ERROR AL ENVIAR",
  sin_id: "SIN WITME_ID (HISTÓRICO)",
};

export function buildPostbacksExcelBuffer(report: PostbackReportResponse): Uint8Array {
  const wb = XLSX.utils.book_new();
  const periodo = report.mes || "Todos los meses";

  // Hoja 1: Resumen
  const resumenRows = [
    ["INFORME DE POSTBACKS WITME — COODELSUR S.A.S."],
    [`Período: ${periodo}`, `Generado: ${formatDateCOT(new Date().toISOString())}`],
    [],
    ["Indicador", "Cantidad / Valor"],
    ["Total Desembolsados de Origen Witme", report.kpis.totalDesembolsadosWitme],
    ["Postbacks Enviados con Éxito (HTTP 200)", report.kpis.enviadosExito],
    ["Pendientes de Envío (con witme_id)", report.kpis.pendientesConId],
    ["Con Error de Envío (con witme_id)", report.kpis.erroresConId],
    ["Sin witme_id Registrado (Históricos)", report.kpis.sinWitmeId],
    ["Payout Total Confirmado (USD)", report.kpis.payoutTotalUSD],
    [],
    ["Desglose por Producto", "Total Desembolsados", "Postbacks Enviados", "Payout USD"],
    [
      "Nanocrédito (Small)",
      report.kpis.porProducto.nanocredito.total,
      report.kpis.porProducto.nanocredito.enviados,
      report.kpis.porProducto.nanocredito.payoutUSD,
    ],
    [
      "Microcrédito (Urbano / Libranza)",
      report.kpis.porProducto.microcredito.total,
      report.kpis.porProducto.microcredito.enviados,
      report.kpis.porProducto.microcredito.payoutUSD,
    ],
  ];

  const wsResumen = XLSX.utils.aoa_to_sheet(resumenRows);
  wsResumen["!cols"] = [{ wch: 42 }, { wch: 24 }, { wch: 22 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, wsResumen, "Resumen Postbacks");

  // Hoja 2: Detalle
  const detailHeaders = [
    "Cédula",
    "Nombre Cliente",
    "Teléfono",
    "Producto",
    "Fecha Solicitud (COT)",
    "Fecha Envío Postback (COT)",
    "ID Witme (witme_id)",
    "Estado Postback",
    "HTTP Status",
    "Intentos",
    "Payout (USD)",
    "Nivel Reincidencia",
    "Detalle / Error",
    "URL Postback",
  ];

  const detailRows: unknown[][] = [detailHeaders];
  for (const r of report.rows) {
    detailRows.push([
      r.cedula,
      r.nombre,
      r.telefono,
      r.producto,
      formatDateCOT(r.fechaCreacion),
      formatDateCOT(r.triggeredAt),
      r.witmeId ?? "SIN ID",
      STATUS_LABELS_EXCEL[r.postbackStatus],
      r.httpStatus ?? "",
      r.attempts,
      r.payoutUSD ?? "",
      r.tierLabel ?? "",
      r.error ?? "",
      r.url ?? "",
    ]);
  }

  const wsDetail = XLSX.utils.aoa_to_sheet(detailRows);
  wsDetail["!cols"] = [
    { wch: 15 },
    { wch: 30 },
    { wch: 15 },
    { wch: 16 },
    { wch: 20 },
    { wch: 22 },
    { wch: 28 },
    { wch: 24 },
    { wch: 12 },
    { wch: 10 },
    { wch: 14 },
    { wch: 28 },
    { wch: 45 },
    { wch: 65 },
  ];

  // Estilo de encabezado corporativo Coodelsur
  const headerStyle = {
    font: { bold: true, color: { rgb: "FFFFFF" }, sz: 10 },
    fill: { fgColor: { rgb: "002446" } },
    alignment: { horizontal: "center", vertical: "center" },
  };
  for (let c = 0; c < detailHeaders.length; c++) {
    const cellRef = XLSX.utils.encode_cell({ r: 0, c });
    if (wsDetail[cellRef]) wsDetail[cellRef].s = headerStyle;
  }

  XLSX.utils.book_append_sheet(wb, wsDetail, "Detalle Postbacks");

  const out = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  return new Uint8Array(out);
}
