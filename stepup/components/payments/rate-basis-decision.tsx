"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { declareRateBasisAction } from "@/lib/actions/payments";
import { guardNetwork } from "@/lib/actions/network-guard";
import { formatMoney } from "@/lib/format/number-format";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";

export interface RateBasisDecisionItem {
  billedMinutes: number;
  currentAmount: number;
  expectedIfHourly: number;
  ratePerHour: number;
  /** `automatico_sin_pagos` se corrige solo al declarar «por hora»; las demás categorías (pagos o importe modificado) nunca se reescriben. */
  category: "automatico_sin_pagos" | "pago_parcial" | "saldado" | "personalizado";
}

/**
 * UNA pregunta, en el lugar donde se ve la diferencia: «¿el importe de este alumno es por hora o fijo por clase?». Sólo se muestra para un alumno cuya base está SIN DEFINIR y una clase
 * que no dura una hora (con 60 minutos las dos respuestas dan lo mismo). Responder es retroactivo sobre los cobros automáticos sin pagos; los que tienen pagos o un importe modificado
 * nunca se reescriben y se informan. Todo texto va con palabras (nunca sólo con color).
 */
export function RateBasisDecision({ studentId, studentName, items, onDeclared }: { studentId: string; studentName: string; items: RateBasisDecisionItem[]; onDeclared?: () => void }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  function declare(basis: "hour" | "class") {
    setError(null);
    startTransition(async () => {
      const result = await guardNetwork(() => declareRateBasisAction({ studentId, basis }));
      if (result.error || !result.data) {
        setError(result.error ?? "No se pudo guardar. Probá de nuevo.");
        return;
      }
      const { repaired, review } = result.data;
      setDone(
        [
          basis === "hour" ? "Listo: el importe de este alumno quedó como tarifa por hora." : "Listo: el importe de este alumno quedó como importe fijo por clase.",
          repaired > 0 ? `Se corrigieron ${repaired} cobro(s) pendientes sin pagos.` : null,
          review > 0 ? `${review} cobro(s) con pagos o con importe modificado no se tocaron: revisalos en Cobros.` : null,
        ]
          .filter(Boolean)
          .join(" "),
      );
      onDeclared?.();
      router.refresh();
    });
  }

  if (done) return <Notice tone="ok">{done}</Notice>;
  if (items.length === 0) return null;
  const first = items[0];
  const onlyPaid = items.every((item) => item.category !== "automatico_sin_pagos");
  return (
    <Notice tone="warn">
      <p className="font-[650]">Falta definir cómo se cobra a {studentName}</p>
      <p className="mt-1">
        {items.length === 1
          ? `Esta clase duró ${first.billedMinutes} min y su importe es ${formatMoney(first.currentAmount)}. Si ${formatMoney(first.ratePerHour)} es el valor de una hora, vale ${formatMoney(first.expectedIfHourly)}.`
          : `${items.length} clases no duraron una hora (por ejemplo, una de ${first.billedMinutes} min a ${formatMoney(first.currentAmount)}). Si ${formatMoney(first.ratePerHour)} es el valor de una hora, esa vale ${formatMoney(first.expectedIfHourly)}.`}{" "}
        Si es un importe fijo por clase, queda como está.
      </p>
      {onlyPaid && <p className="mt-1">Estos cobros ya tienen pagos o un importe modificado: no se cambian solos. La respuesta rige para las próximas clases.</p>}
      {error && <p className="mt-1 font-[650]">{error}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="secondary" busy={pending} onClick={() => declare("hour")}>
          Es una tarifa por hora
        </Button>
        <Button variant="secondary" busy={pending} onClick={() => declare("class")}>
          Es un importe fijo por clase
        </Button>
      </div>
    </Notice>
  );
}
