import { NextResponse } from "next/server";
import { adminUnauthorizedResponse, isAdminRequest } from "@/infrastructure/auth/require-admin";
import {
  buildPostbacksExcelBuffer,
  getWitmePostbacksReport,
  syncPendingWitmePostbacks,
} from "@/application/tracking/witme-postbacks-report";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * GET /api/admin/postbacks
 * Devuelve el informe y registro completo de postbacks Witme (JSON o Excel .xlsx).
 * Query params:
 * - mes: YYYY-MM (opcional)
 * - estado: todos | enviado | pendiente | error | sin_id
 * - q: búsqueda por cédula, nombre o witme_id
 * - export: "excel" para descargar archivo .xlsx
 */
export async function GET(request: Request) {
  if (!isAdminRequest(request)) {
    return adminUnauthorizedResponse();
  }

  try {
    const { searchParams } = new URL(request.url);
    const mes = searchParams.get("mes")?.trim() || null;
    const estadoPostback = searchParams.get("estado")?.trim() || null;
    const q = searchParams.get("q")?.trim() || null;
    const exportType = searchParams.get("export")?.trim()?.toLowerCase();

    const report = await getWitmePostbacksReport({ mes, estadoPostback, q });

    if (exportType === "excel") {
      const buffer = buildPostbacksExcelBuffer(report);
      const suffix = mes ? mes : "historico";
      const filename = `informe-postbacks-witme-${suffix}.xlsx`;

      return new Response(new Uint8Array(buffer) as unknown as BodyInit, {
        status: 200,
        headers: {
          "Content-Type":
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Cache-Control": "no-store",
        },
      });
    }

    return NextResponse.json(report, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    console.error("[GET /api/admin/postbacks]", error);
    return NextResponse.json(
      { error: "No se pudo cargar el informe de postbacks Witme" },
      { status: 500 },
    );
  }
}

/**
 * POST /api/admin/postbacks
 * Sincroniza automáticamente todos los leads desembolsados que tienen witme_id
 * pero cuyo postback quedó pendiente o con error temporal.
 */
export async function POST(request: Request) {
  if (!isAdminRequest(request)) {
    return adminUnauthorizedResponse();
  }

  try {
    const summary = await syncPendingWitmePostbacks();
    return NextResponse.json({ success: true, ...summary });
  } catch (error) {
    console.error("[POST /api/admin/postbacks]", error);
    return NextResponse.json(
      { error: "Error al sincronizar postbacks pendientes" },
      { status: 500 },
    );
  }
}
