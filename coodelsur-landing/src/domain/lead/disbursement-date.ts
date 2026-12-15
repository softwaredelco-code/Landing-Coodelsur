import { extractWitmeId } from "@/application/tracking/witme-postback";

/**
 * Resuelve la fecha oficial de desembolso de un lead en estado `desembolsado`.
 * Prioridad:
 * 1. `datosFormulario.fechaDesembolso` (guardada la primera vez que pasa a desembolsado)
 * 2. `fechaActualizacion` (respaldo para desembolsados históricos previos al campo)
 */
export function resolveLeadDisbursementDate(lead: {
  fechaActualizacion: Date | string;
  datosFormulario?: unknown;
}): Date {
  const datos =
    lead.datosFormulario && typeof lead.datosFormulario === "object"
      ? (lead.datosFormulario as Record<string, unknown>)
      : null;

  if (datos && typeof datos.fechaDesembolso === "string" && datos.fechaDesembolso.trim()) {
    const parsed = new Date(datos.fechaDesembolso);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }

  return lead.fechaActualizacion instanceof Date
    ? lead.fechaActualizacion
    : new Date(lead.fechaActualizacion);
}

/**
 * Criterio unificado para identificar si un lead corresponde al canal Witme.
 */
export function isWitmeLeadRecord(lead: {
  origen: string;
  utmSource?: string | null;
  datosFormulario?: unknown;
}): boolean {
  if ((lead.origen || "").toLowerCase() === "witme") return true;
  if ((lead.utmSource || "").toLowerCase().includes("witme")) return true;
  const datos =
    lead.datosFormulario && typeof lead.datosFormulario === "object"
      ? (lead.datosFormulario as Record<string, unknown>)
      : null;
  if (!datos) return false;
  if (extractWitmeId(datos)) return true;
  if (datos.witmePostback) return true;
  return false;
}
