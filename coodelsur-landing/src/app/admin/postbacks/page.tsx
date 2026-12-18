"use client";

import { AdminShell } from "@/presentation/components/admin/AdminShell";
import { Button } from "@/presentation/components/ui/Button";
import type {
  PostbackReportResponse,
  PostbackReportRow,
  PostbackReportStatus,
} from "@/application/tracking/witme-postbacks-report";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

const MONTH_NAMES = [
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
];

function formatMonthLabel(ym: string): string {
  const [y, m] = ym.split("-");
  const idx = Number(m) - 1;
  if (!y || idx < 0 || idx > 11) return ym;
  return `${MONTH_NAMES[idx]} ${y}`;
}

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("es-CO", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function StatusPill({ row }: { row: PostbackReportRow }) {
  switch (row.postbackStatus) {
    case "enviado":
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-2.5 py-1 text-xs font-semibold text-emerald-800">
          <span className="h-2 w-2 rounded-full bg-emerald-500" />
          Enviado {row.httpStatus ? `(HTTP ${row.httpStatus})` : ""}
        </span>
      );
    case "pendiente":
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-100 px-2.5 py-1 text-xs font-semibold text-blue-800">
          <span className="h-2 w-2 rounded-full bg-blue-500" />
          Pendiente de envío
        </span>
      );
    case "error":
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-100 px-2.5 py-1 text-xs font-semibold text-rose-800">
          <span className="h-2 w-2 rounded-full bg-rose-500" />
          Error {row.httpStatus ? `(HTTP ${row.httpStatus})` : ""}
        </span>
      );
    case "sin_id":
      return (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-800">
          <span className="h-2 w-2 rounded-full bg-amber-500" />
          Sin witme_id (histórico)
        </span>
      );
  }
}

export default function AdminPostbacksPage() {
  const router = useRouter();
  const [data, setData] = useState<PostbackReportResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [mes, setMes] = useState<string>("");
  const [estado, setEstado] = useState<string>("todos");
  const [q, setQ] = useState<string>("");
  const [appliedQ, setAppliedQ] = useState<string>("");

  const [exporting, setExporting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const loadReport = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (mes) params.set("mes", mes);
      if (estado && estado !== "todos") params.set("estado", estado);
      if (appliedQ) params.set("q", appliedQ);

      const res = await fetch(`/api/admin/postbacks?${params.toString()}`, {
        cache: "no-store",
      });
      if (res.status === 401) {
        router.replace("/admin");
        return;
      }
      if (!res.ok) {
        throw new Error("No se pudo cargar el registro de postbacks");
      }
      const json = (await res.json()) as PostbackReportResponse;
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error cargando datos");
    } finally {
      setLoading(false);
    }
  }, [mes, estado, appliedQ, router]);

  useEffect(() => {
    void loadReport();
  }, [loadReport]);

  const handleDownloadExcel = async () => {
    setExporting(true);
    setNotice(null);
    try {
      const params = new URLSearchParams();
      if (mes) params.set("mes", mes);
      if (estado && estado !== "todos") params.set("estado", estado);
      if (appliedQ) params.set("q", appliedQ);
      params.set("export", "excel");

      const res = await fetch(`/api/admin/postbacks?${params.toString()}`, {
        cache: "no-store",
      });
      if (res.status === 401) {
        router.replace("/admin");
        return;
      }
      if (!res.ok) {
        throw new Error("No se pudo generar el informe en Excel");
      }

      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `informe-postbacks-witme-${mes || "historico"}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      setNotice({
        type: "error",
        text: err instanceof Error ? err.message : "Error al descargar el Excel",
      });
    } finally {
      setExporting(false);
    }
  };

  const handleSyncPending = async () => {
    setSyncing(true);
    setNotice(null);
    try {
      const res = await fetch("/api/admin/postbacks", { method: "POST" });
      if (res.status === 401) {
        router.replace("/admin");
        return;
      }
      const json = (await res.json()) as {
        procesados?: number;
        enviadosOk?: number;
        fallidos?: number;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || "Error al sincronizar pendientes");
      }
      setNotice({
        type: "success",
        text:
          json.procesados === 0
            ? "No hay postbacks pendientes con witme_id por enviar."
            : `Sincronización completada: ${json.enviadosOk ?? 0} enviados con éxito de ${json.procesados ?? 0} procesados.`,
      });
      await loadReport();
    } catch (err) {
      setNotice({
        type: "error",
        text: err instanceof Error ? err.message : "Error de conexión",
      });
    } finally {
      setSyncing(false);
    }
  };

  const kpis = data?.kpis;
  const reintentables = (kpis?.pendientesConId ?? 0) + (kpis?.erroresConId ?? 0);

  return (
    <AdminShell
      title="Registro e Informe de Postbacks Witme"
      subtitle="Envío 100% automático al desembolsar. El filtro mensual toma la fecha de desembolso (mismo conteo que en Solicitudes)."
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {reintentables > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={syncing}
              disabled={syncing}
              onClick={() => void handleSyncPending()}
            >
              Sincronizar pendientes ({reintentables})
            </Button>
          )}
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={exporting}
            disabled={exporting || loading}
            onClick={() => void handleDownloadExcel()}
          >
            Descargar Informe Excel
          </Button>
        </div>
      }
    >
      {notice && (
        <div
          className={`mb-5 flex items-center justify-between rounded-xl border px-4 py-3 text-sm font-medium ${
            notice.type === "success"
              ? "border-emerald-200 bg-emerald-50 text-emerald-800"
              : "border-rose-200 bg-rose-50 text-rose-800"
          }`}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="ml-3 font-bold opacity-70 hover:opacity-100"
          >
            ×
          </button>
        </div>
      )}

      {/* KPIs */}
      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">
            Desembolsados Witme
          </p>
          <p className="mt-1 text-2xl font-bold text-coodel-dark">
            {kpis ? kpis.totalDesembolsadosWitme : "—"}
          </p>
          <p className="mt-1 text-[11px] text-gray-400">
            {mes ? formatMonthLabel(mes) : "Histórico total"}
          </p>
        </div>

        <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-4 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700">
            Enviados con Éxito
          </p>
          <p className="mt-1 text-2xl font-bold text-emerald-700">
            {kpis ? kpis.enviadosExito : "—"}
          </p>
          <p className="mt-1 text-[11px] text-emerald-600">Confirmados HTTP 200 por Witme</p>
        </div>

        <div className="rounded-xl border border-blue-200 bg-blue-50/40 p-4 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-blue-700">
            Pendientes / Error (con ID)
          </p>
          <p className="mt-1 text-2xl font-bold text-blue-700">
            {kpis ? kpis.pendientesConId + kpis.erroresConId : "—"}
          </p>
          <p className="mt-1 text-[11px] text-blue-600">
            {kpis ? `${kpis.pendientesConId} pendientes · ${kpis.erroresConId} con error` : "—"}
          </p>
        </div>

        <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-4 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-amber-800">
            Sin witme_id (Históricos)
          </p>
          <p className="mt-1 text-2xl font-bold text-amber-700">
            {kpis ? kpis.sinWitmeId : "—"}
          </p>
          <p className="mt-1 text-[11px] text-amber-700">Anteriores al ajuste de captura</p>
        </div>

        <div className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-4 shadow-sm">
          <p className="text-xs font-semibold uppercase tracking-wide text-indigo-800">
            Payout Confirmado
          </p>
          <p className="mt-1 text-2xl font-bold text-indigo-900">
            {kpis ? `$${kpis.payoutTotalUSD.toFixed(2)} USD` : "—"}
          </p>
          <p className="mt-1 text-[11px] text-indigo-700">
            {kpis
              ? `Nano: ${kpis.porProducto.nanocredito.enviados} · Micro: ${kpis.porProducto.microcredito.enviados}`
              : "—"}
          </p>
        </div>
      </div>

      {/* Filtros */}
      <div className="mb-6 rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end">
          <div className="flex-1">
            <label htmlFor="pb-search" className="mb-1 block text-xs font-medium text-gray-500">
              Buscar
            </label>
            <input
              id="pb-search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") setAppliedQ(q.trim());
              }}
              placeholder="Cédula, nombre del cliente o witme_id…"
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-coodel-primary focus:outline-none"
            />
          </div>

          <div className="w-full lg:w-52">
            <label htmlFor="pb-mes" className="mb-1 block text-xs font-medium text-gray-500">
              Mes / Período
            </label>
            <select
              id="pb-mes"
              value={mes}
              onChange={(e) => setMes(e.target.value)}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
            >
              <option value="">Todos los meses</option>
              {(data?.availableMonths ?? []).map((ym) => (
                <option key={ym} value={ym}>
                  {formatMonthLabel(ym)}
                </option>
              ))}
            </select>
          </div>

          <div className="w-full lg:w-52">
            <label htmlFor="pb-estado" className="mb-1 block text-xs font-medium text-gray-500">
              Estado del Postback
            </label>
            <select
              id="pb-estado"
              value={estado}
              onChange={(e) => setEstado(e.target.value as PostbackReportStatus | "todos")}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
            >
              <option value="todos">Todos los estados</option>
              <option value="enviado">Enviado con éxito (HTTP 200)</option>
              <option value="pendiente">Pendiente de envío</option>
              <option value="error">Error al enviar</option>
              <option value="sin_id">Sin witme_id (histórico)</option>
            </select>
          </div>

          <div className="flex gap-2">
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => setAppliedQ(q.trim())}
            >
              Buscar
            </Button>
            {(mes || estado !== "todos" || appliedQ) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setMes("");
                  setEstado("todos");
                  setQ("");
                  setAppliedQ("");
                }}
              >
                Limpiar
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Tabla de registro */}
      <div className="overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm">
        {loading ? (
          <div className="p-10 text-center text-sm text-gray-500">
            Cargando registro de postbacks…
          </div>
        ) : error ? (
          <div className="p-10 text-center text-sm text-rose-600">{error}</div>
        ) : !data || data.rows.length === 0 ? (
          <div className="p-10 text-center text-sm text-gray-500">
            No se encontraron registros de postback para los filtros seleccionados.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-gray-200 text-left text-sm">
              <thead className="bg-gray-50 text-xs font-semibold uppercase tracking-wider text-gray-500">
                <tr>
                  <th className="px-4 py-3">Cliente / Cédula</th>
                  <th className="px-4 py-3">Producto</th>
                  <th className="px-4 py-3">Fecha Desembolso</th>
                  <th className="px-4 py-3">ID Witme</th>
                  <th className="px-4 py-3">Estado Postback</th>
                  <th className="px-4 py-3">Payout</th>
                  <th className="px-4 py-3">Fecha Envío</th>
                  <th className="px-4 py-3">Detalle</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 bg-white">
                {data.rows.map((row) => (
                  <tr key={row.leadId} className="hover:bg-gray-50/70">
                    <td className="px-4 py-3">
                      <Link
                        href={`/admin/leads/${row.leadId}`}
                        className="font-semibold text-coodel-primary hover:underline"
                      >
                        {row.nombre}
                      </Link>
                      <div className="text-xs text-gray-500">
                        CC {row.cedula} · Solicitud {formatDate(row.fechaCreacion)}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-xs font-medium text-gray-700">
                      {row.producto}
                    </td>
                    <td className="px-4 py-3 text-xs font-medium text-gray-800">
                      {formatDate(row.fechaDesembolso)}
                    </td>
                    <td className="px-4 py-3 font-mono text-xs text-gray-700">
                      {row.witmeId ? (
                        <span className="break-all">{row.witmeId}</span>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <StatusPill row={row} />
                    </td>
                    <td className="px-4 py-3 text-xs font-semibold text-emerald-700">
                      {row.payoutUSD != null ? `$${row.payoutUSD.toFixed(2)} USD` : "—"}
                      {row.tierLabel && (
                        <div className="text-[11px] font-normal text-gray-400">
                          {row.tierLabel}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-gray-600">
                      {formatDate(row.triggeredAt)}
                      {row.attempts > 0 && (
                        <div className="text-[11px] text-gray-400">
                          {row.attempts} {row.attempts === 1 ? "intento" : "intentos"}
                        </div>
                      )}
                    </td>
                    <td className="max-w-xs px-4 py-3 text-xs text-gray-500">
                      {row.postbackStatus === "enviado" ? (
                        <span className="text-emerald-700">Notificado correctamente</span>
                      ) : (
                        <span className="text-rose-700">{row.error || "Pendiente"}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </AdminShell>
  );
}
