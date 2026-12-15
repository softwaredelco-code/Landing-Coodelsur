import { prisma } from "@/infrastructure/database/prisma";
import { isWitmeLeadRecord, resolveLeadDisbursementDate } from "@/domain/lead/disbursement-date";

export interface DisbursedFilterParams {
  range: { gte: Date; lt: Date };
  ids?: string[] | null;
  tipoCredito?: string | null;
  origen?: string | null;
  q?: string | null;
}

/**
 * Devuelve los IDs de leads en estado `desembolsado` cuya fecha oficial de desembolso
 * (`datosFormulario.fechaDesembolso ?? fechaActualizacion`) cae dentro del rango mensual.
 *
 * Usar este helper tanto en `/api/admin/leads`, `/api/admin/leads/export`,
 * `/api/admin/leads/export-resumen` y `/api/admin/postbacks` garantiza que
 * el conteo de desembolsados por mes sea 100% idéntico en todo el panel.
 */
export async function getDisbursedLeadIdsInRange(
  params: DisbursedFilterParams,
): Promise<string[]> {
  const { range, ids, tipoCredito, origen, q } = params;
  const isWitmeFilter = (origen || "").toLowerCase() === "witme";

  const leads = await prisma.lead.findMany({
    where: {
      estado: "desembolsado",
      ...(ids && ids.length ? { id: { in: ids } } : {}),
      ...(tipoCredito ? { tipoCredito } : {}),
      // Si el filtro es origen=witme, cargamos desembolsados y aplicamos isWitmeLeadRecord
      // para mantener paridad exacta con /admin/postbacks (incluye leads con witme_id/utmSource).
      ...(origen && !isWitmeFilter ? { origen } : {}),
      ...(q
        ? {
            OR: [
              { nombre: { contains: q, mode: "insensitive" as const } },
              { cedula: { contains: q } },
              { telefono: { contains: q } },
              { email: { contains: q, mode: "insensitive" as const } },
            ],
          }
        : {}),
    },
    select: {
      id: true,
      origen: true,
      utmSource: true,
      fechaActualizacion: true,
      datosFormulario: true,
    },
  });

  const matchedIds: string[] = [];
  for (const lead of leads) {
    if (isWitmeFilter && !isWitmeLeadRecord(lead)) continue;
    const disbDate = resolveLeadDisbursementDate(lead);
    if (disbDate >= range.gte && disbDate < range.lt) {
      matchedIds.push(lead.id);
    }
  }

  return matchedIds;
}
